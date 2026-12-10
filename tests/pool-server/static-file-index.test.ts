// tests/pool-server/static-file-index.test.ts
// P4: startup static/public file index, bounded small-file LRU cache, async stat/stream serving,
// and path-traversal / symlink-containment protection.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { staticAssetEtag } from "../../src/pool-server/http-cache.js";
import {
  buildListedFileIndex,
  buildStartupFileIndex,
  createSmallFileCache,
  ifRangeMatches,
  isByteRangeEligibleStaticAsset,
  lookupStaticFile,
  parseByteRange,
  resolveLexicallyWithinRoot,
  resolveWithinRootAsync,
  sendStaticFileResponse,
  serveIndexedFile,
} from "../../src/pool-server/static-file-index.js";

describe("buildStartupFileIndex", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "static-file-index-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("returns an empty index when the root directory does not exist", () => {
    const index = buildStartupFileIndex(path.join(rootDir, "missing"));
    expect(index.realRoot).toBeNull();
    expect(index.pathnames).toEqual([]);
    expect(index.get("/anything.txt")).toBeUndefined();
  });

  it("indexes files with exact size, mtimeMs, paths, and ignores directories", () => {
    const staticRoot = path.join(rootDir, "static");
    mkdirSync(path.join(staticRoot, "chunks", "pages"), { recursive: true });
    mkdirSync(path.join(staticRoot, "empty-dir"), { recursive: true });
    writeFileSync(path.join(staticRoot, "chunks", "main.js"), "console.log(1);");
    writeFileSync(path.join(staticRoot, "chunks", "pages", "[slug]-abc.js"), "export {};");

    const index = buildStartupFileIndex(staticRoot);
    expect(index.pathnames).toEqual(["/chunks/main.js", "/chunks/pages/[slug]-abc.js"]);
    const main = index.get("/chunks/main.js");
    expect(main).toBeDefined();
    expect(main!.size).toBe("console.log(1);".length);
    expect(main!.mtimeMs).toBeGreaterThan(0);
    expect(index.get("/chunks")).toBeUndefined();
    expect(index.get("/empty-dir")).toBeUndefined();
  });

  it("enforces symlink containment and skips cyclic directory links while keeping sibling links", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pub = path.join(rootDir, "public");
      mkdirSync(path.join(pub, "sub"), { recursive: true });
      writeFileSync(path.join(rootDir, "secret.env"), "TOP_SECRET=1");
      writeFileSync(path.join(pub, "sub", "ok.txt"), "hello");
      symlinkSync(path.join(rootDir, "secret.env"), path.join(pub, "escape.env"));
      symlinkSync(path.join(pub, "missing.txt"), path.join(pub, "dangling.txt"));
      symlinkSync(".", path.join(pub, "loop"), "dir");
      symlinkSync("sub", path.join(pub, "alias-a"), "dir");
      symlinkSync("sub", path.join(pub, "alias-b"), "dir");

      const index = buildStartupFileIndex(pub, { label: "public/" });
      expect(index.pathnames).toEqual(["/alias-a/ok.txt", "/alias-b/ok.txt", "/sub/ok.txt"]);
      expect(index.get("/escape.env")).toBeUndefined();
      expect(index.get("/dangling.txt")).toBeUndefined();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("lookupStaticFile matches exact and percent-decoded keys strictly case-sensitively", () => {
    const staticRoot = path.join(rootDir, "static");
    mkdirSync(path.join(staticRoot, "chunks", "pages"), { recursive: true });
    writeFileSync(path.join(staticRoot, "chunks", "pages", "[slug].js"), "slug");
    writeFileSync(path.join(staticRoot, "chunks", "main.js"), "main");

    const index = buildStartupFileIndex(staticRoot);
    expect(lookupStaticFile(index, "chunks/main.js")?.pathname).toBe("/chunks/main.js");
    expect(lookupStaticFile(index, "chunks/pages/%5Bslug%5D.js")?.pathname).toBe(
      "/chunks/pages/[slug].js",
    );
    // Strict case sensitivity even on case-insensitive volumes (macOS APFS).
    expect(lookupStaticFile(index, "CHUNKS/MAIN.JS")).toBeUndefined();
    expect(lookupStaticFile(index, "chunks/Main.js")).toBeUndefined();
    // Path traversal never matches any index key.
    expect(lookupStaticFile(index, "..%2f..%2fpackage.json")).toBeUndefined();
  });
});

describe("createSmallFileCache", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "small-file-cache-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("caches small files in memory (zero disk reads on warm hit) and handles zero-byte files", async () => {
    writeFileSync(path.join(rootDir, "a.txt"), "hello-a");
    writeFileSync(path.join(rootDir, "empty.txt"), "");
    const index = buildStartupFileIndex(rootDir);
    const cache = createSmallFileCache({ maxFileBytes: 64, maxTotalBytes: 256 });

    const entryA = index.get("/a.txt")!;
    const first = await cache.getOrLoad(entryA);
    expect(first).not.toBeNull();
    expect(first!.buffer.toString()).toBe("hello-a");
    expect(first!.etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(entryA.etag).toBe(first!.etag);

    // Delete from disk to prove subsequent warm reads do not hit the filesystem.
    unlinkSync(entryA.filePath);
    const second = await cache.getOrLoad(entryA);
    expect(second).toBe(first);

    const empty = await cache.getOrLoad(index.get("/empty.txt")!);
    expect(empty).not.toBeNull();
    expect(empty!.size).toBe(0);
    expect(empty!.etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
  });

  it("enforces maxTotalBytes with LRU eviction on access", async () => {
    writeFileSync(path.join(rootDir, "a.bin"), Buffer.alloc(10, 0x61));
    writeFileSync(path.join(rootDir, "b.bin"), Buffer.alloc(10, 0x62));
    writeFileSync(path.join(rootDir, "c.bin"), Buffer.alloc(10, 0x63));
    const index = buildStartupFileIndex(rootDir);
    const cache = createSmallFileCache({ maxFileBytes: 16, maxTotalBytes: 20 });

    const a = index.get("/a.bin")!;
    const b = index.get("/b.bin")!;
    const c = index.get("/c.bin")!;

    await cache.getOrLoad(a);
    await cache.getOrLoad(b);
    expect(cache.stats().bytes).toBe(20);
    expect(cache.stats().entries).toBe(2);

    // Touch `a` so `b` becomes least recently used.
    await cache.getOrLoad(a);
    await cache.getOrLoad(c);
    expect(cache.stats().bytes).toBe(20);
    expect(cache.stats().entries).toBe(2);

    // Delete `a` and `b` from disk: `a` must still hit RAM, `b` was evicted so returns null.
    unlinkSync(a.filePath);
    unlinkSync(b.filePath);
    expect((await cache.getOrLoad(a))?.buffer.length).toBe(10);
    expect(await cache.getOrLoad(b)).toBeNull();
  });

  it("deduplicates concurrent cold reads of the same file", async () => {
    writeFileSync(path.join(rootDir, "shared.txt"), "shared-body");
    const index = buildStartupFileIndex(rootDir);
    let readCount = 0;
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const cache = createSmallFileCache({
      readFile: async (filePath) => {
        readCount++;
        await gate;
        return fsPromises.readFile(filePath);
      },
    });

    const entry = index.get("/shared.txt")!;
    const pending = Array.from({ length: 8 }, () => cache.getOrLoad(entry));
    expect(cache.stats().pending).toBe(1);
    releaseRead();
    const results = await Promise.all(pending);
    expect(readCount).toBe(1);
    for (const r of results) {
      expect(r).toBe(results[0]);
    }
    expect(cache.stats().pending).toBe(0);
  });
});

describe("serveIndexedFile over HTTP", () => {
  let rootDir: string;
  let server: Server;
  let port: number;
  let smallFileCache: ReturnType<typeof createSmallFileCache>;
  let fileIndex: ReturnType<typeof buildStartupFileIndex>;

  beforeEach(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "serve-indexed-file-"));
    writeFileSync(path.join(rootDir, "small.txt"), "small-payload");
    writeFileSync(path.join(rootDir, "large.bin"), Buffer.alloc(4096, 0x5a));
    fileIndex = buildStartupFileIndex(rootDir);
    smallFileCache = createSmallFileCache({ maxFileBytes: 128, maxTotalBytes: 1024 });

    server = createServer(async (req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const entry = fileIndex.get(pathname);
      if (!entry) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const served = await serveIndexedFile(req, res, entry, {
        smallFileCache,
        baseHeaders: {
          "content-type": pathname.endsWith(".txt")
            ? "text/plain; charset=utf-8"
            : "application/octet-stream",
          "cache-control": "public, max-age=0, must-revalidate",
        },
      });
      if (!served) {
        res.writeHead(404);
        res.end("Gone");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("serves small files from the bounded cache with ETag, 304, and HEAD Content-Length", async () => {
    const first = await fetch(`http://127.0.0.1:${port}/small.txt`);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-length")).toBe(String("small-payload".length));
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(await first.text()).toBe("small-payload");
    expect(smallFileCache.stats().entries).toBe(1);

    // Conditional request returns 304 with empty body.
    const notModified = await fetch(`http://127.0.0.1:${port}/small.txt`, {
      headers: { "if-none-match": `W/${etag}` },
    });
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");

    // HEAD reports Content-Length and empty body.
    const head = await fetch(`http://127.0.0.1:${port}/small.txt`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String("small-payload".length));
    expect(await head.text()).toBe("");
  });

  it("streams files larger than maxFileBytes asynchronously without caching them in RAM", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/large.bin`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("4096");
    const etag = res.headers.get("etag");
    expect(etag).toBeTruthy();
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf.length).toBe(4096);
    expect(buf.every((b) => b === 0x5a)).toBe(true);
    // Large files must not occupy the small-file memory cache.
    expect(smallFileCache.stats().entries).toBe(0);
    // ETag is memoized on the index entry for subsequent 304 / HEAD requests.
    expect(fileIndex.get("/large.bin")!.etag).toBe(etag);

    const notModified = await fetch(`http://127.0.0.1:${port}/large.bin`, {
      headers: { "if-none-match": etag! },
    });
    expect(notModified.status).toBe(304);

    const head = await fetch(`http://127.0.0.1:${port}/large.bin`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("accept-ranges")).toBe("bytes");
    expect(head.headers.get("content-length")).toBe("4096");
    expect(await head.text()).toBe("");
  });

  it("returns false (404) instead of throwing EISDIR if a small or large indexed file becomes a directory on disk", async () => {
    writeFileSync(path.join(rootDir, "small-swap.txt"), "hello");
    writeFileSync(path.join(rootDir, "large-swap.bin"), Buffer.alloc(4096, 0x42));
    const index = buildStartupFileIndex(rootDir);
    const cache = createSmallFileCache({ maxFileBytes: 1024, maxTotalBytes: 8192 });

    unlinkSync(path.join(rootDir, "small-swap.txt"));
    mkdirSync(path.join(rootDir, "small-swap.txt"));
    unlinkSync(path.join(rootDir, "large-swap.bin"));
    mkdirSync(path.join(rootDir, "large-swap.bin"));

    server = createServer(async (req, res) => {
      const entry = index.get(req.url!);
      if (
        entry &&
        (await serveIndexedFile(req, res, entry, {
          smallFileCache: cache,
          baseHeaders: { "content-type": "application/octet-stream" },
        }))
      ) {
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;

    const smallRes = await fetch(`http://127.0.0.1:${port}/small-swap.txt`);
    expect(smallRes.status).toBe(404);
    const largeRes = await fetch(`http://127.0.0.1:${port}/large-swap.bin`);
    expect(largeRes.status).toBe(404);
  });
});

describe("N4: parseByteRange, ifRangeMatches, and empirical parity with Next 16.5 send", () => {
  it("matches next/dist/compiled/send range-parser({ combine: true }) semantics", () => {
    expect(parseByteRange(undefined, 100)).toEqual({ kind: "none" });
    expect(parseByteRange("bytes=0-1", 100)).toEqual({ kind: "satisfiable", start: 0, end: 1 });
    expect(parseByteRange("bytes=90-", 100)).toEqual({ kind: "satisfiable", start: 90, end: 99 });
    expect(parseByteRange("bytes=-10", 100)).toEqual({ kind: "satisfiable", start: 90, end: 99 });
    expect(parseByteRange("bytes=50-999999", 100)).toEqual({
      kind: "satisfiable",
      start: 50,
      end: 99,
    });
    // Adjacent and overlapping ranges coalesce into one 206 (range-parser combine: true).
    expect(parseByteRange("bytes=0-1,2-3", 100)).toEqual({
      kind: "satisfiable",
      start: 0,
      end: 3,
    });
    expect(parseByteRange("bytes=0-5,3-8", 100)).toEqual({
      kind: "satisfiable",
      start: 0,
      end: 8,
    });

    // Unsatisfiable or malformed bytes= specs with zero valid ranges → 416 (matching send).
    expect(parseByteRange("bytes=100-101", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=100-", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=-0", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=0-0", 0)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=-1", 0)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=10-5", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=-", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=abc", 100)).toEqual({ kind: "unsatisfiable" });

    // Disjoint multi-range or non-bytes units fall back to plain 200.
    expect(parseByteRange("bytes=0-1, 4-5", 100)).toEqual({ kind: "ignore" });
    expect(parseByteRange("items=0-1", 100)).toEqual({ kind: "ignore" });
    expect(parseByteRange("BYTES=0-1", 100)).toEqual({ kind: "ignore" });
  });

  it("matches send for empty If-Range and enforces strong-ETag matching when non-empty", () => {
    expect(ifRangeMatches(undefined, '"abc"')).toBe(true);
    expect(ifRangeMatches("", '"abc"')).toBe(true);
    expect(ifRangeMatches("   ", '"abc"')).toBe(true);
    expect(ifRangeMatches('"abc"', '"abc"')).toBe(true);
    expect(ifRangeMatches('"other"', '"abc"')).toBe(false);
    // Weak entity-tags never match If-Range (strong comparison only).
    expect(ifRangeMatches('W/"abc"', '"abc"')).toBe(false);
    expect(ifRangeMatches('"abc"', 'W/"abc"')).toBe(false);
    expect(ifRangeMatches('"abc"', null)).toBe(false);
    // HTTP-date cannot be verified without Last-Modified → fall back to full 200.
    expect(ifRangeMatches("Wed, 21 Oct 2015 07:28:00 GMT", '"abc"')).toBe(false);
  });

  it("matches Next 16.5 bundled next/dist/compiled/send across the full Range/If-Range matrix", async () => {
    const req0 = createRequire(path.join(process.cwd(), "package.json"));
    const send = req0("next/dist/compiled/send") as (
      req: unknown,
      p: string,
      o: unknown,
    ) => { on(event: string, fn: (...args: unknown[]) => void): any; pipe(res: unknown): any };

    const dir = mkdtempSync(path.join(os.tmpdir(), "range-parity-"));
    const body = Buffer.from("0123456789abcdefghij"); // 20 bytes
    const filePath = path.join(dir, "f.txt");
    writeFileSync(filePath, body);
    const etag = staticAssetEtag(body);

    const adapterServer = createServer((req, res) => {
      void sendStaticFileResponse(req, res, {
        filePath,
        size: body.length,
        etag,
        headers: { "content-type": "text/plain", etag },
        cachedBuffer: body,
      });
    });
    const nextServer = createServer((req, res) => {
      send(req, "/f.txt", { root: dir })
        .on("error", (err: { statusCode?: number }) => {
          res.statusCode = err.statusCode ?? 500;
          res.end();
        })
        .pipe(res);
    });

    await new Promise<void>((r) => adapterServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => nextServer.listen(0, "127.0.0.1", r));

    const fetchRaw = (srv: Server, headers: Record<string, string>) =>
      new Promise<{ status: number; contentRange: string | undefined; body: string }>(
        (resolve, reject) => {
          const { port } = srv.address() as AddressInfo;
          const r = httpRequest(
            { host: "127.0.0.1", port, path: "/f.txt", method: "GET", headers },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () =>
                resolve({
                  status: res.statusCode!,
                  contentRange:
                    typeof res.headers["content-range"] === "string"
                      ? res.headers["content-range"]
                      : undefined,
                  body: Buffer.concat(chunks).toString(),
                }),
              );
            },
          );
          r.on("error", reject);
          r.end();
        },
      );

    try {
      const cases: Array<[string, Record<string, string>]> = [
        ["single", { range: "bytes=0-4" }],
        ["suffix", { range: "bytes=-5" }],
        ["open", { range: "bytes=15-" }],
        ["clamped end", { range: "bytes=15-100" }],
        ["start past end", { range: "bytes=25-30" }],
        ["inverted", { range: "bytes=5-2" }],
        ["garbage spec", { range: "bytes=abc" }],
        ["bare dash", { range: "bytes=-" }],
        ["suffix zero", { range: "bytes=-0" }],
        ["adjacent multi", { range: "bytes=0-1,2-3" }],
        ["overlap multi", { range: "bytes=0-5,3-8" }],
        ["disjoint multi", { range: "bytes=0-1,5-6" }],
        ["other unit", { range: "items=0-1" }],
        ["empty if-range", { range: "bytes=0-4", "if-range": "" }],
      ];

      for (const [_name, headers] of cases) {
        const a = await fetchRaw(adapterServer, headers);
        const n = await fetchRaw(nextServer, headers);
        expect(a.status).toBe(n.status);
        expect(a.contentRange).toBe(n.contentRange);
        if (n.status !== 416) {
          expect(a.body).toBe(n.body);
        }
      }
    } finally {
      adapterServer.close();
      nextServer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("containment helpers and hot-path sync-fs guardrail", () => {
  it("resolveLexicallyWithinRoot and resolveWithinRootAsync reject traversal and escaping symlinks", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "containment-"));
    try {
      const inner = path.join(dir, "inner");
      mkdirSync(inner, { recursive: true });
      writeFileSync(path.join(dir, "outside.json"), "{}");
      writeFileSync(path.join(inner, "ok.json"), "{}");
      symlinkSync(path.join(dir, "outside.json"), path.join(inner, "escape.json"));

      expect(resolveLexicallyWithinRoot(inner, "/../outside.json")).toBeNull();
      expect(resolveLexicallyWithinRoot(inner, "/ok.json")).toBe(path.join(inner, "ok.json"));

      const realInner = await fsPromises.realpath(inner);
      expect(await resolveWithinRootAsync(inner, "/escape.json", realInner)).toBeNull();
      expect(await resolveWithinRootAsync(inner, "/ok.json", realInner)).toBe(
        path.join(realInner, "ok.json"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("src/pool-server/index.ts has no synchronous fs calls inside handleRequest or servePublicFileFromDisk", () => {
    const src = readFileSync(path.resolve("src/pool-server/index.ts"), "utf-8");
    const serveStart = src.indexOf("async function servePublicFileFromDisk(");
    const serveEnd = src.indexOf("function addRequestMeta(", serveStart);
    expect(serveStart).toBeGreaterThan(0);
    expect(serveEnd).toBeGreaterThan(serveStart);
    const serveBody = src.slice(serveStart, serveEnd);
    expect(serveBody).not.toMatch(
      /\b(existsSync|statSync|readFileSync|realpathSync|readdirSync)\s*\(/,
    );

    const reqStart = src.indexOf("handleRequest = async (req, res) => {");
    const reqEnd = src.indexOf("let readinessReason =", reqStart);
    expect(reqStart).toBeGreaterThan(0);
    expect(reqEnd).toBeGreaterThan(reqStart);
    const reqBody = src.slice(reqStart, reqEnd);
    expect(reqBody).not.toMatch(
      /\b(existsSync|statSync|readFileSync|realpathSync|readdirSync)\s*\(/,
    );
  });

  it("isByteRangeEligibleStaticAsset allows a static export's files, but never its error documents (F2)", () => {
    // An export lists its copy of public/video.mp4 as out/video.mp4; the public/ origin check
    // alone sent it with no Accept-Ranges, and Safari will not play media without ranges.
    expect(
      isByteRangeEligibleStaticAsset({ pathname: "/video.mp4", filePath: "out/video.mp4" }),
    ).toBe(false);
    expect(
      isByteRangeEligibleStaticAsset({
        pathname: "/video.mp4",
        filePath: "out/video.mp4",
        staticExport: true,
      }),
    ).toBe(true);
    expect(
      isByteRangeEligibleStaticAsset({
        pathname: "/404",
        filePath: "out/404.html",
        staticExport: true,
        status: 404,
      }),
    ).toBe(false);
    expect(
      isByteRangeEligibleStaticAsset({
        pathname: "/file.txt",
        filePath: "public/file.txt",
        status: 404,
      }),
    ).toBe(false);
  });

  it("isByteRangeEligibleStaticAsset restricts byte ranges strictly to public/ and /_next/static/* origins", () => {
    // True static files: public/ and /_next/static/* (including basePath and custom distDir)
    expect(
      isByteRangeEligibleStaticAsset({ pathname: "/file.txt", filePath: "public/file.txt" }),
    ).toBe(true);
    expect(
      isByteRangeEligibleStaticAsset(
        { pathname: "/docs/file.txt", filePath: "public/file.txt" },
        "/docs",
      ),
    ).toBe(true);
    expect(
      isByteRangeEligibleStaticAsset({
        pathname: "/_next/static/chunks/app.js",
        filePath: ".next/static/chunks/app.js",
      }),
    ).toBe(true);
    expect(
      isByteRangeEligibleStaticAsset(
        {
          pathname: "/docs/_next/static/chunks/app.js",
          filePath: "custom-dist/static/chunks/app.js",
        },
        "/docs",
      ),
    ).toBe(true);

    // Non-prerender build outputs (auto-static Pages HTML, RSC payloads, metadata routes): NO ranges
    expect(
      isByteRangeEligibleStaticAsset({
        pathname: "/about",
        filePath: ".next/server/pages/about.html",
      }),
    ).toBe(false);
    expect(
      isByteRangeEligibleStaticAsset({
        pathname: "/about.rsc",
        filePath: ".next/server/app/about.rsc",
      }),
    ).toBe(false);
    expect(
      isByteRangeEligibleStaticAsset({
        pathname: "/robots.txt",
        filePath: ".next/server/app/robots.txt.body",
      }),
    ).toBe(false);

    // Prerenders are never range-eligible even if a synthetic path looks static
    expect(
      isByteRangeEligibleStaticAsset({
        pathname: "/about",
        filePath: "public/about.html",
        prerender: true,
      }),
    ).toBe(false);
  });
});

describe("buildListedFileIndex (manifest-listed /_next/static files outside <distDir>/static)", () => {
  let root: string;
  let outside: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "listed-index-"));
    outside = mkdtempSync(path.join(os.tmpdir(), "listed-outside-"));
    mkdirSync(path.join(root, "out/_next/static/chunks"), { recursive: true });
    writeFileSync(path.join(root, "out/_next/static/chunks/a.js"), "a");
    writeFileSync(path.join(outside, "secret.txt"), "secret");
    symlinkSync(
      path.join(outside, "secret.txt"),
      path.join(root, "out/_next/static/chunks/leak.js"),
    );
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("indexes listed regular files inside the root under their given pathnames", () => {
    const index = buildListedFileIndex(root, [
      { pathname: "/chunks/a.js", filePath: "out/_next/static/chunks/a.js" },
    ]);
    const entry = lookupStaticFile(index, "chunks/a.js");
    // Lexical path, like the directory walk, so the middle-cache map keyed by
    // path.resolve(cwd, filePath) still finds it.
    expect(entry?.filePath).toBe(path.join(root, "out/_next/static/chunks/a.js"));
    expect(entry?.size).toBe(1);
  });

  it("never re-admits a file the directory walk owns, even one the walk refused (F1)", () => {
    // `.next/static/chunks/leak.js -> ../../server/pages/_app.js`, listed in the manifest. The
    // walk skips it; the listed index used to contain it only to the working directory and
    // served the server bundle.
    mkdirSync(path.join(root, ".next/static/chunks"), { recursive: true });
    mkdirSync(path.join(root, ".next/server/pages"), { recursive: true });
    writeFileSync(path.join(root, ".next/server/pages/_app.js"), "server bundle");
    symlinkSync("../../server/pages/_app.js", path.join(root, ".next/static/chunks/leak.js"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const walk = buildStartupFileIndex(path.join(root, ".next/static"));
      expect(walk.get("/chunks/leak.js")).toBeUndefined();
      const listed = buildListedFileIndex(
        root,
        [{ pathname: "/chunks/leak.js", filePath: ".next/static/chunks/leak.js" }],
        { skipUnder: path.join(root, ".next/static") },
      );
      expect(listed.pathnames).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("contains an export chunk to its own _next/static root, not the working directory (F1)", () => {
    // `out/_next/static/chunks/leak2.js -> ../../../../.next/server/pages/_app.js`: inside the
    // working directory, outside the chunk tree.
    mkdirSync(path.join(root, ".next/server/pages"), { recursive: true });
    writeFileSync(path.join(root, ".next/server/pages/_app.js"), "server bundle");
    symlinkSync(
      "../../../../.next/server/pages/_app.js",
      path.join(root, "out/_next/static/chunks/leak2.js"),
    );
    // A symlink that stays inside the chunk tree is still fine.
    symlinkSync("a.js", path.join(root, "out/_next/static/chunks/alias.js"));
    writeFileSync(path.join(root, "out/stray.js"), "not a chunk");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const listed = buildListedFileIndex(root, [
        { pathname: "/chunks/leak2.js", filePath: "out/_next/static/chunks/leak2.js" },
        { pathname: "/chunks/alias.js", filePath: "out/_next/static/chunks/alias.js" },
        // Mapped to a file that is not under any _next/static directory at all.
        { pathname: "/chunks/stray.js", filePath: "out/stray.js" },
      ]);
      expect(listed.pathnames).toEqual(["/chunks/alias.js"]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("/chunks/leak2.js"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("/chunks/stray.js"));
    } finally {
      warn.mockRestore();
    }
  });

  it("resolves an encoded manifest pathname against the decoded file name", () => {
    writeFileSync(path.join(root, "out/_next/static/chunks/[slug]-abc.js"), "slug");
    const listed = buildListedFileIndex(root, [
      { pathname: "/chunks/%5Bslug%5D-abc.js", filePath: "out/_next/static/chunks/[slug]-abc.js" },
    ]);
    expect(listed.pathnames).toEqual(["/chunks/%5Bslug%5D-abc.js"]);
  });

  it("refuses escapes, escaping symlinks, directories and missing files (S30)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const index = buildListedFileIndex(root, [
        { pathname: "/chunks/leak.js", filePath: "out/_next/static/chunks/leak.js" },
        { pathname: "/chunks/up.js", filePath: "../" + path.basename(outside) + "/secret.txt" },
        { pathname: "/chunks", filePath: "out/_next/static/chunks" },
        { pathname: "/chunks/gone.js", filePath: "out/_next/static/chunks/gone.js" },
      ]);
      expect(index.pathnames).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("/chunks/leak.js"));
    } finally {
      warn.mockRestore();
    }
  });
});

describe("SmallFileCache peek and getOrLoadPath", () => {
  it("returns undefined before load, hits synchronously after getOrLoadPath, and refreshes LRU order", async () => {
    let reads = 0;
    const cache = createSmallFileCache({
      maxFileBytes: 16,
      maxTotalBytes: 20,
      readFile: async (filePath) => {
        reads++;
        return Buffer.from(
          filePath.endsWith("a")
            ? "aaaaaaaaaa"
            : filePath.endsWith("b")
              ? "bbbbbbbbbb"
              : "cccccccccc",
        );
      },
    });

    expect(cache.peek("/tmp/a")).toBeUndefined();
    const loadedA = await cache.getOrLoadPath("/tmp/a");
    expect(loadedA?.buffer.toString()).toBe("aaaaaaaaaa");
    expect(reads).toBe(1);

    const loadedB = await cache.getOrLoadPath("/tmp/b");
    expect(loadedB?.buffer.toString()).toBe("bbbbbbbbbb");
    expect(reads).toBe(2);

    // Synchronous peek touches /tmp/a so /tmp/b becomes the LRU victim when /tmp/c is inserted.
    expect(cache.peek("/tmp/a")?.etag).toBe(loadedA?.etag);
    expect(reads).toBe(2);

    await cache.getOrLoadPath("/tmp/c");
    expect(cache.peek("/tmp/a")).toBeDefined();
    expect(cache.peek("/tmp/b")).toBeUndefined();
    expect(cache.peek("/tmp/c")).toBeDefined();
  });

  it("returns null on ENOENT from getOrLoadPath", async () => {
    const cache = createSmallFileCache({
      readFile: async () => {
        const err = new Error("missing") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    });
    expect(await cache.getOrLoadPath("/tmp/nonexistent")).toBeNull();
    expect(cache.peek("/tmp/nonexistent")).toBeUndefined();
  });
});
