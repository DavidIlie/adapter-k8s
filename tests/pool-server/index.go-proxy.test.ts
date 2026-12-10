// tests/pool-server/index.go-proxy.test.ts
//
// A real pool server booted from a manifest that declares a `proxy.go` executable. Requests
// arrive with no trusted dispatch verdict, so Phase 1 must run the proxy itself: this is the
// fail-safe tier, and the only one that sees request bodies.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  buildGoProxyFixture,
  hasGoToolchain,
  type GoProxyFixture,
} from "../helpers/go-proxy-fixture.js";

const REPO_ROOT = process.cwd();

delete process.env.VALKEY_URL;
delete process.env.NEXT_ENABLE_ADAPTER;

const { startPoolServer } = await import("../../src/pool-server/index.js");

const envKeys = [
  "POOL_NAME",
  "NEXT_BUILD_ID",
  "PORT",
  "CONFIG_DIR",
  "RELEASE_NAME",
  "ADAPTER_K8S_LISTEN_HOST",
] as const;
const events = ["uncaughtException", "unhandledRejection", "SIGTERM", "SIGINT"] as const;
const savedEnv: Record<string, string | undefined> = Object.fromEntries(
  envKeys.map((key) => [key, process.env[key]]),
);
const listenersBefore: Record<string, Function[]> = Object.fromEntries(
  events.map((event) => [event, process.listeners(event as "SIGTERM") as Function[]]),
);

const EXECUTABLE = ".next/server/go-proxy-fixture";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe.skipIf(!hasGoToolchain())("pool server with a proxy.go build", () => {
  let fixture: GoProxyFixture;
  let dir: string;
  let configDir: string;
  let port: number;
  let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;

  const writeManifest = (executablePath: string) =>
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
          shouldNormalizeNextData: false,
          rsc: { header: "rsc", suffix: ".rsc" },
        },
        pathnames: [],
        i18n: null,
        buildId: "goproxy1",
        basePath: "",
        middleware: {
          filePath: executablePath,
          runtime: "go",
          executablePath,
          matchers: [{ regexp: "^(?!/unmatched).*$" }],
        },
        poolAssignments: {},
        pprRoutes: {},
        nextVersion: "16.5.1",
      }),
    );
  const url = (target: string) => `http://127.0.0.1:${port}${target}`;

  beforeAll(async () => {
    fixture = buildGoProxyFixture();
    dir = mkdtempSync(path.join(REPO_ROOT, ".go-proxy-pool-stage-"));
    configDir = path.join(dir, "config");
    mkdirSync(path.join(dir, ".next", "server"), { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), "{}");
    copyFileSync(fixture.executablePath, path.join(dir, EXECUTABLE));
    writeFileSync(
      path.join(configDir, "pool-manifest-main.json"),
      JSON.stringify({ buildId: "goproxy1", poolName: "main", outputs: {} }),
    );
    port = await freePort();
    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = "goproxy1";
    process.env.PORT = String(port);
    process.env.CONFIG_DIR = configDir;
    process.env.ADAPTER_K8S_LISTEN_HOST = "127.0.0.1";
    process.chdir(dir);
  }, 180_000);

  afterAll(async () => {
    if (server) await server.close().catch(() => undefined);
    process.chdir(REPO_ROOT);
    if (dir) rmSync(dir, { recursive: true, force: true });
    fixture?.cleanup();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    for (const event of events) {
      for (const listener of process.listeners(event as "SIGTERM")) {
        if (!(listenersBefore[event] ?? []).includes(listener as Function)) {
          process.removeListener(event as "SIGTERM", listener as never);
        }
      }
    }
  });

  it.each([
    ["is missing", ".next/server/absent", /Go proxy executable not found/],
    ["escapes the app directory", "../outside", /escapes the app directory/],
  ])(
    "refuses to start when the executable %s",
    async (_name, executablePath, message) => {
      writeManifest(executablePath);
      await expect(startPoolServer()).rejects.toThrow(message);
      await expect(fetch(url("/healthz"))).rejects.toThrow();
    },
    60_000,
  );

  it("boots, reports ready, and runs the proxy on untrusted requests", async () => {
    writeManifest(EXECUTABLE);
    server = await startPoolServer();
    expect((await fetch(url("/readyz"))).status).toBe(200);

    const denied = await fetch(url("/deny"));
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toBe('Bearer realm="app"');
    expect(await denied.text()).toBe("denied");

    const redirected = await fetch(url("/redirect"), { redirect: "manual" });
    expect(redirected.status).toBe(307);
    expect(redirected.headers.get("location")).toBe("/login?next=%2Fredirect");
    expect(redirected.headers.getSetCookie()).toEqual(["flash=login; Path=/"]);
  }, 60_000);

  it("ignores a client's own dispatch verdict and still runs the proxy", async () => {
    const response = await fetch(url("/deny"), {
      headers: { "x-mw-evaluated": "ran", "x-output-id": "/deny", "x-upstream-pool": "main" },
    });
    expect(response.status).toBe(401);
  });

  it("hands the proxy the client's own target and request body", async () => {
    const target = "/echo?a=%2F&empty=&c=x.rsc";
    const response = await fetch(url(target), {
      method: "POST",
      headers: { "content-type": "text/plain", "x-next-internal-go-token": "forged" },
      body: "phase one body",
    });
    expect(response.status).toBe(200);
    const seen = (await response.json()) as {
      method: string;
      requestURI: string;
      host: string;
      body: string;
      headers: Record<string, string[]>;
    };
    expect(seen).toMatchObject({
      method: "POST",
      requestURI: target,
      host: `127.0.0.1:${port}`,
      body: "phase one body",
    });
    expect(Object.keys(seen.headers).map((name) => name.toLowerCase())).not.toContain(
      "x-next-internal-go-token",
    );
  });

  it("answers 500 and withdraws readiness while the proxy is down, then recovers", async () => {
    expect((await fetch(url("/crash"))).status).toBe(500);
    await expect.poll(async () => (await fetch(url("/readyz"))).status).toBe(503);
    // Liveness is unaffected: the pod is not broken, its proxy is restarting.
    expect((await fetch(url("/healthz"))).status).toBe(200);
    await expect
      .poll(async () => (await fetch(url("/readyz"))).status, { timeout: 15_000 })
      .toBe(200);
    expect((await fetch(url("/deny"))).status).toBe(401);
  }, 30_000);
});
