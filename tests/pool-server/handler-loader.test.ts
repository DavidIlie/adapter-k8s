// tests/pool-server/handler-loader.test.ts
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  resolveRouteHandlerExport,
  resolveUpgradeHandlerExport,
  createHandlerLoader,
  isGoOutput,
} from "../../src/pool-server/handler-loader.js";

describe("resolveUpgradeHandlerExport & resolveRouteHandlerExport", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>)._ENTRIES;
  });

  it("resolves top-level/CJS upgradeHandler and ignores userland exports", () => {
    const upgradeHandler = () => {};
    expect(resolveUpgradeHandlerExport({ upgradeHandler })).toBe(upgradeHandler);
    expect(resolveUpgradeHandlerExport({ default: { upgradeHandler } })).toBe(upgradeHandler);
    expect(
      resolveUpgradeHandlerExport({ routeModule: { userland: { upgradeHandler } } }),
    ).toBeUndefined();
  });

  it("resolves direct, CJS-wrapped, fetch, and bound routeModule handler exports and throws when missing", () => {
    const fn = () => {};
    expect(resolveRouteHandlerExport({ handler: fn })).toBe(fn);
    expect(resolveRouteHandlerExport({ default: fn })).toBe(fn);
    expect(resolveRouteHandlerExport({ default: { handler: fn } })).toBe(fn);
    expect(resolveRouteHandlerExport({ default: { fetch: fn } })).toBe(fn);
    expect(resolveRouteHandlerExport({ fetch: fn })).toBe(fn);

    const routeModule = {
      marker: "bound",
      handle(this: { marker: string }) {
        return this.marker;
      },
    };
    expect(resolveRouteHandlerExport({ routeModule })()).toBe("bound");
    expect(() => resolveRouteHandlerExport({ foo: "bar" })).toThrow(/handler/i);
  });

  it("_ENTRIES fallback: resolves keyed app/pages/dynamic/group/interception entries (N17), prefers own exports, and falls back to a lone entry", () => {
    const fnA = () => "a";
    const fnB = () => "b";
    const page = () => "page";
    const pagesApi = () => "pagesApi";
    const dynamic = () => "dynamic";
    const intercepted = () => "intercepted";
    const plain = () => "plain";
    const doubleUp = () => "double-up";
    const grouped = () => "grouped";
    const own = () => "own";

    (globalThis as Record<string, unknown>)._ENTRIES = {
      "middleware_app/api/edge-a/route": { default: fnA },
      "middleware_app/api/edge-b/route": { default: fnB },
      "middleware_app/(marketing)/about/page": { default: page },
      "middleware_pages/api/legacy": { default: pagesApi },
      "middleware_app/blog/[slug]/route": { default: dynamic },
      "middleware_app/feed/@modal/(..)photo/[id]/page": { default: intercepted },
      "middleware_app/feed/[id]/page": { default: plain },
      "middleware_app/(..)(..)b/page": { default: doubleUp },
      "middleware_app/(group)/c/page": { default: grouped },
    };

    expect(resolveRouteHandlerExport({ handler: own })).toBe(own);
    expect(resolveRouteHandlerExport({}, "/api/edge-a")).toBe(fnA);
    expect(resolveRouteHandlerExport({}, "/api/edge-b")).toBe(fnB);
    expect(resolveRouteHandlerExport({}, "/about")).toBe(page);
    expect(resolveRouteHandlerExport({}, "/api/legacy")).toBe(pagesApi);
    expect(resolveRouteHandlerExport({}, "/blog/[slug]")).toBe(dynamic);
    // N17: interception markers survive while whole-segment groups/slots are stripped.
    expect(resolveRouteHandlerExport({}, "/feed/(..)photo/[id]")).toBe(intercepted);
    expect(resolveRouteHandlerExport({}, "/feed/[id]")).toBe(plain);
    expect(resolveRouteHandlerExport({}, "/(..)(..)b")).toBe(doubleUp);
    expect(resolveRouteHandlerExport({}, "/c")).toBe(grouped);

    // A lone registered entry works with or without a matching key.
    const only = () => "only";
    (globalThis as Record<string, unknown>)._ENTRIES = { some_unexpected_key: { default: only } };
    expect(resolveRouteHandlerExport({})).toBe(only);
    expect(resolveRouteHandlerExport({}, "/api/edge")).toBe(only);
  });

  it("_ENTRIES fallback: throws on genuine ambiguity when multiple entries exist and none matches", () => {
    (globalThis as Record<string, unknown>)._ENTRIES = {
      "middleware_app/api/edge-a/route": { default: () => "a" },
      "middleware_app/api/edge-b/route": { default: () => "b" },
    };
    expect(() => resolveRouteHandlerExport({})).toThrow(/handler/i);
    expect(() => resolveRouteHandlerExport({}, "/api/unrelated")).toThrow(/handler/i);
  });
});

describe("createHandlerLoader", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>)._ENTRIES;
  });

  it("caches and shares one module load across HTTP, WebSocket, and aliased outputs, rejects unknown IDs, and evicts rejected loads", async () => {
    class FakeResponseCache {
      async handleRevalidate() {
        return null;
      }
    }
    const handler = () => {};
    const upgradeHandler = () => {};
    const routeModule = { getResponseCache: () => undefined };
    const loadModule = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient import failure"))
      .mockResolvedValue({ handler, upgradeHandler, routeModule });

    const loader = createHandlerLoader(
      {
        buildId: "test123",
        poolName: "ssr",
        outputs: {
          page: { id: "page", filePath: "shared.js", pathname: "/page", type: "APP_PAGE" },
          rsc: { id: "rsc", filePath: "shared.js", pathname: "/page.rsc", type: "APP_PAGE" },
        },
      } as any,
      loadModule,
      { responseCacheCtor: FakeResponseCache as any },
    );

    await expect(loader.load("unknown")).rejects.toThrow(/unknown/i);
    // Transient failure is evicted so retry succeeds and is subsequently shared across IDs.
    await expect(loader.load("page")).rejects.toThrow(/transient/i);
    expect(await loader.load("page")).toBe(handler);
    expect(await loader.load("page")).toBe(handler);
    expect(await loader.load("rsc")).toBe(handler);
    expect(await loader.loadUpgrade("page")).toBe(upgradeHandler);
    expect(loadModule).toHaveBeenCalledTimes(2);
  });

  it("exposes cacheOwner from build metadata without importing, falls back to module cacheOwner, and skips ResponseCache without the seam", async () => {
    const owner = { kind: "APP_PAGE", sourceRoute: "/(shop)/posts/[id]/page" };
    const responseCacheCtor = vi.fn(() => {
      throw new Error("private ResponseCache should not be required");
    });
    const loadModule = vi
      .fn()
      .mockImplementation(async (fp: string) =>
        fp === "dynamic.js"
          ? { handler: () => "dyn", routeModule: { cacheOwner: owner } }
          : { handler: () => "ok" },
      );

    const loader = createHandlerLoader(
      {
        buildId: "test123",
        poolName: "ssr",
        outputs: {
          "/static-meta": {
            id: "/static-meta",
            filePath: "static.js",
            pathname: "/static-meta",
            type: "APP_PAGE",
            runtime: "nodejs",
            cacheOwner: owner,
          },
          "/dynamic-meta": {
            id: "/dynamic-meta",
            filePath: "dynamic.js",
            pathname: "/dynamic-meta",
            type: "APP_PAGE",
            runtime: "nodejs",
          },
          "/route": {
            id: "/route",
            filePath: "route.js",
            pathname: "/route",
            type: "APP_ROUTE",
          },
        },
      } as any,
      loadModule,
      { responseCacheCtor: responseCacheCtor as any },
    );

    // Build-time cacheOwner avoids importing the page module.
    expect(await loader.cacheOwner("/static-meta")).toEqual(owner);
    expect(loadModule).not.toHaveBeenCalled();

    // Without build-time cacheOwner, falls back to shared module load.
    expect(await loader.cacheOwner("/dynamic-meta")).toBe(owner);
    await loader.load("/dynamic-meta");
    expect(loadModule).toHaveBeenCalledTimes(1);
    expect(await loader.cacheOwner("/unknown")).toBeUndefined();

    // Modules without getResponseCache never touch private ResponseCache.
    expect((await loader.load("/route"))()).toBe("ok");
    expect(responseCacheCtor).not.toHaveBeenCalled();
  });

  it("un-latches ResponseCache per minimalMode (preserving per-mode batching) and refuses incompatible runtimes", async () => {
    const ctorCalls: boolean[] = [];
    class FakeResponseCache {
      constructor(minimal: boolean) {
        ctorCalls.push(minimal);
      }
      async handleRevalidate() {
        return null;
      }
    }
    const routeModule = {
      getResponseCache: () => {
        throw new Error("original latch should have been replaced");
      },
    };
    const manifest = {
      buildId: "test123",
      poolName: "ssr",
      outputs: { "/": { id: "/app/page", filePath: "x.js", pathname: "/", type: "APP_PAGE" } },
    } as any;

    const loader = createHandlerLoader(
      manifest,
      vi.fn().mockResolvedValue({ handler: () => {}, routeModule }),
      { responseCacheCtor: FakeResponseCache as any },
    );
    await loader.load("/");

    const META = Symbol.for("NextInternalRequestMeta");
    const reqMin = { [META]: { minimalMode: true } };
    const reqNonMin = { [META]: { minimalMode: false } };
    const a = routeModule.getResponseCache(reqMin as any);
    const b = routeModule.getResponseCache(reqNonMin as any);
    expect(a).not.toBe(b);
    expect(routeModule.getResponseCache(reqMin as any)).toBe(a);
    expect(ctorCalls).toEqual([true, false]);

    // Incompatible ResponseCache without handleRevalidate must fail loudly.
    class IncompatibleResponseCache {}
    const badModule = { getResponseCache: () => undefined };
    const badLoader = createHandlerLoader(
      manifest,
      vi.fn().mockResolvedValue({ handler: () => {}, routeModule: badModule }),
      { responseCacheCtor: IncompatibleResponseCache as any },
    );
    await badLoader.load("/");
    expect(() => badModule.getResponseCache({} as any)).toThrow(/unsupported.*handleRevalidate/i);
  });

  it("forces stale non-minimal PPR RSC regeneration to ignore the old page's RDC", async () => {
    class FakeResponseCache {
      async handleRevalidate(
        _key: string,
        _incrementalCache: unknown,
        _isRoutePPREnabled: boolean,
        _isFallback: boolean,
        generator: (context: Record<string, unknown>) => unknown,
      ) {
        return generator({ forceStaticRender: false });
      }
    }
    const routeModule = { getResponseCache: () => undefined };
    const loader = createHandlerLoader(
      {
        buildId: "test123",
        poolName: "ssr",
        outputs: {
          "/page": { id: "/app/page", filePath: "x.js", pathname: "/page", type: "APP_PAGE" },
        },
      } as any,
      vi.fn().mockResolvedValue({ handler: () => {}, routeModule }),
      { responseCacheCtor: FakeResponseCache as any, rscHeader: "rsc" },
    );
    await loader.load("/page");

    const responseCache = routeModule.getResponseCache({
      [Symbol.for("NextInternalRequestMeta")]: { minimalMode: false },
    } as any) as any;
    const generator = vi.fn((context) => ({
      cacheControl: { revalidate: 900 },
      value: { kind: "APP_PAGE", context },
    }));

    await responseCache.handleRevalidate(
      "/page",
      { requestHeaders: { rsc: "1" } },
      true,
      false,
      generator,
      { isStale: true, value: { kind: "APP_PAGE" } },
      true,
    );
    expect(generator).toHaveBeenCalledWith(expect.objectContaining({ forceStaticRender: true }));

    generator.mockClear();
    await responseCache.handleRevalidate(
      "/page",
      { requestHeaders: {} },
      true,
      false,
      generator,
      { isStale: true, value: { kind: "APP_PAGE" } },
      true,
    );
    expect(generator).toHaveBeenCalledWith(expect.objectContaining({ forceStaticRender: false }));

    generator.mockClear();
    await responseCache.handleRevalidate(
      "/page",
      { requestHeaders: { rsc: "1" } },
      true,
      false,
      generator,
      { value: { kind: "APP_PAGE" } },
      false,
    );
    expect(generator).toHaveBeenCalledWith(expect.objectContaining({ forceStaticRender: false }));
  });

  it("persists normal and prefetch PPR misses through Next's real minimal ResponseCache", async () => {
    const routeModule = {
      cacheOwner: { kind: "APP_PAGE", sourceRoute: "/page" },
      getResponseCache: () => {
        throw new Error("original latch should have been replaced");
      },
    };
    const loader = createHandlerLoader(
      {
        buildId: "test123",
        poolName: "ssr",
        outputs: {
          "/page": { id: "/app/page", filePath: "x.js", pathname: "/page", type: "APP_PAGE" },
        },
      } as any,
      vi.fn().mockResolvedValue({ handler: () => {}, routeModule }),
    );
    await loader.load("/page");

    const responseCache = routeModule.getResponseCache({
      [Symbol.for("NextInternalRequestMeta")]: { minimalMode: true },
    } as any) as any;
    const set = vi.fn().mockResolvedValue(undefined);
    const incrementalCache = { get: vi.fn(), set };
    const get = (pathname: string, isPrefetch = false) =>
      responseCache.get(
        pathname,
        vi.fn().mockImplementation(async () => ({
          cacheControl: { revalidate: 900, expire: 31_536_000 },
          value: {
            kind: "APP_PAGE",
            html: { toUnchunkedString: vi.fn().mockResolvedValue(`<html>${pathname}</html>`) },
            postponed: "fresh-token",
          },
        })),
        {
          routeKind: "APP_PAGE",
          incrementalCache,
          isRoutePPREnabled: true,
          isFallback: false,
          isPrefetch,
          invocationID: pathname,
        },
      );

    await Promise.all([get("/page"), get("/page")]);
    await get("/prefetch", true);

    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledWith(
      "/page",
      expect.objectContaining({ kind: "APP_PAGE", html: "<html>/page</html>" }),
      {
        cacheControl: { revalidate: 900, expire: 31_536_000 },
        route: routeModule.cacheOwner,
        kind: "APP_PAGE",
        isFallback: false,
        isRoutePPREnabled: true,
      },
    );
    expect(set).toHaveBeenCalledWith(
      "/prefetch",
      expect.objectContaining({ kind: "APP_PAGE", html: "<html>/prefetch</html>" }),
      expect.objectContaining({ isRoutePPREnabled: true }),
    );

    const writeError = new Error("Valkey unavailable");
    set.mockRejectedValueOnce(writeError);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(get("/write-failure")).resolves.toBeTruthy();
    expect(errorSpy).toHaveBeenCalledWith(
      "[pool-server] minimal PPR cache write failed:",
      writeError,
    );
  });

  it("loads multiple edge routes via keyed _ENTRIES and never imports Go route executables", async () => {
    const fnA = () => "a";
    const fnB = () => "b";
    (globalThis as Record<string, unknown>)._ENTRIES = {
      "middleware_app/api/edge-a/route": { default: fnA },
      "middleware_app/api/edge-b/route": { default: fnB },
    };
    const loadModule = vi
      .fn()
      .mockImplementation(async (fp: string) =>
        fp.includes("node") ? { handler: () => "node" } : {},
      );
    const loader = createHandlerLoader(
      {
        buildId: "b1",
        poolName: "mixed",
        goRoutesExecutable: ".next/server/go-routes-abc",
        outputs: {
          "/api/edge-a": {
            id: "/api/edge-a",
            filePath: "handlers/edge-a.js",
            pathname: "/api/edge-a",
            type: "APP_ROUTE",
            runtime: "edge",
          },
          "/api/edge-b": {
            id: "/api/edge-b",
            filePath: "handlers/edge-b.js",
            pathname: "/api/edge-b",
            type: "APP_ROUTE",
            runtime: "edge",
          },
          "/api/go": {
            id: "/api/go",
            filePath: ".next/server/go-routes-abc",
            pathname: "/api/go",
            type: "APP_ROUTE",
            runtime: "go",
          },
          "/api/node": {
            id: "/api/node",
            filePath: "server/app/api/node/route.js",
            pathname: "/api/node",
            type: "APP_ROUTE",
            runtime: "nodejs",
          },
        },
      } as any,
      loadModule,
    );

    expect(await loader.load("/api/edge-a")).toBe(fnA);
    expect(await loader.load("/api/edge-b")).toBe(fnB);

    loadModule.mockClear();
    await expect(loader.load("/api/go")).rejects.toThrow(/is a Go route/);
    await expect(loader.loadUpgrade("/api/go")).resolves.toBeUndefined();
    await expect(loader.cacheOwner("/api/go")).resolves.toBeUndefined();
    expect(loadModule).not.toHaveBeenCalled();
    expect(loader.has("/api/go")).toBe(true);
    expect(isGoOutput(loader.get("/api/go"))).toBe(true);
    expect(isGoOutput(loader.get("/api/node"))).toBe(false);
    await loader.load("/api/node");
    expect(loadModule).toHaveBeenCalledWith("server/app/api/node/route.js");
  });
});
