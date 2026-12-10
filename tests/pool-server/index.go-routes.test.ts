// tests/pool-server/index.go-routes.test.ts
//
// Boots the real pool server with a pool that owns Go routes: the Go route process is started
// from the manifest, /readyz follows it, requests reach it only through the pool's own routing
// decision, and stopping the pool stops it. The "executable" is the Node stand-in for the
// program Next.js builds (see tests/helpers/go-route-fixture.ts), so no Go toolchain is needed.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeNodeGoRouteFixture } from "../helpers/go-route-fixture.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { startPoolServer } = await import("../../src/pool-server/index.js");

const ENV_KEYS = [
  "POOL_NAME",
  "NEXT_BUILD_ID",
  "PORT",
  "CONFIG_DIR",
  "RELEASE_NAME",
  "TRUST_INTERNAL_HEADERS",
  "INTERNAL_HEADER_SECRET",
  "ADAPTER_K8S_LISTEN_HOST",
];

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function stage(manifest: (executable: string) => Record<string, unknown>): string {
  const dir = realpathSync(mkdtempSync(path.join(REPO_ROOT, ".go-pool-stage-")));
  const configDir = path.join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(path.join(dir, "handlers"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), "{}");
  writeFileSync(
    path.join(dir, "handlers", "hello.mjs"),
    `export function handler(req, res) { res.statusCode = 200; res.end("hello from node"); }`,
  );
  const fixture = writeNodeGoRouteFixture(path.join(dir, ".next", "server"));
  const executable = path.relative(dir, fixture.executablePath);
  writeFileSync(
    path.join(configDir, "pool-manifest-main.json"),
    JSON.stringify({ buildId: "gobuild1", poolName: "main", ...manifest(executable) }),
  );
  writeFileSync(
    path.join(configDir, "routing-manifest.json"),
    JSON.stringify({
      routeGraph: {
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: true,
        rsc: { header: "rsc", suffix: ".rsc" },
      },
      pathnames: ["/hello", "/api/public", "/api/crash"],
      i18n: null,
      buildId: "gobuild1",
      basePath: "",
      middleware: null,
      poolAssignments: { "/hello": "main", "/api/public": "main", "/api/crash": "main" },
      routeExecutionTimeouts: {},
      pprRoutes: {},
      nextVersion: "16.5.1",
    }),
  );
  return dir;
}

const nodeOutput = {
  "/hello": { id: "/hello", filePath: "handlers/hello.mjs", pathname: "/hello", type: "PAGES" },
};
// The manifest key (what routing matches) and Next's output id (what the Go program selects
// by) are different strings here, as they are under a basePath.
const goOutputs = (executable: string) => ({
  "/api/public": {
    id: "/api/echo",
    filePath: executable,
    pathname: "/api/public",
    type: "APP_ROUTE",
    runtime: "go",
  },
  "/api/crash": {
    id: "/api/crash",
    filePath: executable,
    pathname: "/api/crash",
    type: "APP_ROUTE",
    runtime: "go",
  },
});

describe("pool server with Go routes", () => {
  let savedEnv: Record<string, string | undefined>;
  let listenersBefore: Record<string, Function[]>;
  const dirs: string[] = [];
  let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;
  const SIGNALS = ["uncaughtException", "unhandledRejection", "SIGTERM", "SIGINT"] as const;

  beforeAll(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    listenersBefore = Object.fromEntries(
      SIGNALS.map((event) => [event, process.listeners(event as never) as Function[]]),
    );
  });

  afterEach(async () => {
    if (server) await server.close();
    server = undefined;
    process.chdir(REPO_ROOT);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    // startPoolServer installs process handlers; they must not outlive this file.
    for (const event of SIGNALS) {
      for (const listener of process.listeners(event as never)) {
        if (!listenersBefore[event]!.includes(listener as Function)) {
          process.removeListener(event, listener as never);
        }
      }
    }
  });

  async function boot(manifest: (executable: string) => Record<string, unknown>): Promise<number> {
    const dir = stage(manifest);
    dirs.push(dir);
    const port = await freePort();
    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = "gobuild1";
    process.env.PORT = String(port);
    process.env.CONFIG_DIR = path.join(dir, "config");
    process.env.ADAPTER_K8S_LISTEN_HOST = "127.0.0.1";
    process.env.INTERNAL_HEADER_SECRET = "dispatch-secret-for-this-test";
    delete process.env.TRUST_INTERNAL_HEADERS;
    process.chdir(dir);
    server = await startPoolServer();
    return port;
  }

  async function readyz(port: number): Promise<number> {
    return (await fetch(`http://127.0.0.1:${port}/readyz`)).status;
  }

  async function untilReadyz(port: number, status: number): Promise<void> {
    const deadline = Date.now() + 20_000;
    while ((await readyz(port)) !== status) {
      if (Date.now() > deadline) throw new Error(`/readyz never reported ${status}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  // The 502 reaches the client as the child's socket closes, a moment before the kernel has
  // finished tearing the process down.
  async function untilGone(pid: number): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (alive(pid)) {
      if (Date.now() > deadline) throw new Error(`process ${pid} is still running`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("serves Go routes through the supervised process and gates /readyz on it", async () => {
    const port = await boot((executable) => ({
      goRoutesExecutable: executable,
      outputs: { ...nodeOutput, ...goOutputs(executable) },
    }));
    await untilReadyz(port, 200);

    // Node routes in the same pool are unaffected.
    const node = await fetch(`http://127.0.0.1:${port}/hello`);
    expect(await node.text()).toBe("hello from node");

    const res = await fetch(`http://127.0.0.1:${port}/api/public?q=1`, {
      headers: {
        // Everything a client could try in order to pick the handler or look pre-authorized.
        "x-matched-path": "/api/crash",
        "x-output-id": "/api/crash",
        "x-matched-pathname": "/api/crash",
        "x-mw-evaluated": "ran",
        "x-internal-secret": "dispatch-secret-for-this-test",
        "x-internal-dispatch-proof": "forged",
        "x-next-internal-go-token": "forged",
        "x-app-header": "kept",
      },
    });
    expect(res.status).toBe(200);
    const seen = await res.json();
    expect(seen.route).toBe("echo");
    expect(seen.uri).toBe("/api/public?q=1");
    expect(seen.headers["X-Matched-Path"]).toEqual(["/api/echo"]);
    expect(seen.headers["X-App-Header"]).toEqual(["kept"]);
    for (const name of Object.keys(seen.headers)) {
      expect(name.toLowerCase()).not.toMatch(
        /^x-(next-internal-|internal-|output-id|matched-pathname|mw-)/,
      );
    }
    // The dispatch secret the pool itself runs with is withheld from the child.
    expect(seen.env.INTERNAL_HEADER_SECRET).toBe("");
    expect(seen.env.PORT).not.toBe(String(port));
    expect(realpathSync(seen.cwd)).toBe(process.cwd());

    // Crash the child: readiness is withdrawn, then restored by the restart.
    const crashed = await fetch(`http://127.0.0.1:${port}/api/crash`);
    expect(crashed.status).toBe(502);
    await untilGone(seen.pid);
    await untilReadyz(port, 200);
    const after = await (await fetch(`http://127.0.0.1:${port}/api/public`)).json();
    expect(after.pid).not.toBe(seen.pid);

    // Stopping the pool stops the child.
    await server!.close();
    server = undefined;
    await untilGone(after.pid);
  }, 60_000);

  it("refuses to boot when the manifest lists Go routes without an executable", async () => {
    await expect(
      boot((executable) => ({ outputs: { ...nodeOutput, ...goOutputs(executable) } })),
    ).rejects.toThrow(/lists 2 Go route\(s\) but no goRoutesExecutable/);
  });

  it("refuses to boot when the executable path leaves the application directory", async () => {
    await expect(
      boot((executable) => ({
        goRoutesExecutable: "../outside/go-routes",
        outputs: { ...nodeOutput, ...goOutputs(executable) },
      })),
    ).rejects.toThrow(/goRoutesExecutable escapes the application directory/);
  });

  it("refuses to boot when the executable is missing from the image", async () => {
    await expect(
      boot((executable) => ({
        goRoutesExecutable: ".next/server/absent",
        outputs: { ...nodeOutput, ...goOutputs(executable) },
      })),
    ).rejects.toThrow(/Go route executable not found/);
  });

  it("does not start a Go process for a pool without Go routes", async () => {
    const port = await boot(() => ({ outputs: nodeOutput }));
    await untilReadyz(port, 200);
    expect(await (await fetch(`http://127.0.0.1:${port}/hello`)).text()).toBe("hello from node");
  });
});
