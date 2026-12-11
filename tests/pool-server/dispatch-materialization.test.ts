// tests/pool-server/dispatch-materialization.test.ts
import { describe, it, expect, vi, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDispatcher } from "../../src/pool-server/dispatch.js";
import type { IncomingMessage, ServerResponse } from "node:http";

function mockReq(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    url,
    method: "GET",
    headers: { host: "app.example.com", ...headers },
    pipe: vi.fn(),
  } as unknown as IncomingMessage;
}

function mockRes() {
  const res = {
    _status: 200,
    _headers: {} as Record<string, string | string[]>,
    _body: "",
    _ended: false,
    writeHead(status: number, headers?: Record<string, string | string[]>) {
      res._status = status;
      if (headers) Object.assign(res._headers, headers);
      return res;
    },
    setHeader(key: string, value: string | string[]) {
      res._headers[key.toLowerCase()] = value;
      return res;
    },
    getHeaderNames: () => Object.keys(res._headers),
    removeHeader: (key: string) => {
      delete res._headers[key.toLowerCase()];
    },
    write(chunk: Buffer | string) {
      res._body += chunk.toString();
      return true;
    },
    end(body?: Buffer | string) {
      if (body) res._body += body.toString();
      res._ended = true;
    },
    on: vi.fn(),
    once: vi.fn(),
    emit: vi.fn(),
    headersSent: false,
    writableEnded: false,
    destroyed: false,
  };
  return res as unknown as ServerResponse & typeof res;
}

const handlerLoaderFor = (pathname: string) =>
  ({
    load: vi.fn().mockResolvedValue({}),
    has: vi.fn((p: string) => p === pathname),
    get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE", filePath: "x.js" }),
  }) as any;

const dir = mkdtempSync(path.join(os.tmpdir(), "ppr-mat-"));
const shellFile = path.join(dir, "shell.html");
writeFileSync(shellFile, "<html>build shell</html>");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const pprRoutes = {
  "/ppr-page": { postponedState: "build-token", fallbackFilePath: shellFile },
};

const baseOptions = (over: Record<string, unknown> = {}) =>
  ({
    handlerLoader: handlerLoaderFor("/ppr-page"),
    poolName: "ssr",
    buildId: "b1",
    staticAssets: [],
    pprRoutes,
    incrementalCacheShared: true,
    ...over,
  }) as any;

const routeFor = (matchedPathname = "/ppr-page", over: Record<string, unknown> = {}) =>
  ({ kind: "route", pool: "ssr", matchedPathname, routeMatches: null, ...over }) as any;

const route = routeFor();

const pageEntry = (
  html: string,
  over: Record<string, unknown> = {},
  meta: Record<string, unknown> = {},
) => ({
  lastModified: Date.now(),
  ...meta,
  value: { kind: "APP_PAGE", html, headers: {}, status: 200, ...over },
});

const postponedOf = (req: IncomingMessage) =>
  (req as any)[Symbol.for("NextInternalRequestMeta")]?.postponed as string | undefined;

describe("PPR serve ladder reads the platform cache", () => {
  it("serves a materialized POSTPONED entry's html, token, headers, and status (stripping internal cache tags)", async () => {
    const calls: any[] = [];
    const dispatcher = createDispatcher(
      baseOptions({
        pprRoutes: {
          "/ppr-page": {
            postponedState: "build-token",
            fallbackFilePath: shellFile,
            initialHeaders: { "x-build-era": "old" },
            initialStatus: 200,
          },
        },
        localHandlerInvoker: (async (a: any) => calls.push(a)) as any,
        platformCache: {
          read: async () =>
            pageEntry("<html>regenerated shell</html>", {
              postponed: "fresh-token",
              headers: { "x-entry-era": "new", "x-next-cache-tags": "_N_T_/x" },
              status: 203,
            }),
          write: async () => {},
        },
      }),
    );

    const req = mockReq("/ppr-page");
    await dispatcher.dispatch(req, mockRes(), route);
    expect(calls).toHaveLength(1);
    expect(postponedOf(req)).toBe("fresh-token");
    expect(calls[0].minimalMode).toBe(true);
    const prefix = calls[0].responsePrefix;
    expect(prefix?.content?.toString()).toContain("regenerated shell");
    expect(prefix?.headers?.["x-entry-era"]).toBe("new");
    expect(prefix?.headers?.["x-build-era"]).toBeUndefined();
    expect(prefix?.headers?.["x-next-cache-tags"]).toBeUndefined();
    expect(prefix?.status).toBe(203);
  });

  it("serves a materialized COMPLETE entry outright without invoking the handler and strips x-next-cache-tags", async () => {
    const invoker = vi.fn();
    const dispatcher = createDispatcher(
      baseOptions({
        localHandlerInvoker: invoker as any,
        platformCache: {
          read: async () =>
            pageEntry("<html>complete page</html>", {
              headers: { "x-next-cache-tags": "_N_T_/layout,_N_T_/ppr-page", "x-custom": "1" },
            }),
          write: async () => {},
        },
      }),
    );

    const res = mockRes();
    await dispatcher.dispatch(mockReq("/ppr-page"), res, route);
    expect(invoker).not.toHaveBeenCalled();
    expect(res._status).toBe(200);
    expect(res._body).toContain("complete page");
    expect(res._headers["x-next-cache-tags"]).toBeUndefined();
    expect(res._headers["x-custom"]).toBe("1");
  });

  it("runs dynamic RSC non-minimal (stripping .rsc invocationPath) while keeping minimal+inject for full-page prefetch RSC", async () => {
    const calls: any[] = [];
    const dispatcher = createDispatcher(
      baseOptions({
        localHandlerInvoker: (async (a: any) => calls.push(a)) as any,
        rscConfig: { header: "rsc", suffix: ".rsc" },
        platformCache: {
          read: async () => pageEntry("<html>seed shell</html>", { postponed: "seed-token" }),
          readStored: async () => null,
        },
      }),
    );

    const dynReq = mockReq("/ppr-page", { rsc: "1" });
    await dispatcher.dispatch(
      dynReq,
      mockRes(),
      routeFor("/ppr-page.rsc", { invokePath: "/ppr-page.rsc" }),
    );
    expect(postponedOf(dynReq)).toBeUndefined();
    expect(calls[0].minimalMode).toBe(false);
    expect(calls[0].invocationPath).toBe("/ppr-page");

    const prefetchReq = mockReq("/ppr-page", { rsc: "1", "next-router-prefetch": "1" });
    await dispatcher.dispatch(prefetchReq, mockRes(), route);
    expect(postponedOf(prefetchReq)).toBe("seed-token");
    expect(calls[1].minimalMode).toBe(true);
  });

  it("serves segmentData (including stale without regen) and falls through instead of serving document HTML when a segment is missing", async () => {
    const invoker = vi.fn();
    const segHeaders = {
      rsc: "1",
      "next-router-prefetch": "1",
      "next-router-segment-prefetch": "/__PAGE__",
    };

    const hitRes = mockRes();
    await createDispatcher(
      baseOptions({
        localHandlerInvoker: invoker as any,
        platformCache: {
          read: async () =>
            pageEntry("<html>complete document</html>", {
              postponed: "tok",
              segmentData: new Map([["/__PAGE__", Buffer.from("segment-flight-bytes")]]),
            }),
          write: async () => {},
        },
      }),
    ).dispatch(mockReq("/ppr-page", segHeaders), hitRes, route);
    expect(invoker).not.toHaveBeenCalled();
    expect(hitRes._status).toBe(200);
    expect(hitRes._body).toBe("segment-flight-bytes");
    expect(hitRes._headers["x-nextjs-postponed"]).toBe("2");

    const missCalls: any[] = [];
    const missRes = mockRes();
    await createDispatcher(
      baseOptions({
        localHandlerInvoker: (async (args: any) => missCalls.push(args)) as any,
        platformCache: {
          read: async () =>
            pageEntry("<html>complete document</html>", {
              segmentData: new Map([["/other", Buffer.from("other-segment")]]),
            }),
          write: async () => {},
        },
      }),
    ).dispatch(
      mockReq("/ppr-page", { "next-router-segment-prefetch": "/__PAGE__" }),
      missRes,
      route,
    );
    expect(missRes._body).not.toContain("complete document");
    expect(missCalls).toHaveLength(1);
    expect(missCalls[0].responsePrefix).toBeUndefined();

    const revalidate = vi.fn().mockResolvedValue(undefined);
    process.env.__NEXT_PREVIEW_MODE_ID = "pmid-segment";
    try {
      const staleRes = mockRes();
      await createDispatcher(
        baseOptions({
          localHandlerInvoker: invoker as any,
          revalidate,
          platformCache: {
            read: async () => null,
            readStored: async () =>
              pageEntry(
                "<html>stale</html>",
                {
                  postponed: "stale-token",
                  segmentData: new Map([["/__PAGE__", Buffer.from("stale-segment")]]),
                },
                { isStale: true },
              ),
          },
        }),
      ).dispatch(mockReq("/ppr-page", segHeaders), staleRes, route);
      expect(staleRes._body).toBe("stale-segment");
      expect(invoker).not.toHaveBeenCalled();
      expect(revalidate).not.toHaveBeenCalled();
    } finally {
      delete process.env.__NEXT_PREVIEW_MODE_ID;
    }
  });

  it("derives concrete storage keys from rewrite invokePath, Next 16.5 cacheOwner, and basePath stripping", async () => {
    const rewriteKeys: string[] = [];
    const rewriteRes = mockRes();
    await createDispatcher(
      baseOptions({
        pprRoutes: {
          "/posts/[id]": { postponedState: "build-token", fallbackFilePath: shellFile },
        },
        handlerLoader: handlerLoaderFor("/posts/[id]"),
        localHandlerInvoker: (async () => {}) as any,
        platformCache: {
          read: async () => null,
          readStored: async (key: string) => {
            rewriteKeys.push(key);
            return key === "/posts/1" ? pageEntry("<html>post 1</html>") : null;
          },
        },
      }),
    ).dispatch(
      mockReq("/alias"),
      rewriteRes,
      routeFor("/posts/[id]", { invokePath: "/posts/1", routeMatches: { id: "1" } }),
    );
    expect(rewriteKeys).toContain("/posts/1");
    expect(rewriteRes._body).toContain("post 1");

    const owner = { kind: "APP_PAGE", sourceRoute: "/posts/[id]/page" };
    const ownerKeys: string[] = [];
    const loader = {
      ...handlerLoaderFor("/docs/posts/[id]"),
      cacheOwner: vi.fn().mockResolvedValue(owner),
    };
    const ownerRes = mockRes();
    await createDispatcher(
      baseOptions({
        basePath: "/docs",
        pprRoutes: {
          "/docs/posts/[id]": { postponedState: "build-token", fallbackFilePath: shellFile },
        },
        handlerLoader: loader,
        routeCacheKey: (pathname: string, o: typeof owner) =>
          o === owner ? `/route-cache/${o.kind}/OWNER/$${pathname}` : pathname,
        localHandlerInvoker: (async () => {}) as any,
        platformCache: {
          read: async () => null,
          readStored: async (key: string) => {
            ownerKeys.push(key);
            return key === "/route-cache/APP_PAGE/OWNER/$/posts/1"
              ? pageEntry("<html>regen post 1</html>")
              : null;
          },
        },
      }),
    ).dispatch(
      mockReq("/docs/posts/1"),
      ownerRes,
      routeFor("/docs/posts/[id]", { routeMatches: { id: "1" } }),
    );
    expect(loader.cacheOwner).toHaveBeenCalledWith("/docs/posts/[id]");
    expect(ownerKeys).toEqual(["/route-cache/APP_PAGE/OWNER/$/posts/1"]);
    expect(ownerRes._body).toContain("regen post 1");
  });

  it("reads concrete key first then template key via readSeed only (never serving a stored template entry to siblings)", async () => {
    const ops: string[] = [];
    const dispatcher = createDispatcher(
      baseOptions({
        pprRoutes: {
          "/[lang]/[slug]": { postponedState: "build-token", fallbackFilePath: shellFile },
        },
        handlerLoader: handlerLoaderFor("/[lang]/[slug]"),
        localHandlerInvoker: (async () => {}) as any,
        platformCache: {
          read: async (key: string) => {
            ops.push(`read:${key}`);
            return null;
          },
          readStored: async (key: string) => {
            ops.push(`stored:${key}`);
            return key === "/[lang]/[slug]"
              ? pageEntry("<html>poisoned sibling</html>", { postponed: "poisoned-token" })
              : null;
          },
          readSeed: async (key: string) => {
            ops.push(`seed:${key}`);
            return key === "/[lang]/[slug]"
              ? pageEntry("<html>template shell</html>", { postponed: "template-token" })
              : null;
          },
        },
      }),
    );

    const req = mockReq("/es/2");
    const res = mockRes();
    await dispatcher.dispatch(
      req,
      res,
      routeFor("/[lang]/[slug]", { invokePath: "/es/2", routeMatches: { lang: "es", slug: "2" } }),
    );
    expect(ops).toContain("seed:/[lang]/[slug]");
    expect(ops).not.toContain("stored:/[lang]/[slug]");
    expect(ops).not.toContain("read:/[lang]/[slug]");
    expect(ops.indexOf("read:/es/2")).toBeLessThan(ops.indexOf("seed:/[lang]/[slug]"));
    expect(postponedOf(req)).toBe("template-token");
    expect(res._body).not.toContain("poisoned sibling");
  });

  it("serves Pages fallback skeleton when unmaterialized and materialized stored page across plain, percent, and unicode paths", async () => {
    const invoker = vi.fn();
    const fallbackAsset = [
      {
        pathname: "/[slug]",
        filePath: shellFile,
        prerender: true,
        cacheControl: "public, max-age=0, must-revalidate",
      },
    ];

    const skeletonRes = mockRes();
    await createDispatcher(
      baseOptions({
        pprRoutes: {},
        staticAssets: fallbackAsset,
        handlerLoader: handlerLoaderFor("/[slug]"),
        localHandlerInvoker: invoker as any,
        platformCache: { read: async () => null, readStored: async () => null },
      }),
    ).dispatch(
      mockReq("/first"),
      skeletonRes,
      routeFor("/[slug]", { routeMatches: { slug: "first" } }),
    );
    expect(invoker).not.toHaveBeenCalled();
    expect(skeletonRes._body).toContain("build shell");

    for (const [wirePath, slug] of [
      ["/first", "first"],
      ["/%2541", "%41"],
      ["/%F0%9F%8E%89", "🎉"],
    ] as const) {
      const res = mockRes();
      await createDispatcher(
        baseOptions({
          pprRoutes: {},
          staticAssets: fallbackAsset,
          handlerLoader: handlerLoaderFor("/[slug]"),
          localHandlerInvoker: invoker as any,
          platformCache: {
            read: async () => null,
            readStored: async (key: string) =>
              key === `/${slug}`
                ? pageEntry("<html>materialized first</html>", {
                    kind: "PAGES",
                    pageData: {},
                    headers: { "x-next-cache-tags": "strip-me" },
                  })
                : null,
          },
        }),
      ).dispatch(mockReq(wirePath), res, routeFor("/[slug]", { routeMatches: { slug } }));
      expect(invoker).not.toHaveBeenCalled();
      expect(res._body).toContain("materialized first");
      expect(res._headers["x-next-cache-tags"]).toBeUndefined();
      expect(res._headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
    }
  });

  it("serves a stored revalidated entry over the non-PPR build seed across plain, percent, and unicode paths", async () => {
    const invoker = vi.fn();
    for (const [wirePath, manifestPath] of [
      ["/isr-page", "/isr-page"],
      ["/%2541", "/%41"],
      ["/%F0%9F%8E%89", "/🎉"],
    ] as const) {
      const res = mockRes();
      await createDispatcher(
        baseOptions({
          pprRoutes: {},
          staticAssets: [
            {
              pathname: manifestPath,
              filePath: shellFile,
              prerender: true,
              cacheControl: "public, max-age=0, must-revalidate",
              revalidate: 60,
            },
          ],
          localHandlerInvoker: invoker as any,
          handlerLoader: handlerLoaderFor(manifestPath),
          platformCache: {
            read: async () => null,
            readStored: async (key: string) =>
              key === manifestPath
                ? pageEntry("<html>revalidated content</html>", {
                    kind: "PAGES",
                    pageData: {},
                    headers: { "x-next-cache-tags": "_N_T_/isr-page" },
                  })
                : null,
            write: async () => {},
          },
        }),
      ).dispatch(mockReq(wirePath), res, routeFor(manifestPath));
      expect(invoker).not.toHaveBeenCalled();
      expect(res._status).toBe(200);
      expect(res._body).toContain("revalidated content");
      expect(res._headers["x-next-cache-tags"]).toBeUndefined();
      expect(res._headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
    }
  });

  it("serves a stored regenerated entry when the build seed is tag-stale, and hands soft-stale stored documents to non-minimal ResponseCache", async () => {
    const calls: any[] = [];
    const readContexts: unknown[] = [];
    const req = mockReq("/ppr-page");
    await createDispatcher(
      baseOptions({
        localHandlerInvoker: (async (a: any) => calls.push(a)) as any,
        checkShellStale: async () => true,
        pprRoutes: {
          "/ppr-page": { postponedState: "build-token", fallbackFilePath: shellFile, tags: ["t1"] },
        },
        platformCache: {
          read: async () => null,
          readStored: async (_key: string, ctx: unknown) => {
            readContexts.push(ctx);
            return pageEntry("<html>regenerated shell</html>", { postponed: "regen-token" });
          },
          write: async () => {},
        },
      }),
    ).dispatch(req, mockRes(), route);
    expect(postponedOf(req)).toBe("regen-token");
    expect(calls[0].minimalMode).toBe(true);
    expect(calls[0].responsePrefix?.content?.toString()).toContain("regenerated shell");
    expect(readContexts).toContainEqual({ kind: "APP_PAGE", softTags: ["t1"] });

    process.env.__NEXT_PREVIEW_MODE_ID = "pmid-xyz";
    try {
      const revalidations: any[] = [];
      const invoker = vi.fn();
      const res = mockRes();
      await createDispatcher(
        baseOptions({
          localHandlerInvoker: invoker as any,
          revalidate: (cfg: any) => {
            revalidations.push(cfg);
            return Promise.resolve();
          },
          platformCache: {
            read: async () => null,
            readStored: async () =>
              pageEntry(
                "<html>stale but served</html>",
                {},
                { lastModified: Date.now() - 120_000, isStale: true },
              ),
          },
        }),
      ).dispatch(mockReq("/ppr-page"), res, route);
      expect(invoker).toHaveBeenCalledOnce();
      expect(invoker.mock.calls[0]?.[0]?.minimalMode).toBe(false);
      expect(invoker.mock.calls[0]?.[0]?.capturePostponedState).toBe(false);
      expect(res._body).not.toContain("stale but served");
      expect(revalidations).toHaveLength(0);
    } finally {
      delete process.env.__NEXT_PREVIEW_MODE_ID;
    }
  });

  it("regenerates a stale shared document via minimal capture-and-resume and never self-regenerates dynamic RSC", async () => {
    process.env.__NEXT_PREVIEW_MODE_ID = "pmid-xyz";
    try {
      const calls: any[] = [];
      const revalidations: any[] = [];
      const dispatcher = createDispatcher(
        baseOptions({
          localHandlerInvoker: (async (a: any) => calls.push(a)) as any,
          checkShellStale: async () => true,
          pprRoutes: {
            "/ppr-page": {
              postponedState: "build-token",
              fallbackFilePath: shellFile,
              tags: ["t1"],
            },
          },
          revalidate: (cfg: any) => {
            revalidations.push(cfg);
            return Promise.resolve();
          },
          platformCache: { read: async () => null, write: async () => {} },
        }),
      );

      await dispatcher.dispatch(mockReq("/ppr-page"), mockRes(), route);
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
      expect(calls[0].capturePostponedState).toBe(true);
      expect(revalidations).toHaveLength(0);

      await dispatcher.dispatch(mockReq("/ppr-page", { rsc: "1" }), mockRes(), route);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(revalidations).toHaveLength(0);
    } finally {
      delete process.env.__NEXT_PREVIEW_MODE_ID;
    }
  });

  it("does not replay another percent-encoded path against ValkeyIncrementalCacheHandler", async () => {
    const { ValkeyIncrementalCacheHandler, STORE_INCREMENTAL_ENTRY_SCRIPT } =
      await import("../../src/pool-server/valkey-cache/incremental-cache-handler.js");
    const { READ_VALKEY_TIME_SCRIPT } =
      await import("../../src/pool-server/valkey-cache/valkey-clock.js");
    const strings = new Map<string, string>();
    const client = {
      get: async (key: string) => strings.get(key) ?? null,
      hmget: async (_key: string, ...fields: string[]) => fields.map(() => null),
      eval: async (script: string, _count: number, key: string, data: string) => {
        if (script === READ_VALKEY_TIME_SCRIPT) return 1000;
        if (script === STORE_INCREMENTAL_ENTRY_SCRIPT) {
          const entry = JSON.parse(data);
          entry.lastModified = 1000;
          strings.set(key, JSON.stringify(entry));
          return 0;
        }
        throw new Error("Unexpected script");
      },
    } as any;
    const cache = new ValkeyIncrementalCacheHandler({ client, buildId: "b1", now: () => 1000 });
    await cache.set(
      "/posts/%2541",
      { kind: "APP_PAGE", html: "literal percent 41", headers: {} },
      {},
    );
    await cache.set("/posts/A", { kind: "APP_PAGE", html: "letter A", headers: {} }, {});
    const res = mockRes();
    await createDispatcher(
      baseOptions({
        pprRoutes: {
          "/posts/[id]": { postponedState: "build-token", fallbackFilePath: shellFile },
        },
        handlerLoader: handlerLoaderFor("/posts/[id]"),
        localHandlerInvoker: vi.fn(),
        platformCache: {
          read: (key: string, ctx: any) => cache.getPeek(key, ctx),
          readStored: (key: string, ctx: any) => cache.getStored(key, ctx),
          readSeed: (key: string, ctx: any) => cache.getSeed(key, ctx),
        },
      }),
    ).dispatch(
      mockReq("/posts/%2541"),
      res,
      routeFor("/posts/[id]", { routeMatches: { id: "%41" } }),
    );
    expect(res._body).toBe("literal percent 41");
  });
});

describe("an HTML-limited bot and a metadata-less PPR shell", () => {
  const bot = { "user-agent": "Discordbot/2.0" };
  const browser = { "user-agent": "Mozilla/5.0" };
  const isHtmlLimitedBot = (ua: string | undefined) => typeof ua === "string" && /bot/i.test(ua);
  const noEntry = { read: async () => null, readStored: async () => null };
  const buildShell = (marker: string | undefined) => ({
    "/ppr-page": {
      postponedState: "build-token",
      fallbackFilePath: shellFile,
      initialHeaders: {
        "content-type": "text/html; charset=utf-8",
        ...(marker ? { "x-next-prelude-metadata": marker } : {}),
      },
    },
  });

  function dispatcherWith(over: Record<string, unknown>) {
    const calls: any[] = [];
    return {
      calls,
      dispatcher: createDispatcher(
        baseOptions({
          isHtmlLimitedBot,
          localHandlerInvoker: (async (a: any) => calls.push(a)) as any,
          ...over,
        }),
      ),
    };
  }

  it("skips metadata-less build shells for bot documents, while keeping them for browsers, metadata-bearing shells, and bot RSC prefetches", async () => {
    const headless = dispatcherWith({ pprRoutes: buildShell("0"), platformCache: noEntry });

    const botDoc = mockReq("/ppr-page", bot);
    await headless.dispatcher.dispatch(botDoc, mockRes(), route);
    expect(headless.calls[0].responsePrefix).toBeUndefined();
    expect(postponedOf(botDoc)).toBeUndefined();
    expect(headless.calls[0].minimalMode).toBe(true);

    const browserDoc = mockReq("/ppr-page", browser);
    await headless.dispatcher.dispatch(browserDoc, mockRes(), route);
    expect(headless.calls[1].responsePrefix?.filePath).toBe(shellFile);
    expect(postponedOf(browserDoc)).toBe("build-token");

    const botPrefetch = mockReq("/ppr-page", { ...bot, rsc: "1", "next-router-prefetch": "1" });
    await headless.dispatcher.dispatch(botPrefetch, mockRes(), route);
    expect(headless.calls[2].responsePrefix).toBeUndefined();
    expect(postponedOf(botPrefetch)).toBe("build-token");

    const withMeta = dispatcherWith({ pprRoutes: buildShell(undefined), platformCache: noEntry });
    const botWithMeta = mockReq("/ppr-page", bot);
    await withMeta.dispatcher.dispatch(botWithMeta, mockRes(), route);
    expect(withMeta.calls[0].responsePrefix?.filePath).toBe(shellFile);
    expect(postponedOf(botWithMeta)).toBe("build-token");
  });

  it("judges stored shells and complete stored documents by the entry's own metadata marker", async () => {
    const shellRun = dispatcherWith({
      pprRoutes: buildShell(undefined),
      platformCache: {
        read: async () => null,
        readStored: async () =>
          pageEntry("<html>stored shell</html>", {
            postponed: "stored-token",
            headers: { "x-next-prelude-metadata": "0" },
          }),
      },
    });
    const botReq = mockReq("/ppr-page", bot);
    await shellRun.dispatcher.dispatch(botReq, mockRes(), route);
    expect(shellRun.calls[0].responsePrefix).toBeUndefined();
    expect(postponedOf(botReq)).toBeUndefined();

    const browserReq = mockReq("/ppr-page", browser);
    await shellRun.dispatcher.dispatch(browserReq, mockRes(), route);
    expect(shellRun.calls[1].responsePrefix?.content?.toString()).toBe("<html>stored shell</html>");
    expect(postponedOf(browserReq)).toBe("stored-token");

    const completeRun = dispatcherWith({
      pprRoutes: buildShell(undefined),
      platformCache: {
        read: async () => null,
        readStored: async () =>
          pageEntry("<html>complete, metadata streamed in body</html>", {
            headers: { "x-next-prelude-metadata": "0" },
          }),
      },
    });
    const botRes = mockRes();
    await completeRun.dispatcher.dispatch(mockReq("/ppr-page", bot), botRes, route);
    expect(completeRun.calls).toHaveLength(1);
    expect(botRes._body).toBe("");

    const browserRes = mockRes();
    await completeRun.dispatcher.dispatch(mockReq("/ppr-page", browser), browserRes, route);
    expect(completeRun.calls).toHaveLength(1);
    expect(browserRes._body).toContain("complete, metadata streamed in body");
  });
});
