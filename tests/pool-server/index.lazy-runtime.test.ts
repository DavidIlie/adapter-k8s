// tests/pool-server/index.lazy-runtime.test.ts
// P5: cold-start + RSS reduction — imageRuntime (next/dist/server/image-optimizer + sharp)
// and the edge sandbox (next/dist/server/web/sandbox) stay unloaded until actually needed.
// First-use initialization must remain race-safe and surface errors exactly as before.
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createPoolServer } from "../../src/pool-server/server.js";

const REPO_ROOT = process.cwd();
const nodeRequire = createRequire(path.join(REPO_ROOT, "package.json"));

delete process.env.VALKEY_URL;
delete process.env.NEXT_ENABLE_ADAPTER;
process.env.NEXT_UNHANDLED_REJECTION_FILTER = "silent";

const { startPoolServer } = await import("../../src/pool-server/index.js");

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function loadedMatchingModules(pattern: RegExp): string[] {
  return Object.keys(nodeRequire.cache).filter((key) => pattern.test(key));
}

function createStage(
  parentDir: string,
  options: {
    imagesConfig?: Record<string, unknown>;
    edgeOutput?: boolean;
    middlewareManifestFunctions?: Record<string, { name: string; files: string[] }>;
  } = {},
) {
  const dir = mkdtempSync(path.join(parentDir, ".smoke-stage-"));
  const configDir = path.join(dir, "config");
  mkdirSync(path.join(dir, "public"), { recursive: true });
  mkdirSync(path.join(dir, "handlers"), { recursive: true });
  mkdirSync(path.join(dir, ".next", "server"), { recursive: true });
  mkdirSync(configDir, { recursive: true });

  writeFileSync(path.join(dir, "package.json"), "{}");
  writeFileSync(path.join(dir, "public", "tiny.png"), TINY_PNG);
  writeFileSync(
    path.join(dir, "handlers", "hello.mjs"),
    `export function handler(req, res) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("hello");
    }\n`,
  );

  if (options.imagesConfig) {
    writeFileSync(
      path.join(dir, ".next", "required-server-files.json"),
      JSON.stringify({ config: { images: options.imagesConfig } }),
    );
  }
  if (options.middlewareManifestFunctions) {
    writeFileSync(
      path.join(dir, ".next", "server", "middleware-manifest.json"),
      JSON.stringify({ middleware: {}, functions: options.middlewareManifestFunctions }),
    );
  }

  const outputs: Record<string, unknown> = {
    "/hello": {
      id: "/hello",
      filePath: "handlers/hello.mjs",
      pathname: "/hello",
      type: "PAGES",
    },
  };
  const poolAssignments: Record<string, string> = { "/hello": "main" };
  const pathnames = ["/hello"];
  if (options.edgeOutput) {
    outputs["/edge-route"] = {
      id: "/edge-route",
      filePath: ".next/server/edge-route.js",
      pathname: "/edge-route",
      type: "APP_ROUTE",
      runtime: "edge",
    };
    poolAssignments["/edge-route"] = "main";
    pathnames.push("/edge-route");
  }

  writeFileSync(
    path.join(configDir, "pool-manifest-main.json"),
    JSON.stringify({
      buildId: "lazybuild1",
      poolName: "main",
      outputs,
    }),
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
      pathnames,
      i18n: null,
      buildId: "lazybuild1",
      basePath: "",
      middleware: null,
      poolAssignments,
      pprRoutes: {},
      nextVersion: "16.5.0",
    }),
  );
  return { dir, configDir };
}

describe("pool-server lazy runtime loading (P5)", () => {
  const envKeys = ["POOL_NAME", "NEXT_BUILD_ID", "PORT", "CONFIG_DIR", "RELEASE_NAME"];
  const activeCleanups: Array<() => Promise<void>> = [];

  async function bootPool(stage: { dir: string; configDir: string }) {
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const listenersBefore = {
      uncaughtException: process.listeners("uncaughtException") as Function[],
      unhandledRejection: process.listeners("unhandledRejection") as Function[],
      SIGTERM: process.listeners("SIGTERM") as Function[],
      SIGINT: process.listeners("SIGINT") as Function[],
    };
    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = "lazybuild1";
    process.env.PORT = "0";
    process.env.CONFIG_DIR = stage.configDir;
    process.chdir(stage.dir);
    const server = await startPoolServer();
    const port = (server.server.address() as AddressInfo).port;
    activeCleanups.push(async () => {
      await server.close().catch(() => undefined);
      process.chdir(REPO_ROOT);
      rmSync(stage.dir, { recursive: true, force: true });
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      for (const event of Object.keys(listenersBefore) as Array<keyof typeof listenersBefore>) {
        for (const l of process.listeners(event)) {
          if (!listenersBefore[event].includes(l as Function)) {
            process.removeListener(event, l as never);
          }
        }
      }
    });
    return { server, port };
  }

  afterEach(async () => {
    while (activeCleanups.length > 0) {
      await activeCleanups.pop()!();
    }
  });

  // Order matters within this describe block: the first two tests run while the worker's
  // CJS require.cache has not yet loaded image-optimizer, sharp, or web/sandbox.
  it("keeps image optimizer, sharp, and edge sandbox unloaded on a Node-only pool (including unoptimized 404 probes)", async () => {
    const stage = createStage(REPO_ROOT, { imagesConfig: { unoptimized: true } });
    const { port } = await bootPool(stage);

    const hello = await fetch(`http://127.0.0.1:${port}/hello`);
    expect(hello.status).toBe(200);
    expect(await hello.text()).toBe("hello");

    const img = await fetch(`http://127.0.0.1:${port}/_next/image?url=/tiny.png&w=640&q=75`);
    expect(img.status).toBe(404);

    expect(
      loadedMatchingModules(/image-optimizer|[/\\]sharp[/\\]|web[/\\]sandbox|body-streams/),
    ).toEqual([]);
  });

  it("verifies image-optimizer at readiness while keeping sharp and edge sandbox unloaded until first resize", async () => {
    const stage = createStage(REPO_ROOT);
    const { port } = await bootPool(stage);

    // Readiness verifies the Next image-optimizer module after listen, while native sharp and
    // the edge sandbox remain unloaded until an actual image resize runs.
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/hello`)).status).toBe(200);
    expect(loadedMatchingModules(/[/\\]sharp[/\\]|web[/\\]sandbox/)).toEqual([]);

    // Fan out concurrent first /_next/image requests against the cold sharp encoder.
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        fetch(`http://127.0.0.1:${port}/_next/image?url=/tiny.png&w=640&q=75`, {
          headers: { accept: "image/webp" },
        }),
      ),
    );
    const bodies = await Promise.all(
      responses.map(async (res) => {
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("image/webp");
        return Buffer.from(await res.arrayBuffer());
      }),
    );
    for (const body of bodies) {
      expect(body.equals(bodies[0]!)).toBe(true);
    }

    // Image optimizer is now loaded, while edge sandbox remains unloaded.
    expect(loadedMatchingModules(/image-optimizer/).length).toBeGreaterThan(0);
    expect(loadedMatchingModules(/web[/\\]sandbox/)).toEqual([]);
  });

  it("reports NOT READY when image optimization is enabled but Next's image runtime cannot be loaded", async () => {
    // Stage outside the repo root so `next/dist/server/image-optimizer` cannot be resolved:
    // readiness must report 503 so cutover stops instead of promoting a pool whose /_next/image 500s.
    const stage = createStage(os.tmpdir());
    const { port } = await bootPool(stage);

    const readyz = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(readyz.status).toBe(503);
    const healthz = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(healthz.status).toBe(200);
  });

  it("survives an unauthenticated WebSocket Upgrade request even when next/dist/compiled/ws is missing", async () => {
    const stage = createStage(os.tmpdir(), { imagesConfig: { unoptimized: true } });
    const exitCalls: unknown[] = [];
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCalls.push(code);
      return undefined as never;
    }) as typeof process.exit);
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.prependListener("uncaughtException", onUncaught);

    try {
      const { port } = await bootPool(stage);
      expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);

      await new Promise<void>((resolve) => {
        const sock = connect(port, "127.0.0.1", () => {
          sock.write(
            "GET /hello HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
              "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
          );
        });
        sock.on("error", () => resolve());
        sock.on("close", () => resolve());
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 500);
      });

      expect(uncaught).toEqual([]);
      expect(exitCalls).toEqual([]);
      // Pod stays healthy after the upgrade probe.
      expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
    } finally {
      process.removeListener("uncaughtException", onUncaught);
      exitSpy.mockRestore();
    }
  });

  it("catches synchronous throws inside createPoolServer onUpgrade without leaking uncaughtException", async () => {
    const srv = createPoolServer({
      port: 0,
      onRequest: (_req, res) => {
        res.writeHead(200);
        res.end("ok");
      },
      onUpgrade: () => {
        throw new Error("sync upgrade boom");
      },
      readiness: () => ({ ready: true, reason: "ok" }),
    });
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.prependListener("uncaughtException", onUncaught);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const { port } = await srv.start();
      await new Promise<void>((resolve) => {
        const sock = connect(port, "127.0.0.1", () => {
          sock.write(
            "GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
              "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
          );
        });
        sock.on("error", () => resolve());
        sock.on("close", () => resolve());
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 500);
      });

      expect(uncaught).toEqual([]);
      expect(errSpy).toHaveBeenCalledWith(
        "Unhandled WebSocket upgrade error:",
        expect.objectContaining({ message: "sync upgrade boom" }),
      );
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    } finally {
      process.removeListener("uncaughtException", onUncaught);
      errSpy.mockRestore();
      await srv.stop({ graceMs: 100 });
    }
  });

  it("reports NOT READY when an edge-output pool cannot load the edge sandbox", async () => {
    // Stage outside the repo root with images unoptimized so only `next/dist/server/web/sandbox`
    // fails — proves the edge sandbox error surfaces cleanly during readiness verification.
    const stage = createStage(os.tmpdir(), {
      imagesConfig: { unoptimized: true },
      edgeOutput: true,
      middlewareManifestFunctions: {
        "/edge-route/route": { name: "app/edge-route/route", files: [] },
      },
    });
    const { port } = await bootPool(stage);

    const readyz = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(readyz.status).toBe(503);
  });

  it("loads the edge sandbox when the pool owns an edge output and maps its staged files", async () => {
    const stage = createStage(REPO_ROOT, {
      edgeOutput: true,
      middlewareManifestFunctions: {
        "/edge-route/route": {
          name: "app/edge-route/route",
          files: ["server/edge-route.js"],
        },
      },
    });
    writeFileSync(path.join(stage.dir, ".next", "server", "edge-route.js"), "// edge bundle\n");
    const { port } = await bootPool(stage);

    const readyz = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(readyz.status).toBe(200);
    expect(loadedMatchingModules(/web[/\\]sandbox/).length).toBeGreaterThan(0);
  });
});
