// tests/pool-server/index.image-loopback.test.ts
// C1 partial: image-optimizer loopback self-fetch must use the OS-bound listening port
// (PORT=0), and unexpected image-optimization errors must be logged (rate-limited, with
// URL/query redaction) rather than swallowed by a bare catch.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";

const REPO_ROOT = process.cwd();

delete process.env.VALKEY_URL;
delete process.env.NEXT_ENABLE_ADAPTER;
process.env.NEXT_UNHANDLED_REJECTION_FILTER = "silent";

const { startPoolServer, formatImageErrorForLog } = await import("../../src/pool-server/index.js");

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("formatImageErrorForLog", () => {
  it("surfaces error name, message, and cause while redacting query strings and control chars", () => {
    const cause = new Error("connect ECONNREFUSED 127.0.0.1:0\r\nforged-line");
    const err = new TypeError("fetch failed for http://127.0.0.1:3000/img?token=s3cr3t");
    (err as { cause?: unknown }).cause = cause;

    const formatted = formatImageErrorForLog(err);
    expect(formatted).toContain("TypeError: fetch failed");
    expect(formatted).toContain("ECONNREFUSED");
    expect(formatted).toContain("?<redacted>");
    expect(formatted).not.toContain("s3cr3t");
    expect(formatted).not.toMatch(/[\r\n]/);
  });
});

describe("C1: /_next/image loopback under PORT=0 and rate-limited error logging", () => {
  let stagedDir: string;
  let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;
  let boundPort: number;
  const envKeys = [
    "POOL_NAME",
    "NEXT_BUILD_ID",
    "PORT",
    "CONFIG_DIR",
    "ADAPTER_K8S_IMAGE_ERROR_LOG_INTERVAL_MS",
  ];
  let savedEnv: Record<string, string | undefined>;
  let listenersBefore: Record<string, Function[]>;

  beforeAll(async () => {
    savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    listenersBefore = {
      uncaughtException: process.listeners("uncaughtException") as Function[],
      unhandledRejection: process.listeners("unhandledRejection") as Function[],
      SIGTERM: process.listeners("SIGTERM") as Function[],
      SIGINT: process.listeners("SIGINT") as Function[],
    };

    stagedDir = mkdtempSync(path.join(REPO_ROOT, ".smoke-stage-"));
    const configDir = path.join(stagedDir, "config");
    mkdirSync(path.join(stagedDir, "public"), { recursive: true });
    mkdirSync(path.join(stagedDir, "handlers"), { recursive: true });
    mkdirSync(configDir, { recursive: true });

    writeFileSync(path.join(stagedDir, "package.json"), "{}");
    writeFileSync(path.join(stagedDir, "public", "gated.png"), Buffer.from(TINY_PNG_B64, "base64"));
    writeFileSync(
      path.join(stagedDir, "handlers", "dynamic-png.mjs"),
      `export function handler(req, res) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(Buffer.from(${JSON.stringify(TINY_PNG_B64)}, "base64"));
      }\n`,
    );
    // Handler that abruptly destroys the connection without headers so the loopback `fetch`
    // rejects with a transport error (TypeError: fetch failed) hitting the outer catch.
    writeFileSync(
      path.join(stagedDir, "handlers", "reset-img.mjs"),
      `export function handler(req, res) {
        res.socket?.destroy();
      }\n`,
    );
    writeFileSync(
      path.join(stagedDir, "mw.mjs"),
      `export function proxy(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/gated.png") {
          return new Response(Buffer.from(${JSON.stringify(TINY_PNG_B64)}, "base64"), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        if (pathname === "/reset-img") {
          // Stream errors mid-body -> server.ts aborts the HTTP response -> loopback reader throws
          // into the outer image-optimization catch block.
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([0x89, 0x50]));
              controller.error(new Error("upstream stream broke"));
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
      }\n`,
    );
    writeFileSync(
      path.join(configDir, "pool-manifest-main.json"),
      JSON.stringify({
        buildId: "c1build",
        poolName: "main",
        outputs: {
          "/dynamic-png": {
            id: "/dynamic-png",
            filePath: "handlers/dynamic-png.mjs",
            pathname: "/dynamic-png",
            type: "PAGES",
          },
          "/reset-img": {
            id: "/reset-img",
            filePath: "handlers/reset-img.mjs",
            pathname: "/reset-img",
            type: "PAGES",
          },
        },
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
        pathnames: ["/dynamic-png", "/reset-img"],
        i18n: null,
        buildId: "c1build",
        basePath: "",
        middleware: {
          filePath: path.join(stagedDir, "mw.mjs"),
          runtime: "nodejs",
          matchers: [{ regexp: "^\\/(?:gated\\.png|reset-img)$" }],
        },
        poolAssignments: {
          "/dynamic-png": "main",
          "/reset-img": "main",
        },
        pprRoutes: {},
        nextVersion: "16.5.0",
      }),
    );
    writeFileSync(path.join(configDir, "static-assets.json"), JSON.stringify([]));

    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = "c1build";
    process.env.PORT = "0";
    process.env.CONFIG_DIR = configDir;
    process.env.ADAPTER_K8S_IMAGE_ERROR_LOG_INTERVAL_MS = "150";
    process.chdir(stagedDir);
    server = await startPoolServer();
    boundPort = (server.server.address() as AddressInfo).port;
  }, 60_000);

  afterAll(async () => {
    await server?.close().catch(() => undefined);
    process.chdir(REPO_ROOT);
    rmSync(stagedDir, { recursive: true, force: true });
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    for (const [event, before] of Object.entries(listenersBefore)) {
      for (const l of process.listeners(event as "SIGTERM")) {
        if (!before.includes(l as Function)) process.removeListener(event as "SIGTERM", l as never);
      }
    }
  });

  it("self-fetches route-served and middleware-covered images over the OS-bound port when PORT=0", async () => {
    expect(boundPort).toBeGreaterThan(0);

    const routeRes = await fetch(
      `http://127.0.0.1:${boundPort}/_next/image?url=/dynamic-png&w=640&q=75`,
      { headers: { accept: "image/webp" } },
    );
    expect(routeRes.status).toBe(200);
    expect(routeRes.headers.get("content-type")).toBe("image/webp");
    expect((await routeRes.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const mwRes = await fetch(
      `http://127.0.0.1:${boundPort}/_next/image?url=/gated.png&w=640&q=75`,
      { headers: { accept: "image/webp" } },
    );
    expect(mwRes.status).toBe(200);
    expect(mwRes.headers.get("content-type")).toBe("image/webp");
    expect((await mwRes.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("logs unexpected image-optimization errors with redacted URL and rate-limiting", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const target = `http://127.0.0.1:${boundPort}/_next/image?url=${encodeURIComponent(
        "/reset-img?token=topsecret123",
      )}&w=640&q=75`;

      // Three rapid sequential failures inside the 150ms rate-limit window: all return 500,
      // only the first emits an error log (carrying the failure cause and redacted URL).
      for (let i = 0; i < 3; i++) {
        const res = await fetch(target);
        expect(res.status).toBe(500);
        expect(await res.text()).toBe("Image optimization failed");
      }

      const imageLogs = () =>
        errorSpy.mock.calls
          .map((args) => args.map(String).join(" "))
          .filter((line) => line.includes("[pool-server] Image optimization failed"));

      expect(imageLogs()).toHaveLength(1);
      expect(imageLogs()[0]).toContain("/reset-img?<redacted>");
      expect(imageLogs()[0]).toMatch(/Error:/);
      expect(imageLogs()[0]).not.toContain("topsecret123");

      // After the window elapses, the next failure logs again and reports the 2 suppressed errors.
      await new Promise((resolve) => setTimeout(resolve, 180));
      const fourth = await fetch(target);
      expect(fourth.status).toBe(500);
      expect(await fourth.text()).toBe("Image optimization failed");

      const logsAfterWindow = imageLogs();
      expect(logsAfterWindow).toHaveLength(2);
      expect(logsAfterWindow[1]).toContain("(2 similar error(s) suppressed)");
    } finally {
      errorSpy.mockRestore();
    }
  });
});
