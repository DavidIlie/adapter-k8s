// tests/pool-server/index.headers.test.ts
// Response cache-control precedence, Phase 2 metadata validation, and N18 _rsc cache-poisoning
// guards at the real startPoolServer() HTTP boundary.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { cdnTagForBuildId } from "../../src/cdn-tags.js";

const REPO_ROOT = process.cwd();
const BUILD_ID = "headersbuild1";
const BUILD_TAG = cdnTagForBuildId(BUILD_ID);

delete process.env.VALKEY_URL;
delete process.env.NEXT_ENABLE_ADAPTER;
process.env.NEXT_UNHANDLED_REJECTION_FILTER = "silent";

const { startPoolServer } = await import("../../src/pool-server/index.js");

function writeStagedDir(): { dir: string; configDir: string } {
  const dir = mkdtempSync(path.join(REPO_ROOT, ".headers-stage-"));
  const configDir = path.join(dir, "config");
  mkdirSync(path.join(dir, "public"), { recursive: true });
  mkdirSync(path.join(dir, "handlers"), { recursive: true });
  mkdirSync(configDir, { recursive: true });

  writeFileSync(path.join(dir, "package.json"), "{}");
  writeFileSync(path.join(dir, "public", "header-priority.txt"), "priority body");
  writeFileSync(path.join(dir, "public", "probe.txt"), "probe body");
  writeFileSync(path.join(dir, "public", "mw-probe.txt"), "mw probe body");
  writeFileSync(path.join(dir, "public", "mw-stale.txt"), "mw stale body");
  writeFileSync(path.join(dir, "public", "stale.txt"), "stale body");

  writeFileSync(
    path.join(dir, "handlers", "mw-covered.mjs"),
    `export function handler(req, res) {
       res.writeHead(200, {
         "cache-control": "public, max-age=7777",
         "cache-tag": "handler-tag",
         "content-type": "text/plain",
       });
       res.end("covered");
     }`,
  );
  writeFileSync(
    path.join(dir, "handlers", "mw-nostore.mjs"),
    `export function handler(req, res) {
       res.setHeader("cache-control", "no-store");
       res.writeHead(200, { "content-type": "text/plain" });
       res.end("nostore");
     }`,
  );
  writeFileSync(
    path.join(dir, "handlers", "echo.mjs"),
    `export function handler(req, res, ctx) {
       const meta = (ctx && ctx.requestMeta) || {};
       res.writeHead(200, { "content-type": "application/json" });
       res.end(JSON.stringify({
         resolvedPathname: meta.resolvedPathname ?? null,
         rewrittenPathname: meta.rewrittenPathname ?? null,
         query: meta.query ?? null,
       }));
     }`,
  );

  writeFileSync(
    path.join(configDir, "pool-manifest-main.json"),
    JSON.stringify({
      buildId: BUILD_ID,
      poolName: "main",
      outputs: {
        "/mw-covered": {
          id: "/mw-covered",
          filePath: "handlers/mw-covered.mjs",
          pathname: "/mw-covered",
          type: "PAGES",
        },
        "/mw-nostore": {
          id: "/mw-nostore",
          filePath: "handlers/mw-nostore.mjs",
          pathname: "/mw-nostore",
          type: "PAGES",
        },
        "/echo-target": {
          id: "/echo-target",
          filePath: "handlers/echo.mjs",
          pathname: "/echo-target",
          type: "PAGES",
        },
      },
    }),
  );
  writeFileSync(
    path.join(configDir, "routing-manifest.json"),
    JSON.stringify({
      routeGraph: {
        beforeMiddleware: [
          {
            source: "/header-priority.txt",
            sourceRegex: "(?i:^\\/header-priority\\.txt(?:\\/)?$)",
            headers: { "Cache-Control": "max-age=1234" },
          },
        ],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: true,
        rsc: { header: "rsc", suffix: ".rsc" },
      },
      pathnames: ["/mw-covered", "/mw-nostore", "/echo-target"],
      i18n: null,
      buildId: BUILD_ID,
      basePath: "",
      middleware: {
        filePath: path.join(dir, "mw.mjs"),
        runtime: "nodejs",
        matchers: [{ regexp: "^\\/mw-" }],
      },
      poolAssignments: {
        "/mw-covered": "main",
        "/mw-nostore": "main",
        "/echo-target": "main",
      },
      pprRoutes: {},
      nextVersion: "16.3.8",
    }),
  );
  writeFileSync(
    path.join(dir, "mw.mjs"),
    `export function proxy(request) {
      if (new URL(request.url).pathname === "/mw-scheme") {
        const protocol = new URL(request.url).protocol;
        return new Response(protocol, { headers: {
          "set-cookie": protocol === "https:" ? "production-session=1; Secure; Path=/" : "development-session=1; Path=/"
        } });
      }
    }\n`,
  );
  writeFileSync(
    path.join(configDir, "static-assets.json"),
    JSON.stringify([
      {
        pathname: "/header-priority.txt",
        filePath: "public/header-priority.txt",
        cacheControl: "public, max-age=3600",
      },
      {
        pathname: "/probe.txt",
        filePath: "public/probe.txt",
        cacheControl: "public, max-age=3600",
      },
      {
        pathname: "/mw-probe.txt",
        filePath: "public/mw-probe.txt",
        cacheControl: "public, max-age=3600",
      },
    ]),
  );
  return { dir, configDir };
}

async function getFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe("pool-server response cache-control precedence & trust boundary", () => {
  let staged: { dir: string; configDir: string };
  let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;
  let port: number;
  let savedEnv: Record<string, string | undefined>;
  const envKeys = [
    "POOL_NAME",
    "NEXT_BUILD_ID",
    "PORT",
    "CONFIG_DIR",
    "RELEASE_NAME",
    "TRUST_INTERNAL_HEADERS",
  ];
  let listenersBefore: {
    uncaught: Function[];
    rejection: Function[];
    sigterm: Function[];
    sigint: Function[];
  };

  beforeAll(async () => {
    listenersBefore = {
      uncaught: process.listeners("uncaughtException") as Function[],
      rejection: process.listeners("unhandledRejection") as Function[],
      sigterm: process.listeners("SIGTERM") as Function[],
      sigint: process.listeners("SIGINT") as Function[],
    };
    savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    staged = writeStagedDir();
    port = await getFreePort();

    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = BUILD_ID;
    process.env.PORT = String(port);
    process.env.CONFIG_DIR = staged.configDir;
    process.env.TRUST_INTERNAL_HEADERS = "1";

    process.chdir(staged.dir);
    server = await startPoolServer();
  }, 60_000);

  afterAll(async () => {
    if (server) await server.close();
    process.chdir(REPO_ROOT);
    rmSync(staged.dir, { recursive: true, force: true });
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    const prune = (
      event: "uncaughtException" | "unhandledRejection" | "SIGTERM" | "SIGINT",
      before: Function[],
    ) => {
      for (const l of process.listeners(event)) {
        if (!before.includes(l as Function)) process.removeListener(event, l);
      }
    };
    prune("uncaughtException", listenersBefore.uncaught);
    prune("unhandledRejection", listenersBefore.rejection);
    prune("SIGTERM", listenersBefore.sigterm);
    prune("SIGINT", listenersBefore.sigint);
  });

  it("middleware observes sanitized client scheme from x-forwarded-proto (https, http, and rejects javascript:)", async () => {
    for (const [forwarded, protocol, cookie] of [
      ["https", "https:", "production-session"],
      ["http", "http:", "development-session"],
      ["javascript:", "http:", "development-session"],
    ] as const) {
      const res = await fetch(`http://127.0.0.1:${port}/mw-scheme`, {
        headers: { "x-forwarded-proto": forwarded },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(protocol);
      expect(res.headers.get("set-cookie")).toContain(cookie);
    }
  });

  it("public manifest files honor next.config headers() and Phase 2 x-resolved-headers over defaults, keeping tag & ETag/304", async () => {
    const p2 = await fetch(`http://127.0.0.1:${port}/header-priority.txt`, {
      headers: {
        "x-output-id": "/header-priority.txt",
        "x-mw-evaluated": "skip-nomatch",
        "x-resolved-headers": JSON.stringify({
          "cache-control": "max-age=1234",
          "x-custom-resolved": "1",
        }),
      },
    });
    expect(p2.status).toBe(200);
    expect(await p2.text()).toBe("priority body");
    expect(p2.headers.get("cache-control")).toBe("max-age=1234");
    expect(p2.headers.get("x-custom-resolved")).toBe("1");

    const p1Header = await fetch(`http://127.0.0.1:${port}/header-priority.txt`);
    expect(p1Header.status).toBe(200);
    expect(p1Header.headers.get("cache-control")).toBe("max-age=1234");

    const def = await fetch(`http://127.0.0.1:${port}/probe.txt`);
    expect(def.status).toBe(200);
    expect(await def.text()).toBe("probe body");
    expect(def.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(def.headers.get("cache-tag")).toBe(BUILD_TAG);
    const etag = def.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(
      (await fetch(`http://127.0.0.1:${port}/probe.txt`, { headers: { "if-none-match": etag! } }))
        .status,
    ).toBe(304);
  });

  it("N31: disk last-resort public file sends max-age=0 with Content-Length (GET & HEAD), merges Phase 2 headers, 405s writes, and lets missing paths fall through", async () => {
    const get = await fetch(`http://127.0.0.1:${port}/stale.txt`);
    expect(get.status).toBe(200);
    expect(await get.text()).toBe("stale body");
    expect(get.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(get.headers.get("cache-tag")).toBeNull();
    expect(get.headers.get("content-length")).toBe(String("stale body".length));

    const head = await fetch(`http://127.0.0.1:${port}/stale.txt`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String("stale body".length));
    expect(head.headers.get("transfer-encoding")).toBeNull();
    expect(await head.text()).toBe("");

    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const write = await fetch(`http://127.0.0.1:${port}/stale.txt`, {
        method,
        ...(method === "POST" || method === "PUT" || method === "PATCH" ? { body: "nope" } : {}),
      });
      expect(write.status, method).toBe(405);
      expect(write.headers.get("allow"), method).toBe("GET, HEAD");
      expect(write.headers.get("cache-tag"), method).toBeNull();
      expect(await write.text(), method).toBe("");
    }

    const missingWrite = await fetch(`http://127.0.0.1:${port}/no-such-public-file.txt`, {
      method: "POST",
      body: "x",
    });
    expect(missingWrite.status).not.toBe(405);

    const p2Disk = await fetch(`http://127.0.0.1:${port}/stale.txt`, {
      headers: {
        "x-output-id": "/stale.txt",
        "x-mw-evaluated": "skip-nomatch",
        "x-resolved-headers": JSON.stringify({
          "cache-control": "max-age=1234",
          "x-custom-resolved": "1",
        }),
      },
    });
    expect(p2Disk.status).toBe(200);
    expect(p2Disk.headers.get("cache-control")).toBe("max-age=1234");
    expect(p2Disk.headers.get("x-custom-resolved")).toBe("1");
    expect(p2Disk.headers.get("cache-tag")).toBe(BUILD_TAG);
  });

  it("middleware-covered routes force no-cache against shared freshness & handler defaults, allow private/max-age=0, and never weaken no-store or PPR", async () => {
    // Explicit non-shared policy (max-age=0) wins on middleware-covered public file without cache-tag.
    const mwFile = await fetch(`http://127.0.0.1:${port}/mw-probe.txt`, {
      headers: {
        "x-output-id": "/mw-probe.txt",
        "x-mw-evaluated": "ran",
        "x-resolved-headers": JSON.stringify({
          "cache-control": "public, max-age=0, must-revalidate",
          "x-mw-marker": "adapter-k8s-e2e",
        }),
      },
    });
    expect(mwFile.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(mwFile.headers.get("x-mw-marker")).toBe("adapter-k8s-e2e");
    expect(mwFile.headers.get("cache-tag")).toBeNull();

    // Positive shared freshness on middleware-covered handler is forced to no-cache (CDN cannot bypass middleware).
    const positive = await fetch(`http://127.0.0.1:${port}/mw-covered`, {
      headers: {
        "x-output-id": "/mw-covered",
        "x-mw-evaluated": "ran",
        "x-resolved-headers": JSON.stringify({
          "cache-control": "max-age=2345",
          "x-mw-marker": "adapter-k8s-e2e",
        }),
      },
    });
    expect(positive.headers.get("cache-control")).toBe("no-cache");
    expect(positive.headers.get("x-mw-marker")).toBe("adapter-k8s-e2e");
    expect(positive.headers.get("cache-tag")).toBeNull();

    // `private` vetoes shared-cache storage and is honored.
    const priv = await fetch(`http://127.0.0.1:${port}/mw-covered`, {
      headers: {
        "x-output-id": "/mw-covered",
        "x-mw-evaluated": "ran",
        "x-resolved-headers": JSON.stringify({ "cache-control": "private, max-age=60" }),
      },
    });
    expect(priv.headers.get("cache-control")).toBe("private, max-age=60");
    expect(priv.headers.get("cache-tag")).toBeNull();

    // Without resolved cache-control, handler's own max-age=7777 & cache-tag are stripped.
    const bare = await fetch(`http://127.0.0.1:${port}/mw-covered`, {
      headers: { "x-output-id": "/mw-covered", "x-mw-evaluated": "ran" },
    });
    expect(bare.headers.get("cache-control")).toBe("no-cache");
    expect(bare.headers.get("cache-tag")).toBeNull();

    // Handler's own no-store and PPR's no-store are never weakened by resolved cache-control.
    const noStore = await fetch(`http://127.0.0.1:${port}/mw-nostore`, {
      headers: {
        "x-output-id": "/mw-nostore",
        "x-mw-evaluated": "ran",
        "x-resolved-headers": JSON.stringify({ "cache-control": "max-age=2345" }),
      },
    });
    expect(["no-cache", "no-store"]).toContain(noStore.headers.get("cache-control"));
    expect(noStore.headers.get("cache-tag")).toBeNull();

    const ppr = await fetch(`http://127.0.0.1:${port}/mw-covered`, {
      headers: {
        "x-nextjs-ppr": "1",
        "x-output-id": "/mw-covered",
        "x-mw-evaluated": "ran",
        "x-resolved-headers": JSON.stringify({ "cache-control": "max-age=1234" }),
      },
    });
    expect(ppr.headers.get("cache-control")).toBe("no-store");
    expect(ppr.headers.get("cache-tag")).toBeNull();
  });

  it("Phase 2 forwards trusted x-invoke-path/x-invoke-query and falls back wholly to Phase 1 on any malformed verdict header", async () => {
    const trusted = await fetch(`http://127.0.0.1:${port}/echo-public`, {
      headers: {
        "x-output-id": "/echo-target",
        "x-mw-evaluated": "skip-nomatch",
        "x-invoke-path": "/echo-target?item=one&item=two",
        "x-invoke-query": JSON.stringify({ item: ["one", "two"] }),
      },
    });
    expect(trusted.status).toBe(200);
    expect(await trusted.json()).toEqual({
      resolvedPathname: "/echo-target",
      rewrittenPathname: "/echo-target",
      query: { item: ["one", "two"] },
    });

    // Any malformed Phase 2 payload invalidates the whole verdict (does not dispatch /does-not-exist).
    const malformedCases: Array<Record<string, string>> = [
      { "x-invoke-query": "{not json" },
      { "x-resolved-headers": JSON.stringify({ authorization: [123] }) },
      { "x-mw-request-headers": JSON.stringify({ authorization: [123] }) },
      { "x-adapter-k8s-execution-deadline": "not-a-deadline" },
      { "x-route-matches": JSON.stringify({ id: ["not", "strings-at-the-field"] }) },
    ];
    for (const malformed of malformedCases) {
      const res = await fetch(`http://127.0.0.1:${port}/echo-target`, {
        headers: { "x-output-id": "/does-not-exist", "x-mw-evaluated": "none", ...malformed },
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { resolvedPathname: string | null }).resolvedPathname).toBe(
        "/echo-target",
      );
    }

    // Stale upstream cache-control is also discarded when sibling metadata forces Phase 1.
    await fetch(`http://127.0.0.1:${port}/mw-covered`);
    const fallback = await fetch(`http://127.0.0.1:${port}/mw-stale.txt`, {
      headers: {
        "x-output-id": "/mw-stale.txt",
        "x-mw-evaluated": "ran",
        "x-resolved-headers": JSON.stringify({ "cache-control": "no-store" }),
        "x-invoke-query": "{not json",
      },
    });
    expect(fallback.status).toBe(200);
    expect(await fallback.text()).toBe("mw stale body");
    expect(fallback.headers.get("cache-control")).toBe("no-cache");
  });

  // N18 (SECURITY): unvalidated/forged/mismatched _rsc params must never enter a shared cache.
  it("N18: forces no-store and strips cache-tag on missing, forged, or header-mismatched _rsc (outranking app headers)", async () => {
    const blocked: Array<[string, Record<string, string>]> = [
      ["/probe.txt", { rsc: "1" }],
      [
        "/probe.txt?_rsc=DEADBEEFdeadbeef",
        { rsc: "1", "next-router-state-tree": "%5B%22%22%2C%7B%7D%5D" },
      ],
      [
        "/probe.txt?_rsc=_i_aeImnuN6u1u1r",
        { rsc: "1", "next-router-prefetch": "1", "next-router-segment-prefetch": "/_index" },
      ],
      [
        "/mw-covered",
        {
          rsc: "1",
          "x-output-id": "/mw-covered",
          "x-mw-evaluated": "ran",
          "x-resolved-headers": JSON.stringify({ "cache-control": "public, max-age=1234" }),
        },
      ],
    ];
    for (const [reqPath, headers] of blocked) {
      const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, { headers });
      expect(res.status, reqPath).toBe(200);
      expect(res.headers.get("cache-control"), reqPath).toBe("no-store");
      expect(res.headers.get("cache-tag"), reqPath).toBeNull();
    }
  });

  it("N18: preserves cacheable headers & build tag for valid bare/hashed/legacy _rsc and for document requests", async () => {
    const allowed: Array<[string, Record<string, string>]> = [
      ["/probe.txt?_rsc", { rsc: "1" }],
      [
        "/probe.txt?_rsc=OxBCQ2sR9P8GlKR3",
        { rsc: "1", "next-router-state-tree": "%5B%22%22%2C%7B%7D%5D" },
      ],
      ["/probe.txt?_rsc=1tccy", { rsc: "1", "next-router-state-tree": "%5B%22%22%2C%7B%7D%5D" }],
      ["/probe.txt?_rsc=DEADBEEFdeadbeef", {}],
    ];
    for (const [reqPath, headers] of allowed) {
      const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, { headers });
      expect(res.status, reqPath).toBe(200);
      expect(res.headers.get("cache-control"), reqPath).toBe("public, max-age=3600");
      expect(res.headers.get("cache-tag"), reqPath).toBe(BUILD_TAG);
    }
  });
});
