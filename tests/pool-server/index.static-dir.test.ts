// tests/pool-server/index.static-dir.test.ts
// Regression tests for directory paths under /_next/static/ must answer 404
// (matching `next start`), never 500 (EISDIR). The startup static file index records only
// regular files so directories are structurally unmatchable on the request path.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";

const REPO_ROOT = process.cwd();

process.env.NEXT_UNHANDLED_REJECTION_FILTER = "silent";
delete process.env.VALKEY_URL;

const { startPoolServer } = await import("../../src/pool-server/index.js");

function writeStagedDir(): { dir: string; configDir: string } {
  const dir = mkdtempSync(path.join(REPO_ROOT, ".static-dir-stage-"));
  const configDir = path.join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(path.join(dir, "handlers"), { recursive: true });
  mkdirSync(path.join(dir, "public", "sub"), { recursive: true });
  mkdirSync(path.join(dir, ".next", "static", "chunks", "nested"), { recursive: true });

  writeFileSync(path.join(dir, "package.json"), "{}");
  writeFileSync(
    path.join(dir, "handlers", "hello.mjs"),
    `export function handler(req, res) { res.statusCode = 200; res.end("hello"); }\n`,
  );
  writeFileSync(path.join(dir, ".next", "static", "chunks", "app-1234.js"), "console.log(1);");
  writeFileSync(
    path.join(dir, ".next", "static", "chunks", "nested", "leaf.js"),
    "console.log(2);",
  );
  // In-root directory symlink inside .next/static — its child file is indexed, the dir itself is not.
  symlinkSync(
    path.join(dir, ".next", "static", "chunks", "nested"),
    path.join(dir, ".next", "static", "chunks", "linked-dir"),
  );
  writeFileSync(path.join(dir, "public", "sub", "item.txt"), "ok");

  writeFileSync(
    path.join(configDir, "pool-manifest-main.json"),
    JSON.stringify({
      buildId: "dirbuild1",
      poolName: "main",
      outputs: {
        "/hello": {
          id: "/hello",
          filePath: "handlers/hello.mjs",
          pathname: "/hello",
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
      pathnames: ["/hello"],
      i18n: null,
      buildId: "dirbuild1",
      basePath: "",
      middleware: null,
      poolAssignments: { "/hello": "main" },
      pprRoutes: {},
      nextVersion: "16.5.0",
    }),
  );

  return { dir, configDir };
}

describe("N5: directory paths under /_next/static/ answer 404, not 500 (EISDIR)", () => {
  let staged: { dir: string; configDir: string };
  let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;
  let port: number;
  let savedEnv: Record<string, string | undefined>;
  const envKeys = ["POOL_NAME", "NEXT_BUILD_ID", "PORT", "CONFIG_DIR", "TRUST_INTERNAL_HEADERS"];
  let listenersBefore: { uncaught: Function[]; rejection: Function[] };

  beforeAll(async () => {
    listenersBefore = {
      uncaught: process.listeners("uncaughtException") as Function[],
      rejection: process.listeners("unhandledRejection") as Function[],
    };
    savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    staged = writeStagedDir();

    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = "dirbuild1";
    process.env.PORT = "0";
    process.env.CONFIG_DIR = staged.configDir;
    delete process.env.TRUST_INTERNAL_HEADERS;
    process.chdir(staged.dir);

    server = await startPoolServer();
    port = (server.server.address() as AddressInfo).port;
  }, 60_000);

  afterAll(async () => {
    await server?.stop({ graceMs: 100 });
    process.chdir(REPO_ROOT);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const l of process.listeners("uncaughtException")) {
      if (!listenersBefore.uncaught.includes(l)) process.removeListener("uncaughtException", l);
    }
    for (const l of process.listeners("unhandledRejection")) {
      if (!listenersBefore.rejection.includes(l)) process.removeListener("unhandledRejection", l);
    }
    rmSync(staged.dir, { recursive: true, force: true });
  });

  for (const p of [
    "/_next/static/",
    "/_next/static/chunks",
    "/_next/static/chunks/",
    "/_next/static/chunks/nested",
    "/_next/static/chunks/nested/",
    "/_next/static/chunks/linked-dir",
    "/_next/static/chunks/linked-dir/",
  ]) {
    it(`GET ${p} answers 404 instead of 500`, async () => {
      const res = await fetch(`http://127.0.0.1:${port}${p}`);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("Not Found");
    });
  }

  it("still serves files inside those directories and rejects public/ directories cleanly", async () => {
    const fileRes = await fetch(`http://127.0.0.1:${port}/_next/static/chunks/app-1234.js`);
    expect(fileRes.status).toBe(200);
    expect(await fileRes.text()).toBe("console.log(1);");

    const linkedLeaf = await fetch(
      `http://127.0.0.1:${port}/_next/static/chunks/linked-dir/leaf.js`,
    );
    expect(linkedLeaf.status).toBe(200);
    expect(await linkedLeaf.text()).toBe("console.log(2);");

    const publicDir = await fetch(`http://127.0.0.1:${port}/sub`);
    expect(publicDir.status).toBe(404);
  });
});
