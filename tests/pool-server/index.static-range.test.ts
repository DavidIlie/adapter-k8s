// tests/pool-server/index.static-range.test.ts
// Regression tests for N4 (byte-range requests across all three static serve sites:
// /_next/static/*, public/ disk fallback, and dispatch.ts static-asset manifest path).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

const REPO_ROOT = process.cwd();

process.env.NEXT_UNHANDLED_REJECTION_FILTER = "silent";
delete process.env.VALKEY_URL;

const { startPoolServer } = await import("../../src/pool-server/index.js");

const LARGE_BODY = Buffer.from("0123456789".repeat(20_000)); // 200 KB (> 64 KiB small-file cache)
const SMALL_BODY = Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"); // 36 bytes (in small-file LRU)

function httpGet(
  port: number,
  reqPath: string,
  headers: Record<string, string> = {},
  method: "GET" | "HEAD" = "GET",
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

function writeStagedDir(): { dir: string; configDir: string } {
  const dir = mkdtempSync(path.join(REPO_ROOT, ".range-stage-"));
  const configDir = path.join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(path.join(dir, "handlers"), { recursive: true });
  mkdirSync(path.join(dir, "public"), { recursive: true });
  mkdirSync(path.join(dir, ".next", "static", "media"), { recursive: true });
  mkdirSync(path.join(dir, ".next", "server", "pages"), { recursive: true });

  writeFileSync(path.join(dir, "package.json"), "{}");
  writeFileSync(
    path.join(dir, "handlers", "hello.mjs"),
    `export function handler(req, res) { res.statusCode = 200; res.end("hello"); }\n`,
  );

  // Site 1: /_next/static/* (large streamed + small cached)
  writeFileSync(path.join(dir, ".next", "static", "media", "clip.mp4"), LARGE_BODY);
  writeFileSync(path.join(dir, ".next", "static", "media", "tiny.txt"), SMALL_BODY);

  // Site 2: public/ disk fallback (intentionally omitted from static-assets.json)
  writeFileSync(path.join(dir, "public", "video.mp4"), LARGE_BODY);
  writeFileSync(path.join(dir, "public", "small.txt"), SMALL_BODY);
  writeFileSync(path.join(dir, "public", "empty.bin"), Buffer.alloc(0));

  // Site 3: dispatch.ts static-asset manifest path (true static files + prerendered pages/seeds/RSC)
  writeFileSync(path.join(dir, "public", "manifest-video.mp4"), LARGE_BODY);
  writeFileSync(path.join(dir, "public", "manifest-small.txt"), SMALL_BODY);
  writeFileSync(path.join(dir, ".next", "server", "pages", "404.html"), "<h1>Not Found</h1>");
  writeFileSync(
    path.join(dir, ".next", "server", "pages", "about.html"),
    "<!doctype html><html><body>prerendered about page</body></html>",
  );
  writeFileSync(path.join(dir, ".next", "server", "pages", "about.rsc"), '0:["rsc-flight"]\n');
  writeFileSync(
    path.join(dir, ".next", "server", "pages", "isr.html"),
    "<!doctype html><html><body>isr build seed</body></html>",
  );
  // N2 (auto-static Pages HTML / non-prerender STATIC_FILE outputs: prerender flag is unset)
  writeFileSync(
    path.join(dir, ".next", "server", "pages", "auto-static.html"),
    "<!doctype html><html><body>auto-static pages html</body></html>",
  );
  writeFileSync(
    path.join(dir, ".next", "server", "pages", "static-rsc.rsc"),
    '0:["non-prerender-rsc"]\n',
  );
  mkdirSync(path.join(dir, ".next", "server", "app"), { recursive: true });
  writeFileSync(
    path.join(dir, ".next", "server", "app", "robots.txt.body"),
    "User-Agent: *\nAllow: /\n",
  );

  writeFileSync(
    path.join(configDir, "pool-manifest-main.json"),
    JSON.stringify({
      buildId: "rangebuild1",
      poolName: "main",
      outputs: {
        "/hello": {
          id: "/hello",
          filePath: "handlers/hello.mjs",
          pathname: "/hello",
          type: "PAGES",
        },
        "/isr": {
          id: "/isr",
          filePath: "handlers/hello.mjs",
          pathname: "/isr",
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
            source: "/:path*",
            sourceRegex: "^(?:/(.*))?$",
            headers: { "x-frame-options": "DENY" },
            continue: true,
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
      pathnames: [
        "/hello",
        "/about",
        "/about.rsc",
        "/auto-static",
        "/static-rsc.rsc",
        "/robots.txt",
        "/isr",
        "/video.mp4",
        "/small.txt",
        "/empty.bin",
        "/manifest-video.mp4",
        "/manifest-small.txt",
        "/404",
      ],
      i18n: null,
      buildId: "rangebuild1",
      builtAt: new Date().toISOString(),
      basePath: "",
      middleware: null,
      poolAssignments: {
        "/hello": "main",
        "/about": "main",
        "/about.rsc": "main",
        "/auto-static": "main",
        "/static-rsc.rsc": "main",
        "/robots.txt": "main",
        "/isr": "main",
      },
      pprRoutes: {},
      nextVersion: "16.5.0",
    }),
  );
  writeFileSync(
    path.join(configDir, "static-assets.json"),
    JSON.stringify([
      {
        pathname: "/manifest-video.mp4",
        filePath: "public/manifest-video.mp4",
        cacheControl: "public, max-age=0, must-revalidate",
      },
      {
        pathname: "/manifest-small.txt",
        filePath: "public/manifest-small.txt",
        cacheControl: "public, max-age=0, must-revalidate",
      },
      {
        pathname: "/about",
        filePath: ".next/server/pages/about.html",
        cacheControl: "public, max-age=0, must-revalidate",
        prerender: true,
        revalidate: false,
      },
      {
        pathname: "/about.rsc",
        filePath: ".next/server/pages/about.rsc",
        cacheControl: "public, max-age=0, must-revalidate",
        prerender: true,
        revalidate: false,
      },
      {
        pathname: "/isr",
        filePath: ".next/server/pages/isr.html",
        cacheControl: "public, max-age=0, must-revalidate",
        prerender: true,
        revalidate: 60,
      },
      {
        pathname: "/404",
        filePath: ".next/server/pages/404.html",
        cacheControl: "public, max-age=0, must-revalidate",
        status: 404,
        prerender: true,
      },
      {
        pathname: "/auto-static",
        filePath: ".next/server/pages/auto-static.html",
        cacheControl: "public, max-age=0, must-revalidate",
      },
      {
        pathname: "/static-rsc.rsc",
        filePath: ".next/server/pages/static-rsc.rsc",
        cacheControl: "public, max-age=0, must-revalidate",
      },
      {
        pathname: "/robots.txt",
        filePath: ".next/server/app/robots.txt.body",
        cacheControl: "public, max-age=0, must-revalidate",
      },
    ]),
  );

  return { dir, configDir };
}

describe("N4: byte-range serving across all three static serve sites", () => {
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
    process.env.NEXT_BUILD_ID = "rangebuild1";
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

  const LARGE_SITES = [
    { name: "public disk fallback", path: "/video.mp4" },
    { name: "/_next/static/*", path: "/_next/static/media/clip.mp4" },
    { name: "dispatch static-asset manifest", path: "/manifest-video.mp4" },
  ];

  for (const site of LARGE_SITES) {
    it(`${site.name} (${site.path}): advertises Accept-Ranges and answers 206 for Safari's bytes=0-1 probe`, async () => {
      const full = await httpGet(port, site.path);
      expect(full.status).toBe(200);
      expect(full.headers["accept-ranges"]).toBe("bytes");
      expect(full.body.length).toBe(LARGE_BODY.length);
      expect(full.headers.etag).toBeTruthy();

      const probe = await httpGet(port, site.path, { range: "bytes=0-1" });
      expect(probe.status).toBe(206);
      expect(probe.headers["accept-ranges"]).toBe("bytes");
      expect(probe.headers["content-range"]).toBe(`bytes 0-1/${LARGE_BODY.length}`);
      expect(probe.headers["content-length"]).toBe("2");
      expect(probe.body.toString()).toBe("01");

      // Suffix range (last 5 bytes) + open-ended range + clamped end
      const suffix = await httpGet(port, site.path, { range: "bytes=-5" });
      expect(suffix.status).toBe(206);
      expect(suffix.headers["content-range"]).toBe(
        `bytes ${LARGE_BODY.length - 5}-${LARGE_BODY.length - 1}/${LARGE_BODY.length}`,
      );
      expect(suffix.body.toString()).toBe("56789");

      const openEnded = await httpGet(port, site.path, {
        range: `bytes=${LARGE_BODY.length - 3}-`,
      });
      expect(openEnded.status).toBe(206);
      expect(openEnded.headers["content-length"]).toBe("3");
      expect(openEnded.body.toString()).toBe("789");

      // HEAD with Range returns 206 with Content-Range + Content-Length and empty body
      const headRanged = await httpGet(port, site.path, { range: "bytes=2-5" }, "HEAD");
      expect(headRanged.status).toBe(206);
      expect(headRanged.headers["content-range"]).toBe(`bytes 2-5/${LARGE_BODY.length}`);
      expect(headRanged.headers["content-length"]).toBe("4");
      expect(headRanged.body.length).toBe(0);
    });

    it(`${site.name} (${site.path}): honours If-Range (strong ETag match vs mismatch), 416, multi-range 200, and 304 precedence`, async () => {
      const full = await httpGet(port, site.path);
      const etag = String(full.headers.etag);

      // Matching strong If-Range → 206
      const freshRange = await httpGet(port, site.path, {
        range: "bytes=0-3",
        "if-range": etag,
      });
      expect(freshRange.status).toBe(206);
      expect(freshRange.body.toString()).toBe("0123");

      // Mismatched If-Range → full 200 (even if the range would have been unsatisfiable)
      const staleRange = await httpGet(port, site.path, {
        range: `bytes=${LARGE_BODY.length + 10}-`,
        "if-range": '"stale-etag"',
      });
      expect(staleRange.status).toBe(200);
      expect(staleRange.headers["content-range"]).toBeUndefined();
      expect(staleRange.body.length).toBe(LARGE_BODY.length);

      // Weak If-Range → strong comparison fails → full 200
      const weakIfRange = await httpGet(port, site.path, {
        range: "bytes=0-3",
        "if-range": `W/${etag}`,
      });
      expect(weakIfRange.status).toBe(200);
      expect(weakIfRange.body.length).toBe(LARGE_BODY.length);

      // Unsatisfiable range → 416 + Content-Range: bytes */size + non-cacheable Cache-Control
      // + Content-Type + preserved headers() security headers on public/manifest paths.
      const unsatisfiable = await httpGet(port, site.path, {
        range: `bytes=${LARGE_BODY.length}-`,
      });
      expect(unsatisfiable.status).toBe(416);
      expect(unsatisfiable.headers["content-range"]).toBe(`bytes */${LARGE_BODY.length}`);
      expect(unsatisfiable.headers["accept-ranges"]).toBe("bytes");
      expect(unsatisfiable.headers["cache-control"]).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(unsatisfiable.headers["content-type"]).toBe("text/plain; charset=utf-8");
      expect(unsatisfiable.headers["cache-tag"]).toBeUndefined();
      if (!site.path.startsWith("/_next/static/")) {
        expect(unsatisfiable.headers["x-frame-options"]).toBe("DENY");
      }
      expect(unsatisfiable.body.length).toBe(0);

      // Adjacent/overlapping ranges coalesce into one 206 (send parity); disjoint multi-range → 200
      const adjacent = await httpGet(port, site.path, { range: "bytes=0-1,2-3" });
      expect(adjacent.status).toBe(206);
      expect(adjacent.headers["content-range"]).toBe(`bytes 0-3/${LARGE_BODY.length}`);
      expect(adjacent.body.toString()).toBe("0123");

      const multi = await httpGet(port, site.path, { range: "bytes=0-1, 4-5" });
      expect(multi.status).toBe(200);
      expect(multi.headers["content-range"]).toBeUndefined();
      expect(multi.body.length).toBe(LARGE_BODY.length);

      // If-None-Match takes precedence over Range (RFC 9110 §13.2.2) → 304
      const notMod = await httpGet(port, site.path, {
        "if-none-match": etag,
        range: "bytes=0-1",
      });
      expect(notMod.status).toBe(304);
      expect(notMod.body.length).toBe(0);
    });
  }

  it("slices small cached files in memory across all three static serve sites", async () => {
    for (const p of ["/small.txt", "/_next/static/media/tiny.txt", "/manifest-small.txt"]) {
      // First request warms the small-file LRU cache; second slices straight from the Buffer.
      const warm = await httpGet(port, p);
      expect(warm.status).toBe(200);
      expect(warm.body.toString()).toBe(SMALL_BODY.toString());

      const slice = await httpGet(port, p, { range: "bytes=3-8" });
      expect(slice.status).toBe(206);
      expect(slice.headers["content-range"]).toBe(`bytes 3-8/${SMALL_BODY.length}`);
      expect(slice.headers["content-length"]).toBe("6");
      expect(slice.body.toString()).toBe("DEFGHI");
    }
  });

  it("returns 416 with bytes */0 for ranged requests to an empty file and 200 without Range", async () => {
    const plain = await httpGet(port, "/empty.bin");
    expect(plain.status).toBe(200);
    expect(plain.headers["accept-ranges"]).toBe("bytes");
    expect(plain.headers["content-length"]).toBe("0");
    expect(plain.body.length).toBe(0);

    const ranged = await httpGet(port, "/empty.bin", { range: "bytes=0-0" });
    expect(ranged.status).toBe(416);
    expect(ranged.headers["content-range"]).toBe("bytes */0");
  });

  it("does not serve 206/416 or advertise Accept-Ranges on a non-200 prerendered error page", async () => {
    const res = await httpGet(port, "/404", { range: "bytes=0-3" });
    expect(res.status).toBe(404);
    expect(res.headers["accept-ranges"]).toBeUndefined();
    expect(res.headers["content-range"]).toBeUndefined();
    expect(res.body.toString()).toBe("<h1>Not Found</h1>");
  });

  it("ignores Range and omits Accept-Ranges on prerendered pages, ISR seeds, and RSC prerender variants", async () => {
    const prerenderCases: Array<{
      label: string;
      path: string;
      extraHeaders?: Record<string, string>;
      expectedBody: string;
    }> = [
      {
        label: "handlerless prerender (/about)",
        path: "/about",
        expectedBody: "<!doctype html><html><body>prerendered about page</body></html>",
      },
      {
        label: "ISR build seed (/isr)",
        path: "/isr",
        expectedBody: "<!doctype html><html><body>isr build seed</body></html>",
      },
      {
        label: "RSC prerender variant (/about + rsc: 1)",
        path: "/about",
        extraHeaders: { rsc: "1" },
        expectedBody: '0:["rsc-flight"]\n',
      },
      {
        label: "auto-static Pages HTML (non-prerender STATIC_FILE, /auto-static)",
        path: "/auto-static",
        expectedBody: "<!doctype html><html><body>auto-static pages html</body></html>",
      },
      {
        label: "non-prerender STATIC_FILE RSC payload (/static-rsc.rsc)",
        path: "/static-rsc.rsc",
        expectedBody: '0:["non-prerender-rsc"]\n',
      },
      {
        label: "non-prerender metadata build output (/robots.txt)",
        path: "/robots.txt",
        expectedBody: "User-Agent: *\nAllow: /\n",
      },
    ];

    for (const tc of prerenderCases) {
      for (const range of [undefined, "bytes=0-9", "bytes=9999-"]) {
        const res = await httpGet(port, tc.path, {
          ...tc.extraHeaders,
          ...(range ? { range } : {}),
        });
        expect(res.status, `${tc.label} range=${range ?? "none"}`).toBe(200);
        expect(res.headers["accept-ranges"]).toBeUndefined();
        expect(res.headers["content-range"]).toBeUndefined();
        expect(res.body.toString()).toBe(tc.expectedBody);
      }
    }
  });
});
