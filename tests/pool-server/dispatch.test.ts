// tests/pool-server/dispatch.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createDispatcher,
  type DispatcherOptions,
  isFallbackBlockingBot,
  extractRouteParams,
  getContentType,
  pagesDataRequestPathnameToPagePath,
  strictRouteTemplate,
} from "../../src/pool-server/dispatch.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ResolveResult } from "../../src/pool-server/resolve.js";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import os from "node:os";

function makeTestDispatcher(options: Partial<DispatcherOptions> = {}) {
  return createDispatcher({
    handlerLoader: { load: vi.fn(), has: vi.fn(), get: vi.fn() },
    poolName: "ssr",
    buildId: "test123",
    staticAssets: [],
    ...options,
  });
}

function nodeHandlerLoader(handler = vi.fn(), has: (pathname: string) => boolean = () => true) {
  return {
    load: vi.fn().mockResolvedValue(handler),
    has: vi.fn(has),
    get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
  };
}

function staticAsset(
  pathname: string,
  filePath: string,
  options: Partial<StaticAsset> = {},
): StaticAsset {
  return { pathname, filePath, cacheControl: "public, max-age=0, must-revalidate", ...options };
}

type StaticAsset = DispatcherOptions["staticAssets"][number];

function routeResolution(
  matchedPathname: string,
  overrides: Partial<Extract<ResolveResult, { kind: "route" }>> = {},
): Extract<ResolveResult, { kind: "route" }> {
  return {
    kind: "route",
    pool: "ssr",
    matchedPathname,
    routeMatches: null,
    resolvedHeaders: undefined,
    ...overrides,
  };
}

function mockReq(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    url,
    method: "GET",
    headers: { host: "localhost", ...headers },
    pipe: vi.fn(),
  } as unknown as IncomingMessage;
}

function mockRes(): ServerResponse & {
  _status: number;
  _headers: Record<string, string>;
  _body: string;
  _ended: boolean;
} {
  const res = {
    _status: 200,
    _headers: {} as Record<string, string>,
    _body: "",
    _ended: false,
    writeHead(status: number, headers?: Record<string, string>) {
      res._status = status;
      if (headers) Object.assign(res._headers, headers);
      return res;
    },
    setHeader(key: string, value: string) {
      res._headers[key] = value;
      return res;
    },
    write(chunk: string) {
      res._body += chunk;
      return true;
    },
    end(body?: string) {
      if (body) res._body += body;
      res._ended = true;
    },
    headersSent: false,
    writableEnded: false,
  };
  return res as unknown as ServerResponse & typeof res;
}

describe("createDispatcher", () => {
  it("keeps Pages data protocol segments out of optional catch-all params", () => {
    const rootPath = pagesDataRequestPathnameToPagePath("/_next/data/build123/index.json");
    const nestedPath = pagesDataRequestPathnameToPagePath("/docs/_next/data/build123/one/two.json");
    const localizedRootPath = pagesDataRequestPathnameToPagePath("/_next/data/build123/fr.json", [
      "en-US",
      "fr",
    ]);

    expect(rootPath).toBe("/");
    expect(extractRouteParams("/[[...slug]]", null, rootPath!)).toBeUndefined();
    expect(nestedPath).toBe("/docs/one/two");
    expect(extractRouteParams("/docs/[[...slug]]", null, nestedPath!)).toEqual({
      slug: ["one", "two"],
    });
    expect(localizedRootPath).toBe("/");
    expect(extractRouteParams("/[[...slug]]", null, localizedRootPath!)).toBeUndefined();
  });

  it("extracts params with every interception marker form, with or without the marker", () => {
    for (const marker of ["(.)", "(..)", "(..)(..)", "(...)"]) {
      // Interception-rewritten invocation path carries the marker…
      expect(extractRouteParams(`/[lang]/${marker}[id]`, null, `/en/${marker}42`)).toEqual({
        lang: "en",
        id: "42",
      });
      // …the public path does not, and the marker never leaks into the param.
      expect(extractRouteParams(`/[lang]/${marker}[id]`, null, "/en/42")).toEqual({
        lang: "en",
        id: "42",
      });
      // Static intercepted segment, then a catch-all.
      expect(
        extractRouteParams(`/${marker}photos/[...rest]`, null, `/${marker}photos/a/b`),
      ).toEqual({ rest: ["a", "b"] });
      // Optional catch-all with nothing after the intercepted segment.
      expect(extractRouteParams(`/${marker}feed/[[...rest]]`, null, "/feed")).toBeUndefined();
    }
  });

  it("recovers params from a manifest-form pathname without decoding it twice", () => {
    // Next keys prerender outputs by decodeNextPathname: a generated slug whose TEXT is
    // `literal%20value` arrives as `/en/closed/literal%20value`. A second full decode produced
    // `literal value`, which the closed matcher never generated (param-matching-routing).
    expect(
      extractRouteParams("/[lang]/closed/[slug]", null, "/en/closed/literal%20value", "manifest"),
    ).toEqual({ lang: "en", slug: "literal%20value" });
    expect(
      extractRouteParams("/[lang]/closed/[slug]", null, "/en/closed/100%", "manifest"),
    ).toEqual({ lang: "en", slug: "100%" });
    // Only the delimiter escapes decodeNextPathname adds are undone.
    expect(extractRouteParams("/x/[slug]", null, "/x/a%2Fb", "manifest")).toEqual({ slug: "a/b" });
    expect(extractRouteParams("/x/[slug]", null, "/x/a%252Fb", "manifest")).toEqual({
      slug: "a%2Fb",
    });
    expect(extractRouteParams("/x/[...parts]", null, "/x/space%20here/100%25", "manifest")).toEqual(
      { parts: ["space%20here", "100%25"] },
    );
    // Raw request paths keep their single decode.
    expect(extractRouteParams("/x/[slug]", null, "/x/hello%20world")).toEqual({
      slug: "hello world",
    });
  });

  it("extracts an i18n catch-all from the concrete rewritten prerender path", () => {
    expect(
      extractRouteParams("/en/[...slug]", { nextInternalLocale: "en" }, "/en/company/about-us"),
    ).toEqual({ slug: ["company", "about-us"] });
  });

  it("logs the 404-no-handler line with the PATHNAME only — never the raw query string", async () => {
    // server.ts's request log is pathname-only because the raw query routinely carries
    // tokens and signed parameters; dispatch's 404 line fired on attacker-inducible 404s
    // and logged `req.url` verbatim. Reachable on builds whose loader has neither
    // `/_not-found` nor `/404` (an app-wide getInitialProps exposes no standalone 404).
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const handlerLoader = {
      load: vi.fn(),
      has: vi.fn().mockReturnValue(false),
      get: vi.fn().mockReturnValue(undefined),
    };
    const dispatcher = makeTestDispatcher({
      handlerLoader: handlerLoader as any,
      localHandlerInvoker,
      revalidate: vi.fn(),
    });
    const logs: string[] = [];
    const spy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => logs.push(args.map(String).join(" ")));
    try {
      await dispatcher.dispatch(
        mockReq("/definitely-missing?token=secret-token"),
        mockRes(),
        routeResolution("/definitely-missing"),
      );
    } finally {
      spy.mockRestore();
    }
    expect(logs).not.toHaveLength(0);
    expect(logs.join("\n")).not.toContain("secret-token");
  });

  it("dispatches route to handler", async () => {
    const handler = vi.fn();
    const revalidate = vi.fn().mockResolvedValue(undefined);
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const handlerLoader = nodeHandlerLoader(handler);

    const dispatcher = makeTestDispatcher({
      handlerLoader,
      localHandlerInvoker,
      revalidate,
    });

    const req = mockReq("/about");
    const res = mockRes();
    const resolution: ResolveResult = routeResolution("/about");

    await dispatcher.dispatch(req, res, resolution);

    expect(handlerLoader.load).toHaveBeenCalledWith("/about");
    expect(localHandlerInvoker).toHaveBeenCalledWith(
      expect.objectContaining({
        handler,
        req,
        res,
        matchedPathname: "/about",
        routeMatches: null,
        revalidate,
      }),
    );
  });

  it("maps the public root pathname to the Pages Router /index output", async () => {
    const handler = vi.fn();
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const handlerLoader = nodeHandlerLoader(handler, (outputId: string) => outputId === "/index");
    const dispatcher = makeTestDispatcher({
      handlerLoader: handlerLoader as any,
      staticAssets: [staticAsset("/", ".next/server/pages/index.html", { prerender: true })],
      localHandlerInvoker,
    });

    await dispatcher.dispatch(mockReq("/"), mockRes(), routeResolution("/"));

    expect(handlerLoader.load).toHaveBeenCalledWith("/index");
    expect(localHandlerInvoker).toHaveBeenCalledWith(
      expect.objectContaining({ matchedPathname: "/index" }),
    );
  });

  it("sets the public matched route on basePath data responses", async () => {
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const dispatcher = makeTestDispatcher({
      handlerLoader: nodeHandlerLoader(),
      localHandlerInvoker,
      basePath: "/docs",
    });
    const req = mockReq("/docs/_next/data/test123/first.json?path=first");
    const res = mockRes();

    await dispatcher.dispatch(
      req,
      res,
      routeResolution("/docs/[...path]", { routeMatches: { path: "first" } }),
    );

    expect(res._headers["x-nextjs-matched-path"]).toBe("/[...path]");
  });

  it("bails dynamic Pages middleware prefetches without invoking GSSP", async () => {
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const dispatcher = makeTestDispatcher({
      handlerLoader: nodeHandlerLoader(),
      localHandlerInvoker,
    });
    const req = mockReq("/_next/data/test123/sha.json?hello=goodbye", {
      "x-middleware-prefetch": "1",
    });
    const res = mockRes();

    await dispatcher.dispatch(
      req,
      res,
      routeResolution("/shallow", {
        resolvedHeaders: new Headers({
          "x-nextjs-rewrite": "/_next/data/test123/shallow.json?hello=goodbye",
        }),
      }),
    );

    expect(res._status).toBe(200);
    expect(res._headers["x-middleware-skip"]).toBe("1");
    expect(res._body).toBe("{}");
    expect(localHandlerInvoker).not.toHaveBeenCalled();
  });

  it("does not bail middleware prefetches rewritten to a prerender", async () => {
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const dispatcher = makeTestDispatcher({
      handlerLoader: nodeHandlerLoader(),
      staticAssets: [
        staticAsset("/ssg/hello", ".next/server/pages/ssg/hello.html", { prerender: true }),
      ],
      localHandlerInvoker,
    });

    await dispatcher.dispatch(
      mockReq("/_next/data/test123/to-ssg.json", { "x-middleware-prefetch": "1" }),
      mockRes(),
      routeResolution("/ssg/[slug]", {
        routeMatches: { slug: "hello" },
        resolvedHeaders: new Headers({
          "x-nextjs-rewrite": "/_next/data/test123/ssg/hello.json",
        }),
      }),
    );

    expect(localHandlerInvoker).toHaveBeenCalledOnce();
  });

  // N12: the wire form resolve.ts now emits (`next start` parity) is the bare public page
  // path. Both forms must resolve to the same prerender, or every prefetch would bail.
  it("does not bail middleware prefetches rewritten to a prerender (bare page-path form)", async () => {
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const dispatcher = makeTestDispatcher({
      handlerLoader: nodeHandlerLoader(),
      staticAssets: [
        staticAsset("/ssg/hello", ".next/server/pages/ssg/hello.html", { prerender: true }),
      ],
      localHandlerInvoker,
    });

    await dispatcher.dispatch(
      mockReq("/_next/data/test123/to-ssg.json", { "x-middleware-prefetch": "1" }),
      mockRes(),
      routeResolution("/ssg/[slug]", {
        routeMatches: { slug: "hello" },
        resolvedHeaders: new Headers({ "x-nextjs-rewrite": "/ssg/hello" }),
      }),
    );

    expect(localHandlerInvoker).toHaveBeenCalledOnce();
  });

  it("provides a render404 callback that renders the custom not-found entrypoint", async () => {
    const pageHandler = vi.fn();
    const notFoundHandler = vi.fn((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(res.statusCode);
      res.end("custom app 404");
    });
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const handlerLoader = {
      load: vi.fn(async (outputId: string) =>
        outputId === "/_not-found" ? notFoundHandler : pageHandler,
      ),
      has: vi.fn((outputId: string) => outputId === "/about" || outputId === "/_not-found"),
      get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
    };

    const dispatcher = makeTestDispatcher({
      handlerLoader: handlerLoader as any,
      localHandlerInvoker,
    });
    const req = mockReq("/about");
    const res = mockRes();

    await dispatcher.dispatch(req, res, routeResolution("/about"));

    const render404 = localHandlerInvoker.mock.calls[0]?.[0]?.render404;
    expect(render404).toBeTypeOf("function");
    await render404(req, res);

    expect(notFoundHandler).toHaveBeenCalledOnce();
    expect(res._status).toBe(404);
    expect(res._body).toBe("custom app 404");
  });

  it("carries the Pages handler's empty postponed marker into the App not-found render", async () => {
    // Next 16.5 pages-handler.ts sets requestMeta.postponed = "" before render404 so the App
    // Router not-found output renders fully dynamically (it cannot be resumed from here). The
    // entrypoint replaces req meta with ctx.requestMeta, so a dropped "" was lost (G8).
    const seen: Array<Record<string, unknown>> = [];
    const notFoundHandler = vi.fn(
      (
        _req: IncomingMessage,
        res: ServerResponse,
        ctx: { requestMeta: Record<string, unknown> },
      ) => {
        seen.push(ctx.requestMeta);
        res.writeHead(res.statusCode);
        res.end("app 404");
      },
    );
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const dispatcher = makeTestDispatcher({
      handlerLoader: {
        load: vi.fn(async (outputId: string) =>
          outputId === "/_not-found" ? notFoundHandler : vi.fn(),
        ),
        has: vi.fn((outputId: string) => outputId === "/legacy" || outputId === "/_not-found"),
        get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
      } as any,
      localHandlerInvoker,
    });
    const req = mockReq("/legacy");
    await dispatcher.dispatch(req, mockRes(), routeResolution("/legacy"));
    const render404 = localHandlerInvoker.mock.calls[0]?.[0]?.render404;
    (req as any)[Symbol.for("NextInternalRequestMeta")] = { postponed: "" };
    await render404(req, mockRes());
    expect(seen[0]?.postponed).toBe("");

    const plainReq = mockReq("/legacy");
    await render404(plainReq, mockRes());
    expect(seen[1]).not.toHaveProperty("postponed");
  });

  it("provides an error callback that invokes the custom 500 entrypoint with error metadata", async () => {
    const pageHandler = vi.fn();
    const errorHandler = vi.fn(
      (
        _req: IncomingMessage,
        res: ServerResponse,
        ctx: { requestMeta: Record<string, unknown> },
      ) => {
        expect(ctx.requestMeta.invokeStatus).toBe(500);
        expect(ctx.requestMeta.invokeError).toBeInstanceOf(Error);
        res.writeHead(res.statusCode);
        res.end("custom pages/500");
      },
    );
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const handlerLoader = {
      load: vi.fn(async (outputId: string) => (outputId === "/500" ? errorHandler : pageHandler)),
      has: vi.fn((outputId: string) => outputId === "/about" || outputId === "/500"),
      get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
    };
    const dispatcher = makeTestDispatcher({
      handlerLoader: handlerLoader as any,
      localHandlerInvoker,
    });
    const req = mockReq("/about");
    const res = mockRes();

    await dispatcher.dispatch(req, res, routeResolution("/about"));
    const renderError = localHandlerInvoker.mock.calls[0]?.[0]?.renderError;
    expect(renderError).toBeTypeOf("function");
    await renderError(req, res, new Error("oof"));

    expect(errorHandler).toHaveBeenCalledOnce();
    expect(res._status).toBe(500);
    expect(res._body).toBe("custom pages/500");
  });

  it("renders a Pages 404 through /_error with invokeStatus when no /404 output exists", async () => {
    let statusDuringRender: number | undefined;
    const errorHandler = vi.fn(
      (
        _req: IncomingMessage,
        res: ServerResponse,
        ctx: { requestMeta: Record<string, unknown> },
      ) => {
        statusDuringRender = res.statusCode;
        expect(ctx.requestMeta.outputId).toBe("/_error");
        expect(ctx.requestMeta.invokeStatus).toBe(404);
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<h2>pages error entrypoint</h2>");
      },
    );
    const dispatcher = makeTestDispatcher({
      handlerLoader: {
        load: vi.fn().mockResolvedValue(errorHandler),
        has: vi.fn((outputId: string) => outputId === "/_error"),
        get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
      } as any,
    });
    const res = mockRes();

    await dispatcher.dispatch(mockReq("/missing"), res, { kind: "not-found" });

    expect(errorHandler).toHaveBeenCalledOnce();
    expect(statusDuringRender).toBe(404);
    expect(res._status).toBe(404);
    expect(res._body).toContain("pages error entrypoint");
  });

  it("prefers a prerendered custom 500 over the generic /_error handler", async () => {
    writeFileSync(path.join(os.tmpdir(), "adapter-k8s-custom-500.html"), "custom static 500");
    const previousCwd = process.cwd;
    process.cwd = () => os.tmpdir();
    const errorHandler = vi.fn();
    const pageHandler = vi.fn(() => {
      throw new Error("page failed");
    });
    const dispatcher = makeTestDispatcher({
      handlerLoader: {
        load: vi.fn(async (outputId: string) =>
          outputId === "/_error" ? errorHandler : pageHandler,
        ),
        has: vi.fn((outputId: string) => outputId === "/boom" || outputId === "/_error"),
        get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "PAGES" }),
      } as any,
      staticAssets: [staticAsset("/500", "adapter-k8s-custom-500.html", { prerender: true })],
    });
    const res = mockRes();

    try {
      await dispatcher.dispatch(mockReq("/boom"), res, routeResolution("/boom"));
    } finally {
      process.cwd = previousCwd;
      rmSync(path.join(os.tmpdir(), "adapter-k8s-custom-500.html"), { force: true });
    }

    expect(res._status).toBe(500);
    expect(res._body).toContain("custom static 500");
    expect(errorHandler).not.toHaveBeenCalled();
  });

  it("preserves multiple Set-Cookie headers on a middleware-response", async () => {
    const dispatcher = makeTestDispatcher();

    const mwHeaders = new Headers();
    mwHeaders.append("set-cookie", "a=1; Path=/");
    mwHeaders.append("set-cookie", "b=2; Path=/");
    const req = mockReq("/gated");
    const res = mockRes();
    const resolution: ResolveResult = {
      kind: "middleware-response",
      response: new Response(null, { status: 200, headers: mwHeaders }),
    };

    await dispatcher.dispatch(req, res, resolution);

    const setCookie = res._headers["set-cookie"] as unknown as string[];
    expect(Array.isArray(setCookie)).toBe(true);
    expect(setCookie).toEqual(["a=1; Path=/", "b=2; Path=/"]);
  });

  // vercel/next.js#101108 / #101109 parity: a middleware `return fetch(upstream)` body is already
  // decompressed, and private x-middleware-* controls (x-middleware-set-cookie carries HttpOnly
  // cookie values) never reach the client under `next start`.
  it("drops stale framing and private middleware headers from a middleware-response", async () => {
    const dispatcher = makeTestDispatcher();
    const mwHeaders = new Headers({
      "content-type": "text/plain",
      "content-encoding": "gzip",
      "content-length": "999",
      "x-middleware-set-cookie": "session=secret; HttpOnly",
      "x-middleware-skip": "1",
      "x-kept": "yes",
    });
    mwHeaders.append("set-cookie", "a=1; Path=/");
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/gated"), res, {
      kind: "middleware-response",
      response: new Response("plain", { status: 200, headers: mwHeaders }),
    });
    expect(res._headers["content-encoding"]).toBeUndefined();
    expect(res._headers["content-length"]).toBeUndefined();
    expect(res._headers["x-middleware-set-cookie"]).toBeUndefined();
    expect(res._headers["x-middleware-skip"]).toBe("1");
    expect(res._headers["x-kept"]).toBe("yes");
    expect(res._headers["set-cookie"]).toEqual(["a=1; Path=/"]);
  });

  it("drops stale framing from a middleware redirect but keeps its cookies", async () => {
    const dispatcher = makeTestDispatcher();
    const resolved = new Headers({
      location: "http://localhost/login",
      "content-encoding": "gzip",
      "x-middleware-set-cookie": "session=secret",
      "x-kept": "yes",
    });
    resolved.append("set-cookie", "a=1; Path=/");
    resolved.append("set-cookie", "b=2; Path=/");
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/gated"), res, {
      kind: "redirect",
      url: new URL("http://localhost/login"),
      status: 307,
      resolvedHeaders: resolved,
    } as ResolveResult);
    expect(res._status).toBe(307);
    expect(res._headers["location"]).toBe("/login");
    expect(res._headers["content-encoding"]).toBeUndefined();
    expect(res._headers["x-middleware-set-cookie"]).toBeUndefined();
    expect(res._headers["x-kept"]).toBe("yes");
    expect(res._headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
  });

  it("caps bot user-agent detection at 1 KB like Next 16.5", () => {
    expect(isFallbackBlockingBot("Mozilla/5.0 (compatible; Googlebot/2.1)")).toBe(true);
    expect(isFallbackBlockingBot("AdsBot-Google (+http://www.google.com/adsbot.html)")).toBe(true);
    expect(isFallbackBlockingBot("Mozilla/5.0 Firefox/130.0")).toBe(false);
    expect(isFallbackBlockingBot(undefined)).toBe(false);
    // Over the cap: treated as a browser, and cheap even for the old backtracking shape.
    const huge = "a-".repeat(8000) + "Googlebot";
    const started = performance.now();
    expect(isFallbackBlockingBot(huge)).toBe(false);
    expect(performance.now() - started).toBeLessThan(5);
  });

  it("returns a generic 502 when an external rewrite cannot reach its upstream", async () => {
    const dispatcher = makeTestDispatcher();

    const req = mockReq("/proxy");
    const res = mockRes();
    const resolution: ResolveResult = {
      kind: "external-rewrite",
      url: new URL("http://127.0.0.1:0/api"),
    };

    await dispatcher.dispatch(req, res, resolution);
    // L1: the connection error detail stays out of the client response.
    expect(res._status).toBe(502);
    expect(res._body).toBe("Bad Gateway");
  });

  it("returns 404 for not-found", async () => {
    const dispatcher = makeTestDispatcher();

    const req = mockReq("/nonexistent");
    const res = mockRes();
    const resolution: ResolveResult = { kind: "not-found" };

    await dispatcher.dispatch(req, res, resolution);
    expect(res._status).toBe(404);
  });

  it("uses a basePath-prefixed custom 404 output", async () => {
    const handler = vi.fn();
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const handlerLoader = {
      load: vi.fn().mockResolvedValue(handler),
      has: vi.fn((pathname: string) => pathname === "/docs/404"),
      get: vi.fn(),
    } as any;
    const dispatcher = makeTestDispatcher({
      handlerLoader,
      basePath: "/docs",
      localHandlerInvoker,
    });

    await dispatcher.dispatch(mockReq("/docs/missing"), mockRes() as unknown as ServerResponse, {
      kind: "not-found",
    });

    expect(handlerLoader.load).toHaveBeenCalledWith("/docs/404");
    expect(localHandlerInvoker).toHaveBeenCalledWith(
      // invokeStatus tells the RENDER it is a 404 (Next then emits the default not-found
      // metadata — robots noindex; metadata-navigation "root not-found with default
      // metadata"); forceStatus alone only rewrites the status after the fact.
      expect.objectContaining({
        matchedPathname: "/docs/404",
        forceStatus: 404,
        invokeStatus: 404,
      }),
    );
  });

  it("merges dynamic params into the request URL for edge Pages outputs", async () => {
    let backgroundComplete = false;
    let scopeDepth = 0;
    const prepareUseCache = vi.fn(async () => <T>(callback: () => T): T => {
      scopeDepth++;
      const result = callback();
      if (result instanceof Promise) {
        return result.finally(() => {
          scopeDepth--;
        }) as T;
      }
      scopeDepth--;
      return result;
    });
    const edgeRouteRunner = vi.fn(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
      return {
        response: new Response("ok"),
        waitUntil: new Promise<void>((resolve) => {
          setTimeout(() => {
            backgroundComplete = true;
            resolve();
          }, 5);
        }),
      };
    });
    const dispatcher = makeTestDispatcher({
      handlerLoader: {
        load: vi.fn(),
        has: vi.fn().mockReturnValue(true),
        get: vi.fn().mockReturnValue({
          runtime: "edge",
          type: "PAGES",
          filePath: "/app/.next/server/edge/page.js",
        }),
      } as any,
      prepareUseCache,
      edgeRouteRunner,
    });

    const req = mockReq("/post-1?draft=1");
    const res = mockRes();
    await dispatcher.dispatch(
      req,
      res,
      routeResolution("/[id]", { routeMatches: { "1": "post-1", nxtPid: "post-1" } }),
    );

    expect(edgeRouteRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          url: "http://localhost/post-1?draft=1&nxtPid=post-1",
          page: { name: "/[id]", params: { id: "post-1" } },
          waitUntil: expect.any(Function),
        }),
      }),
    );
    expect(res._status).toBe(200);
    expect(res._body).toBe("ok");
    expect(backgroundComplete).toBe(true);
  });

  it("preserves the public Host for Edge Server Action forwarding", async () => {
    const edgeRouteRunner = vi.fn().mockResolvedValue({
      response: new Response("ok"),
      waitUntil: Promise.resolve(),
    });
    const dispatcher = makeTestDispatcher({
      handlerLoader: {
        load: vi.fn(),
        has: vi.fn().mockReturnValue(true),
        get: vi.fn().mockReturnValue({
          runtime: "edge",
          type: "APP_PAGE",
          filePath: "/app/.next/server/edge/page.js",
        }),
      } as any,
      edgeRouteRunner,
    });
    const req = mockReq("/edge-action", {
      host: "public.example:8443",
      "next-action": "action-id",
    });
    req.method = "POST";

    await dispatcher.dispatch(req, mockRes(), routeResolution("/edge-action"));

    expect(edgeRouteRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          headers: expect.objectContaining({
            "x-forwarded-host": "public.example:8443",
          }),
        }),
      }),
    );
  });

  it("recovers Edge App catch-all params from the concrete pathname", async () => {
    const edgeRouteRunner = vi.fn().mockResolvedValue({
      response: new Response("ok"),
      waitUntil: Promise.resolve(),
    });
    const dispatcher = makeTestDispatcher({
      handlerLoader: {
        load: vi.fn(),
        has: vi.fn().mockReturnValue(true),
        get: vi.fn().mockReturnValue({
          runtime: "edge",
          type: "APP_ROUTE",
          filePath: "/app/.next/server/edge/page.js",
        }),
      } as any,
      edgeRouteRunner,
    });

    await dispatcher.dispatch(mockReq("/edge/one/two"), mockRes(), {
      kind: "route",
      pool: "ssr",
      matchedPathname: "/edge/[[...slug]]",
      // @next/routing can omit the named alias for an optional catch-all Edge output.
      routeMatches: null,
      resolvedHeaders: undefined,
    });

    expect(edgeRouteRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          url: "http://localhost/edge/one/two?nxtPslug=one%2Ftwo",
          page: { name: "/edge/[[...slug]]", params: { slug: ["one", "two"] } },
        }),
      }),
    );
  });

  it("invokes edge routes with the resolved middleware rewrite URL", async () => {
    const edgeRouteRunner = vi.fn().mockResolvedValue({
      response: Response.json({ ok: true }),
      waitUntil: Promise.resolve(),
    });
    const dispatcher = makeTestDispatcher({
      handlerLoader: {
        load: vi.fn(),
        has: vi.fn().mockReturnValue(true),
        get: vi.fn().mockReturnValue({
          runtime: "edge",
          type: "PAGES_API",
          filePath: "/app/.next/server/edge/api.js",
        }),
      } as any,
      edgeRouteRunner,
    });

    await dispatcher.dispatch(
      mockReq("/rewrite-me?a=b"),
      mockRes(),
      routeResolution("/api/edge-search-params", {
        invokePath: "/api/edge-search-params?a=b&foo=bar",
        invocationQuery: { a: "b", foo: "bar" },
      }),
    );

    expect(edgeRouteRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          url: "http://localhost/rewrite-me?a=b&foo=bar",
        }),
      }),
    );
  });

  it("transports rewritten dynamic params to an Edge App Route", async () => {
    const edgeRouteRunner = vi.fn().mockResolvedValue({
      response: Response.json({ ok: true }),
      waitUntil: Promise.resolve(),
    });
    const dispatcher = makeTestDispatcher({
      handlerLoader: {
        load: vi.fn(),
        has: vi.fn().mockReturnValue(true),
        get: vi.fn().mockReturnValue({
          runtime: "edge",
          type: "APP_ROUTE",
          filePath: "/app/.next/server/edge/route.js",
        }),
      } as any,
      edgeRouteRunner,
    });

    await dispatcher.dispatch(
      mockReq("/dynamic-test/foo"),
      mockRes(),
      routeResolution("/dynamic/[slug]", { invokePath: "/dynamic/foo" }),
    );

    expect(edgeRouteRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          url: "http://localhost/dynamic-test/foo?nxtPslug=foo",
          page: { name: "/dynamic/[slug]", params: { slug: "foo" } },
        }),
      }),
    );
  });

  it("applies middleware-mutated request headers before invoking the handler", async () => {
    const handler = vi.fn();
    const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
    const handlerLoader = nodeHandlerLoader(handler);

    const dispatcher = makeTestDispatcher({
      handlerLoader,
      localHandlerInvoker,
    });

    const req = mockReq("/about", { cookie: "a=1", "x-remove-me": "gone" });
    const res = mockRes();

    // middlewareRequestHeaders is the FINAL set of request headers after
    // responseToMiddlewareResult processing — replaces req.headers entirely
    // to respect header deletions from x-middleware-override-headers.
    await dispatcher.dispatch(
      req,
      res,
      routeResolution("/about", {
        middlewareRequestHeaders: new Headers({
          cookie: "b=2",
          authorization: "Bearer token",
          "x-middleware-next": "1",
        }),
      }),
    );

    // Headers replaced entirely (not merged) — original cookie is gone
    expect(req.headers.cookie).toBe("b=2");
    expect(req.headers.authorization).toBe("Bearer token");
    expect(req.headers["x-remove-me"]).toBeUndefined();
    // x-middleware-* filtered out
    expect(req.headers["x-middleware-next"]).toBeUndefined();
    // host preserved from original request
    expect(req.headers.host).toBe("localhost");
    expect(localHandlerInvoker).toHaveBeenCalledWith(
      expect.objectContaining({
        req,
      }),
    );
  });

  describe("static asset serving", () => {
    let tmpDir: string;
    const origCwd = process.cwd;

    beforeEach(() => {
      tmpDir = path.join(os.tmpdir(), `dispatch-test-${Date.now()}`);
      mkdirSync(tmpDir, { recursive: true });
      process.cwd = () => tmpDir;
    });

    afterEach(() => {
      process.cwd = origCwd;
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it("prefers a prerendered custom 404 over the generic /_error handler", async () => {
      writeFileSync(path.join(tmpDir, "404.html"), '<main id="not-found">404 page</main>');
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const errorHandler = vi.fn();
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn(async (outputId: string) =>
            outputId === "/_error" ? errorHandler : vi.fn(),
          ),
          has: vi.fn((outputId: string) => outputId === "/about" || outputId === "/_error"),
          get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
        } as any,
        staticAssets: [staticAsset("/404", "404.html", { prerender: true })],
        localHandlerInvoker,
      });
      const req = mockReq("/about");
      const res = mockRes();

      await dispatcher.dispatch(req, res, routeResolution("/about"));
      await localHandlerInvoker.mock.calls[0]?.[0]?.render404(req, res);

      expect(res._status).toBe(404);
      expect(res._body).toContain("404 page");
      expect(errorHandler).not.toHaveBeenCalled();
    });

    it("serves a public static file (favicon.ico) from the manifest", async () => {
      writeFileSync(path.join(tmpDir, "favicon.ico"), "icon-data");

      const dispatcher = makeTestDispatcher({
        staticAssets: [
          {
            pathname: "/favicon.ico",
            filePath: "favicon.ico",
            cacheControl: "public, max-age=3600",
          },
        ],
      });

      const req = mockReq("/favicon.ico");
      const res = mockRes();
      await dispatcher.dispatch(req, res, routeResolution("/favicon.ico"));

      expect(res._status).toBe(200);
      expect(res._headers["content-type"]).toBe("image/x-icon");
      expect(res._headers["cache-control"]).toBe("public, max-age=3600");
      expect(res._ended).toBe(true);
    });

    it("ETag-revalidates a mutable static worker without returning its body again", async () => {
      writeFileSync(path.join(tmpDir, "sw.js"), "self.addEventListener('fetch', () => {})");
      const dispatcher = makeTestDispatcher({
        staticAssets: [staticAsset("/_next/static/service-worker/sw.js", "sw.js")],
      });
      const resolution = routeResolution("/_next/static/service-worker/sw.js");
      const first = mockRes();
      await dispatcher.dispatch(mockReq(resolution.matchedPathname), first, resolution);

      expect(first._status).toBe(200);
      expect(first._headers.etag).toMatch(/^".+"$/);
      expect(first._body).toContain("addEventListener");

      const revalidated = mockRes();
      await dispatcher.dispatch(
        mockReq(resolution.matchedPathname, { "if-none-match": first._headers.etag }),
        revalidated,
        resolution,
      );

      expect(revalidated._status).toBe(304);
      expect(revalidated._headers.etag).toBe(first._headers.etag);
      expect(revalidated._body).toBe("");
    });

    it("lets app-owned resolved headers override static asset defaults case-insensitively", async () => {
      writeFileSync(path.join(tmpDir, "cache-probe.txt"), "probe");
      const dispatcher = makeTestDispatcher({
        staticAssets: [
          {
            pathname: "/cache-probe.txt",
            filePath: "cache-probe.txt",
            cacheControl: "public, max-age=3600",
          },
        ],
      });
      const res = mockRes();

      await dispatcher.dispatch(
        mockReq("/cache-probe.txt"),
        res,
        routeResolution("/cache-probe.txt", {
          resolvedHeaders: new Headers({ "Cache-Control": "max-age=1234" }),
        }),
      );

      expect(res._headers["cache-control"]).toBe("max-age=1234");
      expect(
        Object.keys(res._headers).filter((name) => name.toLowerCase() === "cache-control"),
      ).toHaveLength(1);
    });

    it("serves an extensionless handler-less prerender as text/html (not octet-stream download)", async () => {
      // A pure-static index page (pages/index.js, no getStaticProps) is served
      // straight from the manifest with no per-asset content-type header. Its
      // pathname is extensionless ("/index"), so deriving the type from the
      // pathname yields application/octet-stream and the browser DOWNLOADS the
      // HTML. The type must come from the .html filePath instead.
      mkdirSync(path.join(tmpDir, ".next", "server", "pages"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, ".next", "server", "pages", "index.html"),
        "<!DOCTYPE html><html><body>home</body></html>",
      );

      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn(),
          has: vi.fn().mockReturnValue(false),
          get: vi.fn(),
        } as any,
        staticAssets: [
          {
            pathname: "/index",
            filePath: ".next/server/pages/index.html",
            cacheControl: "public, max-age=3600",
            prerender: true,
          },
        ],
      });

      const req = mockReq("/", { rsc: "1" });
      const res = mockRes();
      await dispatcher.dispatch(req, res, routeResolution("/index"));

      expect(res._status).toBe(200);
      expect(res._headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res._headers.vary).toBe(
        "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch",
      );
      expect(res._body).toContain("home");
    });

    it("serves a prerender fallback with adapter-provided headers", async () => {
      mkdirSync(path.join(tmpDir, ".next", "server", "app"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, ".next", "server", "app", "index.html"),
        "<html>prerendered</html>",
      );

      const dispatcher = makeTestDispatcher({
        staticAssets: [
          {
            pathname: "/",
            filePath: ".next/server/app/index.html",
            cacheControl: "public, max-age=3600",
            headers: {
              "content-type": "text/html; charset=utf-8",
              "x-nextjs-cache": "HIT",
            },
            status: 200,
          },
        ],
      });

      const req = mockReq("/");
      const res = mockRes();
      await dispatcher.dispatch(req, res, routeResolution("/"));

      expect(res._status).toBe(200);
      expect(res._headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res._headers["x-nextjs-cache"]).toBe("HIT");
      expect(res._ended).toBe(true);
    });

    it("derives opaque metadata artifact content types from their public pathname", async () => {
      writeFileSync(path.join(tmpDir, "sitemap.body"), "<urlset />");
      writeFileSync(path.join(tmpDir, "icon.body"), "png-bytes");
      const dispatcher = makeTestDispatcher({
        staticAssets: [
          staticAsset("/sitemap.xml", "sitemap.body"),
          staticAsset("/icon.png", "icon.body"),
        ],
      });

      const res = mockRes();
      await dispatcher.dispatch(mockReq("/sitemap.xml"), res, routeResolution("/sitemap.xml"));

      expect(res._status).toBe(200);
      expect(res._headers["content-type"]).toBe("application/xml");
      expect(res._body).toBe("<urlset />");

      const iconRes = mockRes();
      await dispatcher.dispatch(mockReq("/icon.png"), iconRes, routeResolution("/icon.png"));
      expect(iconRes._status).toBe(200);
      expect(iconRes._headers["content-type"]).toBe("image/png");
    });

    it("serves a fresh concrete ISR seed instead of its template handler", async () => {
      writeFileSync(path.join(tmpDir, "fr-1.html"), "<p>buildtime</p>");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const handlerLoader = nodeHandlerLoader(
        vi.fn(),
        (pathname: string) => pathname === "/[lang]/[slug]",
      );
      const dispatcher = makeTestDispatcher({
        handlerLoader: handlerLoader as any,
        outputIds: ["/[lang]/[slug]"],
        staticAssets: [staticAsset("/fr/1", "fr-1.html", { prerender: true, revalidate: 900 })],
        localHandlerInvoker,
      });

      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/fr/1"),
        res,
        routeResolution("/fr/1", { routeMatches: { lang: "fr", slug: "1" } }),
      );

      expect(res._body).toBe("<p>buildtime</p>");
      expect(localHandlerInvoker).not.toHaveBeenCalled();
    });

    // a seed Next marked `x-next-prelude-metadata: 0` lacks
    // metadata in its head, so an HTML-limited bot must reach the entrypoint (which forces a
    // complete render for it) while browsers keep the stored shell. The bot test is Next's own
    // shouldServeStreamingMetadata with the build's configured pattern.
    describe.each([
      ["the default bot list", undefined, "Discordbot", "MyBot"],
      ["a custom htmlLimitedBots", "MyBot", "MyBot/1.0", "Discordbot"],
    ])("an HTML-limited bot under %s", (_name, pattern, bot, notBot) => {
      const { shouldServeStreamingMetadata } = createRequire(import.meta.url)(
        "next/dist/server/lib/streaming-metadata",
      ) as { shouldServeStreamingMetadata: (ua: string, pattern?: string) => boolean };
      const isHtmlLimitedBot = (ua: string | undefined) =>
        typeof ua === "string" && !shouldServeStreamingMetadata(ua, pattern);

      function setup(marker: string | undefined) {
        writeFileSync(path.join(tmpDir, "meta-shell.html"), "<p>shell without head metadata</p>");
        const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
        const dispatcher = makeTestDispatcher({
          handlerLoader: nodeHandlerLoader(vi.fn(), (pathname: string) => pathname === "/meta"),
          staticAssets: [
            {
              pathname: "/meta",
              filePath: "meta-shell.html",
              cacheControl: "public, max-age=0, must-revalidate",
              prerender: true,
              revalidate: 900,
              ...(marker ? { headers: { "x-next-prelude-metadata": marker } } : {}),
            },
          ],
          localHandlerInvoker,
          isHtmlLimitedBot,
        });
        return { dispatcher, localHandlerInvoker };
      }
      const route = routeResolution("/meta");

      it("sends the bot to the entrypoint for a metadata-less shell", async () => {
        const { dispatcher, localHandlerInvoker } = setup("0");
        await dispatcher.dispatch(mockReq("/meta", { "user-agent": bot }), mockRes(), route);
        expect(localHandlerInvoker).toHaveBeenCalledOnce();
      });

      it("keeps serving the shell to anyone else", async () => {
        const { dispatcher, localHandlerInvoker } = setup("0");
        const res = mockRes();
        await dispatcher.dispatch(mockReq("/meta", { "user-agent": notBot }), res, route);
        expect(res._body).toBe("<p>shell without head metadata</p>");
        expect(localHandlerInvoker).not.toHaveBeenCalled();
      });

      it("serves a shell with complete metadata to the bot as well", async () => {
        const { dispatcher, localHandlerInvoker } = setup(undefined);
        const res = mockRes();
        await dispatcher.dispatch(mockReq("/meta", { "user-agent": bot }), res, route);
        expect(res._body).toBe("<p>shell without head metadata</p>");
        expect(localHandlerInvoker).not.toHaveBeenCalled();
      });
    });

    it("serves cached segment prefetches under wildcard htmlLimitedBots while bypassing metadata-less HTML shells", async () => {
      // Next 16.5 `metadata-streaming-cache-components-wildcard-bots`: with `htmlLimitedBots: /.*/`,
      // Next's adapter contract emits `.segment.rsc` prerenders with `bypassFor: undefined`,
      // `x-next-prelude-metadata` stripped, and `x-nextjs-postponed: 2`. Segment prefetches stay
      // served from the cached prerender (matching Vercel), while metadata-less HTML documents
      // still bypass to the handler for blocking metadata in `<head>`.
      mkdirSync(
        path.join(tmpDir, "dynamic-metadata", "partial.segments", "dynamic-metadata", "partial"),
        {
          recursive: true,
        },
      );
      writeFileSync(
        path.join(tmpDir, "dynamic-metadata", "partial.html"),
        "<html><head></head><body>shell</body></html>",
      );
      writeFileSync(
        path.join(
          tmpDir,
          "dynamic-metadata",
          "partial.segments",
          "dynamic-metadata",
          "partial",
          "__PAGE__.segment.rsc",
        ),
        "seeded-partial-segment",
      );
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(
          vi.fn(),
          (pathname: string) => pathname === "/dynamic-metadata/partial",
        ),
        staticAssets: [
          staticAsset("/dynamic-metadata/partial", "dynamic-metadata/partial.html", {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "x-next-prelude-metadata": "0",
            },
            prerender: true,
            ppr: true,
          }),
          staticAsset(
            "/dynamic-metadata/partial.segments/dynamic-metadata/partial/__PAGE__.segment.rsc",
            "dynamic-metadata/partial.segments/dynamic-metadata/partial/__PAGE__.segment.rsc",
            {
              headers: {
                "content-type": "text/x-component",
                "x-nextjs-postponed": "2",
                "x-nextjs-prerender": "1",
              },
              prerender: true,
            },
          ),
        ],
        localHandlerInvoker,
        isHtmlLimitedBot: () => true,
        rscConfig: {
          header: "rsc",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: ".segments",
          prefetchSegmentSuffix: ".segment.rsc",
        },
      });
      const browserUa =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0";

      const segRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/dynamic-metadata/partial?_rsc=abc", {
          "user-agent": browserUa,
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/dynamic-metadata/partial/__PAGE__",
        }),
        segRes,
        routeResolution(
          "/dynamic-metadata/partial.segments/dynamic-metadata/partial/__PAGE__.segment.rsc",
        ),
      );
      expect(segRes._status).toBe(200);
      expect(segRes._body).toBe("seeded-partial-segment");
      expect(segRes._headers["x-nextjs-postponed"]).toBe("2");
      expect(segRes._headers["x-next-prelude-metadata"]).toBeUndefined();
      expect(localHandlerInvoker).not.toHaveBeenCalled();

      // Document requests still bypass the metadata-less shell so blocking metadata lands in <head>.
      await dispatcher.dispatch(
        mockReq("/dynamic-metadata/partial", { "user-agent": browserUa }),
        mockRes(),
        routeResolution("/dynamic-metadata/partial"),
      );
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    // Next 16.5 e2e use-cache-route-handler-only: non-minimal, an OPTIONS request read the
    // prerendered route handler's stored GET entry (200) and its regeneration stored the
    // auto-implemented 204 as the route's entry, so the next GET answered 204. Only GET/HEAD
    // may take the cache-owning non-minimal rung; other methods run the handler minimal.
    it.each([
      ["OPTIONS", true],
      ["POST", true],
      ["GET", false],
      ["HEAD", false],
    ])(
      "invokes a prerendered route handler for %s with minimalMode %s",
      async (method, minimal) => {
        const calls: { minimalMode?: boolean }[] = [];
        const dispatcher = makeTestDispatcher({
          handlerLoader: {
            load: vi.fn().mockResolvedValue(vi.fn()),
            has: vi.fn((pathname: string) => pathname === "/options-route"),
            get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_ROUTE" }),
          } as any,
          emulatePlatformCache: true,
          staticAssets: [
            staticAsset("/options-route", "options-route.body", {
              prerender: true,
              revalidate: 900,
            }),
          ],
          localHandlerInvoker: (async (args: { minimalMode?: boolean }) => {
            calls.push(args);
          }) as any,
        });
        const req = mockReq("/options-route");
        req.method = method;
        await dispatcher.dispatch(req, mockRes(), routeResolution("/options-route"));
        expect(calls).toHaveLength(1);
        expect(calls[0]!.minimalMode).toBe(minimal);
      },
    );

    it("prepends the build-time PPR shell to a document resume", async () => {
      writeFileSync(path.join(tmpDir, "ppr-shell.html"), "<html><body><p>shell</p>");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(),
        localHandlerInvoker,
        pprRoutes: {
          "/dashboard": {
            postponedState: "postponed-state",
            fallbackFilePath: "ppr-shell.html",
            initialHeaders: { "content-type": "text/html; charset=utf-8" },
            initialStatus: 200,
          },
        },
      });

      await dispatcher.dispatch(mockReq("/dashboard"), mockRes(), routeResolution("/dashboard"));

      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.objectContaining({
          responsePrefix: {
            filePath: path.join(tmpDir, "ppr-shell.html"),
            headers: { "content-type": "text/html; charset=utf-8" },
            status: 200,
          },
        }),
      );
    });

    it("deduplicates PPR shell and resume headers case-insensitively", async () => {
      writeFileSync(path.join(tmpDir, "cached-shell.html"), "<!DOCTYPE html><p>shell</p>");
      const handler = vi.fn((_req: IncomingMessage, innerRes: ServerResponse) => {
        innerRes.writeHead(200, { link: "</resume.css>; rel=preload; as=style" });
        innerRes.end("<script>resume()</script>");
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(handler),
        pprRoutes: {
          "/dashboard": {
            postponedState: "postponed-state",
            fallbackFilePath: "cached-shell.html",
            initialHeaders: { Link: "</shell.css>; rel=preload; as=style" },
          },
        },
      });

      const res = mockRes();
      await dispatcher.dispatch(mockReq("/dashboard"), res, routeResolution("/dashboard"));

      expect(res._headers).toMatchObject({ link: "</resume.css>; rel=preload; as=style" });
      expect(
        Object.keys(res._headers).filter((name) => name.toLowerCase() === "link"),
      ).toHaveLength(1);
    });

    it("prefers a specialized PPR shell over the executable handler template", async () => {
      writeFileSync(path.join(tmpDir, "generic.html"), "generic-shell");
      writeFileSync(path.join(tmpDir, "en.html"), "en-shell");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const handlerLoader = nodeHandlerLoader(
        vi.fn(),
        (pathname: string) => pathname === "/[lang]/[slug]",
      );
      const dispatcher = makeTestDispatcher({
        handlerLoader: handlerLoader as any,
        outputIds: ["/[lang]/[slug]"],
        localHandlerInvoker,
        pprRoutes: {
          "/[lang]/[slug]": {
            postponedState: "generic-state",
            fallbackFilePath: "generic.html",
          },
          "/en/[slug]": {
            postponedState: "en-state",
            fallbackFilePath: "en.html",
            chainHeaders: { "next-resume": "1" },
          },
        },
      });

      const req = mockReq("/en/post");
      await dispatcher.dispatch(
        req,
        mockRes(),
        routeResolution("/en/[slug]", { routeMatches: { lang: "en", slug: "post" } }),
      );

      expect(handlerLoader.load).toHaveBeenCalledWith("/[lang]/[slug]");
      expect((req as any)[Symbol.for("NextInternalRequestMeta")].postponed).toBe("en-state");
      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.objectContaining({
          responsePrefix: expect.objectContaining({ filePath: path.join(tmpDir, "en.html") }),
          invocationHeaders: { "next-resume": "1" },
        }),
      );
    });

    it("does not reuse a template PPR shell for a concrete non-PPR prerender", async () => {
      writeFileSync(path.join(tmpDir, "generic.html"), "generic-shell");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (pathname: string) => pathname === "/[slug]"),
        outputIds: ["/[slug]"],
        staticAssets: [staticAsset("/blocking", "blocking.html", { prerender: true })],
        localHandlerInvoker,
        entrypointOwnsPprShell: true,
        pprRoutes: {
          "/[slug]": {
            postponedState: "generic-state",
            fallbackFilePath: "generic.html",
          },
        },
      });

      const req = mockReq("/blocking");
      await dispatcher.dispatch(
        req,
        mockRes(),
        routeResolution("/blocking", { routeMatches: { slug: "blocking" } }),
      );

      expect((req as any)[Symbol.for("NextInternalRequestMeta")]?.postponed).toBeUndefined();
      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.not.objectContaining({ responsePrefix: expect.anything() }),
      );
    });

    it("lets the E2E filesystem stand-in own only build-emitted PPR handlers", async () => {
      writeFileSync(path.join(tmpDir, "generic.html"), "generic-shell");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(),
        localHandlerInvoker,
        entrypointOwnsPprShell: true,
        pprRoutes: {
          "/[slug]": {
            postponedState: "generic-state",
            fallbackFilePath: "generic.html",
          },
        },
      });

      await dispatcher.dispatch(
        mockReq("/novel"),
        mockRes(),
        routeResolution("/[slug]", { routeMatches: { slug: "novel" } }),
      );

      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.objectContaining({ minimalMode: false }),
      );
    });

    it("keeps E2E handlers without a build-emitted PPR artifact in minimal mode", async () => {
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(),
        localHandlerInvoker,
        entrypointOwnsPprShell: true,
        pprRoutes: {},
      });

      await dispatcher.dispatch(
        mockReq("/blocking"),
        mockRes(),
        routeResolution("/[slug]", { routeMatches: { slug: "blocking" } }),
      );

      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.objectContaining({ minimalMode: true }),
      );
    });

    it("does not prepend an HTML PPR shell to an RSC resume", async () => {
      writeFileSync(path.join(tmpDir, "ppr-shell.html"), "<html><body><p>shell</p>");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(),
        localHandlerInvoker,
        pprRoutes: {
          "/dashboard": {
            postponedState: "postponed-state",
            fallbackFilePath: "ppr-shell.html",
          },
        },
      });

      await dispatcher.dispatch(
        mockReq("/dashboard", { rsc: "1" }),
        mockRes(),
        routeResolution("/dashboard"),
      );

      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.not.objectContaining({ responsePrefix: expect.anything() }),
      );
    });

    it("serves a seeded segment-prefetch entry even when its parent page has a handler", async () => {
      mkdirSync(path.join(tmpDir, "index.segments"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, "index.segments", "__PAGE__.segment.rsc"),
        "seeded-segment-rsc",
      );
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (pathname: string) => pathname === "/"),
        staticAssets: [
          staticAsset(
            "/index.segments/__PAGE__.segment.rsc",
            "index.segments/__PAGE__.segment.rsc",
            { headers: { "content-type": "text/x-component" }, prerender: true },
          ),
        ],
        localHandlerInvoker,
        rscConfig: {
          header: "rsc",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: ".segments",
          prefetchSegmentSuffix: ".segment.rsc",
        },
      });
      const res = mockRes();

      await dispatcher.dispatch(
        mockReq("/?_rsc=abc", {
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/__PAGE__",
        }),
        res,
        routeResolution("/index.segments/__PAGE__.segment.rsc"),
      );

      expect(res._status).toBe(200);
      expect(res._body).toBe("seeded-segment-rsc");
      expect(localHandlerInvoker).not.toHaveBeenCalled();
    });

    it("never answers a verified draft navigation from a seeded RSC variant (L6)", async () => {
      // A draft client navigation must render the draft; the seeded variant is PUBLISHED data.
      const previous = process.env.__NEXT_PREVIEW_MODE_ID;
      process.env.__NEXT_PREVIEW_MODE_ID = "preview-id-l6";
      try {
        mkdirSync(path.join(tmpDir, "index.segments"), { recursive: true });
        writeFileSync(
          path.join(tmpDir, "index.segments", "__PAGE__.segment.rsc"),
          "published-segment-rsc",
        );
        const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
        const dispatcher = makeTestDispatcher({
          handlerLoader: nodeHandlerLoader(vi.fn(), (pathname: string) => pathname === "/"),
          staticAssets: [
            staticAsset(
              "/index.segments/__PAGE__.segment.rsc",
              "index.segments/__PAGE__.segment.rsc",
              { headers: { "content-type": "text/x-component" }, prerender: true },
            ),
          ],
          localHandlerInvoker,
          rscConfig: {
            header: "rsc",
            suffix: ".rsc",
            prefetchSegmentHeader: "next-router-segment-prefetch",
            prefetchSegmentDirSuffix: ".segments",
            prefetchSegmentSuffix: ".segment.rsc",
          },
        });
        const resolution = routeResolution("/index.segments/__PAGE__.segment.rsc") as const;
        const rscHeaders = {
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/__PAGE__",
        };

        const draft = mockRes();
        await dispatcher.dispatch(
          mockReq("/?_rsc=abc", { ...rscHeaders, cookie: "__prerender_bypass=preview-id-l6" }),
          draft,
          resolution,
        );
        expect(draft._body).not.toBe("published-segment-rsc");
        expect(localHandlerInvoker).toHaveBeenCalledOnce();

        // A forged bypass cookie is not draft mode: it still gets the seeded entry.
        const forged = mockRes();
        await dispatcher.dispatch(
          mockReq("/?_rsc=abc", { ...rscHeaders, cookie: "__prerender_bypass=forged" }),
          forged,
          resolution,
        );
        expect(forged._body).toBe("published-segment-rsc");
        expect(localHandlerInvoker).toHaveBeenCalledOnce();
      } finally {
        if (previous === undefined) delete process.env.__NEXT_PREVIEW_MODE_ID;
        else process.env.__NEXT_PREVIEW_MODE_ID = previous;
      }
    });

    it("never answers a verified draft non-segment .rsc navigation from Valkey or a seeded variant (L6 / M2)", async () => {
      // pin the non-segment `.rsc` navigation path with Valkey wired (M2). A verified
      // draft cookie or on-demand revalidation header must never read or serve published flight
      // data from Valkey or the build `.rsc`; a forged cookie still takes the published Valkey
      // fast path without invoking the handler.
      const previous = process.env.__NEXT_PREVIEW_MODE_ID;
      process.env.__NEXT_PREVIEW_MODE_ID = "preview-id-l6-valkey";
      try {
        mkdirSync(path.join(tmpDir, "blog"), { recursive: true });
        writeFileSync(path.join(tmpDir, "blog", "first.rsc"), "published-build-rsc");
        const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
        const read = vi.fn(async (key: string) =>
          key === "/blog/first"
            ? {
                value: {
                  kind: "APP_PAGE",
                  html: "<p>published</p>",
                  rscData: Buffer.from("published-valkey-rsc"),
                  headers: { "x-nextjs-stale-time": "30" },
                },
              }
            : null,
        );
        const dispatcher = makeTestDispatcher({
          handlerLoader: nodeHandlerLoader(
            vi.fn(),
            (pathname: string) => pathname === "/blog/[slug]",
          ),
          staticAssets: [
            staticAsset("/blog/first.rsc", "blog/first.rsc", {
              headers: { "content-type": "text/x-component" },
              prerender: true,
            }),
          ],
          localHandlerInvoker,
          outputIds: ["/blog/[slug]"],
          incrementalCacheShared: true,
          platformCache: {
            read,
            readStored: vi.fn().mockResolvedValue(null),
          } as any,
          rscConfig: { header: "rsc", suffix: ".rsc" },
        });
        const resolution = routeResolution("/blog/first.rsc", {
          routeMatches: { slug: "first" },
        }) as const;

        // Verified draft cookie bypasses both Valkey and the build `.rsc` seed.
        const draft = mockRes();
        await dispatcher.dispatch(
          mockReq("/blog/first?_rsc=abc", {
            rsc: "1",
            cookie: "__prerender_bypass=preview-id-l6-valkey",
          }),
          draft,
          resolution,
        );
        expect(draft._body).not.toBe("published-valkey-rsc");
        expect(draft._body).not.toBe("published-build-rsc");
        expect(read).not.toHaveBeenCalled();
        expect(localHandlerInvoker).toHaveBeenCalledTimes(1);

        // Verified on-demand revalidation header also bypasses the published variant.
        const reval = mockRes();
        await dispatcher.dispatch(
          mockReq("/blog/first?_rsc=abc", {
            rsc: "1",
            "x-prerender-revalidate": "preview-id-l6-valkey",
          }),
          reval,
          resolution,
        );
        expect(reval._body).not.toBe("published-valkey-rsc");
        expect(reval._body).not.toBe("published-build-rsc");
        expect(read).not.toHaveBeenCalled();
        expect(localHandlerInvoker).toHaveBeenCalledTimes(2);

        // A forged bypass cookie is not draft mode: it gets the published Valkey M2 entry.
        const forged = mockRes();
        await dispatcher.dispatch(
          mockReq("/blog/first?_rsc=abc", {
            rsc: "1",
            cookie: "__prerender_bypass=forged",
          }),
          forged,
          resolution,
        );
        expect(forged._body).toBe("published-valkey-rsc");
        expect(read).toHaveBeenCalledTimes(1);
        expect(localHandlerInvoker).toHaveBeenCalledTimes(2);
      } finally {
        if (previous === undefined) delete process.env.__NEXT_PREVIEW_MODE_ID;
        else process.env.__NEXT_PREVIEW_MODE_ID = previous;
      }
    });

    it("schedules an E2E filesystem shell fill after serving a seeded segment prefetch", async () => {
      mkdirSync(path.join(tmpDir, "index.segments"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, "index.segments", "__PAGE__.segment.rsc"),
        "seeded-segment-rsc",
      );
      let scopeDepth = 0;
      const prepareUseCache = vi.fn(async () => <T>(callback: () => T): T => {
        scopeDepth++;
        const result = callback();
        if (result instanceof Promise) {
          return result.finally(() => {
            scopeDepth--;
          }) as T;
        }
        scopeDepth--;
        return result;
      });
      const localHandlerInvoker = vi.fn(async () => {
        expect(scopeDepth).toBeGreaterThan(0);
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn(async () => {
            expect(scopeDepth).toBeGreaterThan(0);
            return vi.fn();
          }),
          has: vi.fn((pathname: string) => pathname === "/"),
          get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
        } as any,
        staticAssets: [
          staticAsset(
            "/index.segments/__PAGE__.segment.rsc",
            "index.segments/__PAGE__.segment.rsc",
            { headers: { "content-type": "text/x-component" }, prerender: true },
          ),
        ],
        prepareUseCache,
        localHandlerInvoker,
        entrypointOwnsPprShell: true,
        rscConfig: {
          header: "rsc",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: ".segments",
          prefetchSegmentSuffix: ".segment.rsc",
        },
      });

      await dispatcher.dispatch(
        mockReq("/?_rsc=abc", {
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/__PAGE__",
        }),
        mockRes(),
        routeResolution("/index.segments/__PAGE__.segment.rsc"),
      );

      await vi.waitFor(() => expect(localHandlerInvoker).toHaveBeenCalledOnce());
      expect(prepareUseCache).toHaveBeenCalledTimes(1);
      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.objectContaining({
          discardResponse: true,
          req: expect.objectContaining({
            method: "GET",
            headers: expect.not.objectContaining({
              rsc: expect.anything(),
              "next-router-prefetch": expect.anything(),
              "next-router-segment-prefetch": expect.anything(),
            }),
          }),
        }),
      );
    });

    // #42 (partial-fallback-shell-upgrade "segment prefetch triggers background shell
    // upgrade"): in production, segment prefetches are served straight from the build seed
    // and NEVER invoke the entrypoint — so the entrypoint's own fallback-upgrade scheduling
    // (app-page-runtime.ts:1276-1330, gated !isMinimalMode) has no trigger, and the more
    // specific shell is never materialized. The E2E-gated fill above shows the intended
    // shape; production fires the same detached non-minimal document render whenever the
    // SHARED classic handler is registered (its writes land in Valkey via Next's own
    // machinery), deduped per URL by a cooldown so prefetch bursts don't fan out renders.
    it("schedules a production shell fill (shared platform cache) after a seeded segment prefetch, once per URL", async () => {
      mkdirSync(path.join(tmpDir, "index.segments"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, "index.segments", "__PAGE__.segment.rsc"),
        "seeded-segment-rsc",
      );
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (pathname: string) => pathname === "/"),
        staticAssets: [
          staticAsset(
            "/index.segments/__PAGE__.segment.rsc",
            "index.segments/__PAGE__.segment.rsc",
            { headers: { "content-type": "text/x-component" }, prerender: true },
          ),
        ],
        localHandlerInvoker,
        incrementalCacheShared: true,
        platformCache: {
          read: vi.fn().mockResolvedValue(null),
          readStored: vi.fn().mockResolvedValue(null),
        } as any,
        rscConfig: {
          header: "rsc",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: ".segments",
          prefetchSegmentSuffix: ".segment.rsc",
        },
      });

      const doPrefetch = () =>
        dispatcher.dispatch(
          mockReq("/?_rsc=abc", {
            rsc: "1",
            "next-router-prefetch": "1",
            "next-router-segment-prefetch": "/__PAGE__",
          }),
          mockRes(),
          routeResolution("/index.segments/__PAGE__.segment.rsc"),
        );

      await doPrefetch();
      await vi.waitFor(() => expect(localHandlerInvoker).toHaveBeenCalledOnce());
      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.objectContaining({
          discardResponse: true,
          req: expect.objectContaining({
            method: "GET",
            headers: expect.not.objectContaining({
              rsc: expect.anything(),
              "next-router-prefetch": expect.anything(),
              "next-router-segment-prefetch": expect.anything(),
            }),
          }),
        }),
      );

      // Cooldown: a second prefetch of the same URL inside the window schedules NOTHING —
      // production prefetch traffic must not fan out one document render per prefetch.
      await doPrefetch();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    it("does NOT schedule a production shell fill without the shared classic handler", async () => {
      // Without the registered Valkey classic handler the background render's writes land
      // in the pod's ephemeral filesystem cache — useless cross-replica, so don't render.
      mkdirSync(path.join(tmpDir, "index.segments"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, "index.segments", "__PAGE__.segment.rsc"),
        "seeded-segment-rsc",
      );
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (pathname: string) => pathname === "/"),
        staticAssets: [
          staticAsset(
            "/index.segments/__PAGE__.segment.rsc",
            "index.segments/__PAGE__.segment.rsc",
            { headers: { "content-type": "text/x-component" }, prerender: true },
          ),
        ],
        localHandlerInvoker,
        rscConfig: {
          header: "rsc",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: ".segments",
          prefetchSegmentSuffix: ".segment.rsc",
        },
      });

      await dispatcher.dispatch(
        mockReq("/?_rsc=abc", {
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/__PAGE__",
        }),
        mockRes(),
        routeResolution("/index.segments/__PAGE__.segment.rsc"),
      );

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(localHandlerInvoker).not.toHaveBeenCalled();
    });

    it("a STORED materialized entry's segmentData supersedes the seeded segment file", async () => {
      // rdc run 12 (2026-08-04): after the background revalidation finally landed, the
      // suite still failed at the PREFETCH step — segment prefetches are served by this
      // static-asset fast path straight from the BUILD file, so a regenerated page kept
      // serving its build-era segment bytes forever. The stored-supersedes-seed rung
      // (documents, #2299) applies here too: a materialized entry's segmentData is the
      // CURRENT content, exactly how next start keeps segment prefetches consistent.
      mkdirSync(path.join(tmpDir, "index.segments"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, "index.segments", "__PAGE__.segment.rsc"),
        "build-era-segment",
      );
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (pathname: string) => pathname === "/"),
        staticAssets: [
          staticAsset(
            "/index.segments/__PAGE__.segment.rsc",
            "index.segments/__PAGE__.segment.rsc",
            { headers: { "content-type": "text/x-component" }, prerender: true },
          ),
        ],
        localHandlerInvoker,
        incrementalCacheShared: true,
        platformCache: {
          read: vi.fn().mockResolvedValue(null),
          readStored: vi.fn().mockResolvedValue({
            lastModified: Date.now(),
            value: {
              kind: "APP_PAGE",
              html: "<html>materialized</html>",
              postponed: "token",
              headers: {},
              status: 200,
              segmentData: new Map([["/__PAGE__", Buffer.from("materialized-segment")]]),
            },
          }),
        } as any,
        rscConfig: {
          header: "rsc",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: ".segments",
          prefetchSegmentSuffix: ".segment.rsc",
        },
      });
      const res = mockRes();

      await dispatcher.dispatch(
        mockReq("/?_rsc=abc", {
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/__PAGE__",
        }),
        res,
        routeResolution("/index.segments/__PAGE__.segment.rsc"),
      );

      expect(res._status).toBe(200);
      expect(res._body).toBe("materialized-segment");
      expect(res._headers["x-nextjs-postponed"]).toBe("2");
    });

    it("a STORED entry WITHOUT the requested segment falls back to the seeded file", async () => {
      mkdirSync(path.join(tmpDir, "index.segments"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, "index.segments", "__PAGE__.segment.rsc"),
        "build-era-segment",
      );
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (pathname: string) => pathname === "/"),
        staticAssets: [
          staticAsset(
            "/index.segments/__PAGE__.segment.rsc",
            "index.segments/__PAGE__.segment.rsc",
            { headers: { "content-type": "text/x-component" }, prerender: true },
          ),
        ],
        localHandlerInvoker: vi.fn().mockResolvedValue(undefined),
        incrementalCacheShared: true,
        platformCache: {
          read: vi.fn().mockResolvedValue(null),
          readStored: vi.fn().mockResolvedValue(null),
        } as any,
        rscConfig: {
          header: "rsc",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: ".segments",
          prefetchSegmentSuffix: ".segment.rsc",
        },
      });
      const res = mockRes();

      await dispatcher.dispatch(
        mockReq("/?_rsc=abc", {
          rsc: "1",
          "next-router-prefetch": "1",
          "next-router-segment-prefetch": "/__PAGE__",
        }),
        res,
        routeResolution("/index.segments/__PAGE__.segment.rsc"),
      );

      expect(res._status).toBe(200);
      expect(res._body).toBe("build-era-segment");
    });

    it("serves a seeded concrete RSC entry when execution maps to a dynamic parent handler", async () => {
      mkdirSync(path.join(tmpDir, "blog"), { recursive: true });
      writeFileSync(path.join(tmpDir, "blog", "first.rsc"), "seeded-concrete-rsc");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(
          vi.fn(),
          (pathname: string) => pathname === "/blog/[slug]",
        ),
        staticAssets: [
          staticAsset("/blog/first.rsc", "blog/first.rsc", {
            headers: { "content-type": "text/x-component" },
            prerender: true,
          }),
        ],
        localHandlerInvoker,
        outputIds: ["/blog/[slug]"],
        rscConfig: { header: "rsc", suffix: ".rsc" },
      });
      const res = mockRes();

      await dispatcher.dispatch(
        mockReq("/blog/first?_rsc=abc", { rsc: "1" }),
        res,
        routeResolution("/blog/first.rsc", { routeMatches: { slug: "first" } }),
      );

      expect(res._status).toBe(200);
      expect(res._body).toBe("seeded-concrete-rsc");
      expect(localHandlerInvoker).not.toHaveBeenCalled();
    });

    it("renders an RSC navigation once its build-static page regenerated partial", async () => {
      // static-to-partial-rsc: revalidatePath turned a fully static page partial. Next's
      // filesystem cache rewrote `.meta` with postponed state and keeps no rscData for it, so
      // the build `.rsc` beside it is stale and the entrypoint must render the request.
      mkdirSync(path.join(tmpDir, "blog"), { recursive: true });
      writeFileSync(path.join(tmpDir, "blog", "first.rsc"), "build-era-rsc");
      writeFileSync(path.join(tmpDir, "blog", "first.meta"), JSON.stringify({ status: 200 }));
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(
          vi.fn(),
          (pathname: string) => pathname === "/blog/[slug]",
        ),
        staticAssets: [
          staticAsset("/blog/first.rsc", "blog/first.rsc", {
            headers: { "content-type": "text/x-component" },
            prerender: true,
          }),
        ],
        localHandlerInvoker,
        outputIds: ["/blog/[slug]"],
        entrypointOwnsPprShell: true,
        rscConfig: { header: "rsc", suffix: ".rsc" },
      });
      const navigate = async () => {
        const res = mockRes();
        await dispatcher.dispatch(
          mockReq("/blog/first?_rsc=abc", { rsc: "1" }),
          res,
          routeResolution("/blog/first.rsc", { routeMatches: { slug: "first" } }),
        );
        return res;
      };

      expect((await navigate())._body).toBe("build-era-rsc");
      expect(localHandlerInvoker).not.toHaveBeenCalled();

      writeFileSync(
        path.join(tmpDir, "blog", "first.meta"),
        JSON.stringify({ status: 200, postponed: "state" }),
      );
      await navigate();
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    it("follows the current cache entry for an RSC navigation under a shared cache", async () => {
      // The build `.rsc` is current only while the page's entry (stored regeneration, else the
      // build seed) is fresh. read() applies tag expiry to both; null means revalidatePath made
      // the build file stale (review M2), so the entrypoint must regenerate.
      mkdirSync(path.join(tmpDir, "blog"), { recursive: true });
      writeFileSync(path.join(tmpDir, "blog", "first.rsc"), "build-era-rsc");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      let current: unknown = {
        value: {
          kind: "APP_PAGE",
          html: "<p/>",
          rscData: Buffer.from("seed-rsc"),
          headers: { "x-nextjs-stale-time": "30", "x-next-cache-tags": "_N_T_/blog/first" },
        },
      };
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(
          vi.fn(),
          (pathname: string) => pathname === "/blog/[slug]",
        ),
        staticAssets: [
          staticAsset("/blog/first.rsc", "blog/first.rsc", {
            headers: { "content-type": "text/x-component" },
            prerender: true,
          }),
        ],
        localHandlerInvoker,
        outputIds: ["/blog/[slug]"],
        incrementalCacheShared: true,
        platformCache: {
          read: vi.fn(async (key: string) => (key === "/blog/first" ? current : null)),
          readStored: vi.fn().mockResolvedValue(null),
        } as any,
        rscConfig: { header: "x-flight", suffix: ".rsc" },
      });
      const navigate = async () => {
        const res = mockRes();
        await dispatcher.dispatch(
          mockReq("/blog/first?_rsc=abc", { "x-flight": "1" }),
          res,
          routeResolution("/blog/first.rsc", { routeMatches: { slug: "first" } }),
        );
        return res;
      };

      const seeded = await navigate();
      expect(seeded._body).toBe("seed-rsc");
      // The entry's headers survive (the client's cache lifetime), tags never leave the pool,
      // and the Vary names the configured RSC header.
      expect(seeded._headers["x-nextjs-stale-time"]).toBe("30");
      expect(seeded._headers["x-next-cache-tags"]).toBeUndefined();
      expect(String(seeded._headers.vary)).toMatch(/^x-flight, next-router-state-tree/);
      expect(localHandlerInvoker).not.toHaveBeenCalled();

      current = {
        value: { kind: "APP_PAGE", html: "<p/>", rscData: Buffer.from("regenerated-rsc") },
      };
      expect((await navigate())._body).toBe("regenerated-rsc");
      expect(localHandlerInvoker).not.toHaveBeenCalled();

      current = null; // tag-expired seed and no newer store
      await navigate();
      expect(localHandlerInvoker).toHaveBeenCalledTimes(1);

      current = { value: { kind: "APP_PAGE", html: "<p/>", postponed: "state" } };
      await navigate();
      expect(localHandlerInvoker).toHaveBeenCalledTimes(2);
    });

    it("lets the entrypoint answer a concrete prefetch of a template fallback segment", async () => {
      // prefetch-fallback-static / app-shell-root-params: the template's build segments are
      // only the generic fallback; Next's cache owns the upgraded concrete page and any
      // root-param shell, so a concrete request must reach the entrypoint.
      mkdirSync(path.join(tmpDir, "p", "[slug].segments"), { recursive: true });
      writeFileSync(path.join(tmpDir, "p", "[slug].segments", "__PAGE__.segment.rsc"), "fallback");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      // The harness also fires a detached shell-fill render (discardResponse); only the
      // foreground invocations answer the request.
      const foregroundCalls = () =>
        localHandlerInvoker.mock.calls.filter(([args]) => !args.discardResponse).length;
      const make = (over: Record<string, unknown>) =>
        makeTestDispatcher({
          handlerLoader: nodeHandlerLoader(vi.fn(), (pathname: string) => pathname === "/p/[slug]"),
          staticAssets: [
            staticAsset(
              "/p/[slug].segments/__PAGE__.segment.rsc",
              "p/[slug].segments/__PAGE__.segment.rsc",
              { headers: { "content-type": "text/x-component" }, prerender: true },
            ),
          ],
          localHandlerInvoker,
          outputIds: ["/p/[slug]"],
          rscConfig: {
            header: "rsc",
            suffix: ".rsc",
            prefetchSegmentHeader: "next-router-segment-prefetch",
            prefetchSegmentDirSuffix: ".segments",
            prefetchSegmentSuffix: ".segment.rsc",
          },
          ...over,
        });
      const prefetch = async (dispatcher: ReturnType<typeof make>, url: string) => {
        const res = mockRes();
        await dispatcher.dispatch(
          mockReq(`${url}?_rsc=abc`, {
            rsc: "1",
            "next-router-prefetch": "1",
            "next-router-segment-prefetch": "/__PAGE__",
          }),
          res,
          routeResolution("/p/[slug].segments/__PAGE__.segment.rsc", {
            routeMatches: { slug: "fresh" },
          }),
        );
        return res;
      };

      // No shared cache: nothing newer than the build fallback can exist.
      expect((await prefetch(make({}), "/p/fresh"))._body).toBe("fallback");
      expect(foregroundCalls()).toBe(0);
      // The template's own pathname still reads its file.
      expect((await prefetch(make({ entrypointOwnsPprShell: true }), "/p/[slug]"))._body).toBe(
        "fallback",
      );
      expect(foregroundCalls()).toBe(0);

      const detachedBefore = localHandlerInvoker.mock.calls.length - foregroundCalls();
      await prefetch(make({ entrypointOwnsPprShell: true }), "/p/fresh");
      expect(foregroundCalls()).toBe(1);
      // The entrypoint schedules the upgrade itself; a detached shell-fill render of the same
      // URL would join it and make this static prefetch wait for the concrete page.
      expect(localHandlerInvoker.mock.calls.length - foregroundCalls()).toBe(detachedBefore);
      await prefetch(
        make({
          incrementalCacheShared: true,
          platformCache: {
            read: vi.fn().mockResolvedValue(null),
            readStored: vi.fn().mockResolvedValue(null),
          },
        }),
        "/p/fresh",
      );
      expect(foregroundCalls()).toBe(2);
    });

    it("lets an open shell beneath a closed source route decide its own fallback mode", async () => {
      // Next 16.5 `unstable_paramMatching`: the source route is closed (`fallback: false`) while
      // more specific shells beneath it stay open. The entrypoint's PrerenderManifestMatcher
      // takes the FIRST matching entry of the handler's own group; only that one may 404.
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const template = "/[lang]/catalog/[top]/items/[bottom]";
      const sourceRegex = /^\/([^/]+?)\/catalog\/([^/]+?)\/items\/([^/]+?)(?:\/)?$/;
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (p: string) => p === template),
        localHandlerInvoker,
        strictDynamicRoutes: [{ pageRegex: sourceRegex }],
        prerenderDynamicRoutes: [
          {
            sourceRoute: template,
            pageRegex: /^\/en\/catalog\/t1\/items\/([^/]+?)(?:\/)?$/,
            strict: false,
          },
          {
            sourceRoute: template,
            pageRegex: /^\/en\/catalog\/([^/]+?)\/items\/([^/]+?)(?:\/)?$/,
            strict: false,
          },
          { sourceRoute: template, pageRegex: sourceRegex, strict: true },
        ],
        prerenderedPaths: new Set(["/en/catalog/t1/items/b1"]),
        buildIdForData: "test123",
      });
      const dispatchTo = async (url: string) => {
        const res = mockRes();
        await dispatcher.dispatch(mockReq(url), res, routeResolution(template));
        return res;
      };

      expect((await dispatchTo("/en/catalog/t1/items/novel-bottom"))._status).not.toBe(404);
      expect((await dispatchTo("/en/catalog/novel-top/items/novel-bottom"))._status).not.toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledTimes(2);
      // Only the closed source entry matches an unlisted language.
      expect((await dispatchTo("/fr/catalog/t1/items/b1"))._status).toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledTimes(2);
    });

    it("keeps a closed route closed for RSC navigations and prefetches via its .rsc output", async () => {
      // Next 16.5 emits `/blog/[slug].rsc` as a separate output and routing sends client
      // navigations and prefetches there. Looking that id up found no prerender group, skipped
      // the guard, and the minimal render answered `/blog/nope` 200 (review H1).
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const regex = /^\/blog\/([^/]+?)(?:\/)?$/;
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue(vi.fn()),
          has: vi.fn((p: string) => p === "/blog/[slug]" || p === "/blog/[slug].rsc"),
          get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE", filePath: "x.js" }),
        } as any,
        buildId: "b",
        localHandlerInvoker,
        rscConfig: {
          header: "rsc",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentDirSuffix: ".segments",
          prefetchSegmentSuffix: ".segment.rsc",
        },
        strictDynamicRoutes: [{ pageRegex: regex }],
        prerenderDynamicRoutes: [
          { sourceRoute: "/blog/[slug]", template: "/blog/[slug]", pageRegex: regex, strict: true },
        ],
        prerenderedPaths: new Set(["/blog/first"]),
        buildIdForData: "b",
      });
      const dispatchRsc = async (
        url: string,
        matchedPathname: string,
        headers: Record<string, string> = { rsc: "1" },
        invokePath?: string,
      ) => {
        const res = mockRes();
        await dispatcher.dispatch(mockReq(url, headers), res, {
          kind: "route",
          pool: "ssr",
          matchedPathname,
          routeMatches: { slug: url.split("/")[2]!.split("?")[0]! },
          resolvedHeaders: undefined,
          ...(invokePath ? { invokePath } : {}),
        } as any);
        return res;
      };

      expect((await dispatchRsc("/blog/nope?_rsc=a", "/blog/[slug].rsc"))._status).toBe(404);
      expect(
        (await dispatchRsc("/blog/nope?_rsc=a", "/blog/[slug].rsc", { rsc: "1" }, "/blog/nope.rsc"))
          ._status,
      ).toBe(404);
      expect(
        (
          await dispatchRsc("/blog/nope?_rsc=a", "/blog/[slug].segments/__PAGE__.segment.rsc", {
            rsc: "1",
            "next-router-prefetch": "1",
            "next-router-segment-prefetch": "/__PAGE__",
          })
        )._status,
      ).toBe(404);
      expect(localHandlerInvoker).not.toHaveBeenCalled();

      // A generated path's flight request still reaches its handler.
      await dispatchRsc("/blog/first?_rsc=a", "/blog/[slug].rsc", { rsc: "1" }, "/blog/first.rsc");
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    it("stays closed when a manifest-named handler has no group under that spelling", async () => {
      // A group miss for a route the prerender manifest names is a lookup-spelling miss, not an
      // unconstrained route: keep the any-match rule instead of failing open.
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const regex = /^\/blog\/([^/]+?)(?:\/)?$/;
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (p: string) => p === "/blog/[slug]"),
        buildId: "b",
        localHandlerInvoker,
        strictDynamicRoutes: [{ pageRegex: regex }],
        prerenderDynamicRoutes: [
          // Group keyed by a different source spelling; the handler is named as an entry key.
          {
            sourceRoute: "/(blog)/blog/[slug]",
            template: "/blog/[slug]",
            pageRegex: regex,
            strict: true,
          },
        ],
        prerenderedPaths: new Set(["/blog/first"]),
        buildIdForData: "b",
      });
      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/blog/nope"),
        res,
        routeResolution("/blog/[slug]", { routeMatches: { slug: "nope" } }),
      );
      expect(res._status).toBe(404);
      expect(localHandlerInvoker).not.toHaveBeenCalled();
    });

    it("lets a less specific route serve a path a closed matcher rejected", async () => {
      // `/overlap/[slug]` is closed; `/overlap/unlisted` belongs to the `[...rest]` catch-all
      // (dynamic-params-request-modes). Only the HANDLER's own prerender entries decide.
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const slugRegex = /^\/overlap\/([^/]+?)(?:\/)?$/;
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(
          vi.fn(),
          (p: string) => p === "/overlap/[slug]" || p === "/overlap/[...rest]",
        ),
        localHandlerInvoker,
        strictDynamicRoutes: [{ pageRegex: slugRegex }],
        prerenderDynamicRoutes: [
          { sourceRoute: "/overlap/[slug]", pageRegex: slugRegex, strict: true },
        ],
        prerenderedPaths: new Set(["/overlap/known"]),
        buildIdForData: "test123",
      });
      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/overlap/unlisted"),
        res,
        routeResolution("/overlap/[...rest]", { routeMatches: { rest: "unlisted" } }),
      );
      expect(res._status).not.toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledOnce();

      const closed = mockRes();
      await dispatcher.dispatch(
        mockReq("/overlap/unlisted"),
        closed as unknown as ServerResponse,
        routeResolution("/overlap/[slug]", { routeMatches: { slug: "unlisted" } }),
      );
      expect(closed._status).toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    it("lets a Server Action forwarded to a closed route pattern reach its worker", async () => {
      // Next 16.5 forwards a retained action to `POST /products/[slug]`; the entrypoint skips
      // admission for every possible Server Action (dynamic-params-request-modes).
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const slugRegex = /^\/products\/([^/]+?)(?:\/)?$/;
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (p: string) => p === "/products/[slug]"),
        localHandlerInvoker,
        strictDynamicRoutes: [{ pageRegex: slugRegex }],
        prerenderDynamicRoutes: [
          { sourceRoute: "/products/[slug]", pageRegex: slugRegex, strict: true },
        ],
        prerenderedPaths: new Set(["/products/known"]),
        buildIdForData: "test123",
      });
      const route = routeResolution("/products/[slug]");
      const action = mockReq("/products/[slug]", {
        "next-action": "00abc",
        "x-action-forwarded": "1",
      });
      (action as { method: string }).method = "POST";
      const res = mockRes();
      await dispatcher.dispatch(action, res, route);
      expect(res._status).not.toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledOnce();

      // A plain GET of the same pattern is still a closed-route miss.
      const page = mockRes();
      await dispatcher.dispatch(
        mockReq("/products/[slug]"),
        page as unknown as ServerResponse,
        route,
      );
      expect(page._status).toBe(404);
    });

    it("applies the fallback:false guard beneath a basePath", async () => {
      // prerender-manifest keys and routeRegex are basePath-free (G9).
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (p: string) => p === "/docs/blog/[slug]"),
        localHandlerInvoker,
        basePath: "/docs",
        strictDynamicRoutes: [{ pageRegex: /^\/blog\/([^/]+?)(?:\/)?$/ }],
        prerenderDynamicRoutes: [
          { sourceRoute: "/blog/[slug]", pageRegex: /^\/blog\/([^/]+?)(?:\/)?$/, strict: true },
        ],
        prerenderedPaths: new Set(["/blog/first"]),
        buildIdForData: "test123",
      });
      const dispatchTo = async (url: string, slug: string) => {
        const res = mockRes();
        await dispatcher.dispatch(
          mockReq(url),
          res,
          routeResolution("/docs/blog/[slug]", { routeMatches: { slug } }),
        );
        return res;
      };
      expect((await dispatchTo("/docs/blog/nope", "nope"))._status).toBe(404);
      expect(localHandlerInvoker).not.toHaveBeenCalled();
      await dispatchTo("/docs/blog/first", "first");
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    it("dispatches a concrete prerender to the route that generated it", async () => {
      // `/optional` is the `parts: []` prerender of `/optional/[[...parts]]`, but the
      // template-shape ranking prefers `/[slug]` (partial-fallback-shell-upgrade, Next 16.5).
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(
          vi.fn(),
          (p: string) => p === "/[slug]" || p === "/optional/[[...parts]]",
        ),
        localHandlerInvoker,
        outputIds: ["/[slug]", "/optional/[[...parts]]"],
        prerenderSourceRoutes: new Map([["/optional", "/optional/[[...parts]]"]]),
      });
      const route = (pathname: string) => routeResolution(pathname);
      await dispatcher.dispatch(mockReq("/optional"), mockRes() as any, route("/optional"));
      expect(localHandlerInvoker.mock.calls[0]?.[0]?.matchedPathname).toBe(
        "/optional/[[...parts]]",
      );
      // Without a srcRoute the template ranking still applies.
      await dispatcher.dispatch(mockReq("/other"), mockRes() as any, route("/other"));
      expect(localHandlerInvoker.mock.calls[1]?.[0]?.matchedPathname).toBe("/[slug]");
    });

    it("404s a fallback:false path not in the prerendered set", async () => {
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (p: string) => p === "/blog/[slug]"),
        localHandlerInvoker,
        strictDynamicRoutes: [{ pageRegex: /^\/blog\/([^/]+?)(?:\/)?$/ }],
        prerenderedPaths: new Set(["/blog/first", "/blog/[first]"]),
        buildIdForData: "test123",
      });

      // Non-generated path → 404, handler never invoked.
      const res404 = mockRes();
      await dispatcher.dispatch(
        mockReq("/blog/nope"),
        res404 as unknown as ServerResponse,
        routeResolution("/blog/[slug]", { routeMatches: { slug: "nope" } }),
      );
      expect(res404._status).toBe(404);
      expect(localHandlerInvoker).not.toHaveBeenCalled();

      // Generated path → dispatched to the handler.
      const resOk = mockRes();
      await dispatcher.dispatch(
        mockReq("/blog/first"),
        resOk as unknown as ServerResponse,
        routeResolution("/blog/[slug]", { routeMatches: { slug: "first" } }),
      );
      expect(localHandlerInvoker).toHaveBeenCalledOnce();

      // Generated data paths may contain encoded literal brackets. Manifest
      // keys are decoded, so the strict-route guard must compare like-for-like.
      const resEncoded = mockRes();
      await dispatcher.dispatch(
        mockReq("/_next/data/test123/blog/%5Bfirst%5D.json"),
        resEncoded as unknown as ServerResponse,
        routeResolution("/blog/[slug]", { routeMatches: { slug: "[first]" } }),
      );
      expect(resEncoded._status).not.toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledTimes(2);
    });

    it.each(["/blog/a%2Fb", "/_next/data/test123/blog/a%2Fb.json"])(
      "404s a non-generated fallback:false path with an encoded slash (%s)",
      async (url) => {
        const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
        const dispatcher = makeTestDispatcher({
          handlerLoader: nodeHandlerLoader(vi.fn(), (p: string) => p === "/blog/[slug]"),
          localHandlerInvoker,
          strictDynamicRoutes: [{ pageRegex: /^\/blog\/([^/]+?)(?:\/)?$/ }],
          prerenderedPaths: new Set(["/blog/first"]),
          buildIdForData: "test123",
        });
        const res = mockRes();

        await dispatcher.dispatch(
          mockReq(url),
          res,
          routeResolution("/blog/[slug]", { routeMatches: { slug: "a%2Fb" } }),
        );

        expect(res._status).toBe(404);
        expect(localHandlerInvoker).not.toHaveBeenCalled();
      },
    );

    it("does NOT 404 a dynamic path that matches no strict route (fallback:blocking / dynamicParams:true)", async () => {
      // App has a fallback:false route (/blog/[slug]) but the request is for a
      // DIFFERENT dynamic route (/shop/[id]) that is fallback:blocking — it must
      // be served on-demand, never 404'd by the strict check.
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (p: string) => p === "/shop/[id]"),
        localHandlerInvoker,
        strictDynamicRoutes: [{ pageRegex: /^\/blog\/([^/]+?)(?:\/)?$/ }],
        prerenderedPaths: new Set(["/blog/first"]),
        buildIdForData: "test123",
      });
      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/shop/anything"),
        res,
        routeResolution("/shop/[id]", { routeMatches: { id: "anything" } }),
      );
      expect(res._status).not.toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    // Next 16.5 e2e dynamic-optional-routing "should fall back to top-level catch-all":
    // `pages/get-static-paths/[[...slug]]` (fallback: false) beside a root
    // `pages/[[...optionalName]]`. Routing hands `/get-static-paths/hello/world` to the ROOT
    // catch-all (as `next start` does); the strict regex also matches that path, and the
    // regex-only gate used to 404 it.
    it("does NOT 404 a path routing gave to a different route, even when a strict regex matches", async () => {
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const strict = {
        template: "/get-static-paths/[[...slug]]",
        pageRegex: /^\/get-static-paths(?:\/(.+?))?(?:\/)?$/,
      };
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(
          vi.fn(),
          (p: string) => p === "/[[...optionalName]]" || p === strict.template,
        ),
        localHandlerInvoker,
        strictDynamicRoutes: [strict],
        prerenderedPaths: new Set(["/get-static-paths/p1"]),
        buildIdForData: "test123",
      });

      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/get-static-paths/hello/world"),
        res,
        routeResolution("/[[...optionalName]]", {
          routeMatches: { nxtPoptionalName: "get-static-paths/hello/world" },
        }),
      );
      expect(res._status).not.toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledOnce();

      // The strict route itself still 404s a path it never generated.
      const strictRes = mockRes();
      await dispatcher.dispatch(
        mockReq("/get-static-paths/hello/world"),
        strictRes as unknown as ServerResponse,
        routeResolution(strict.template, { routeMatches: { nxtPslug: "hello/world" } }),
      );
      expect(strictRes._status).toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    // G1 x G2 merge: G2's H1 added a second any-match path (the prerender manifest NAMES the
    // handler, but no group is keyed by that spelling). G1's "only while routing selected this
    // strict route" predicate must apply there too, not only when no groups exist at all.
    it("keeps G1's route-selection check inside the named-but-ungrouped any-match fallback", async () => {
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const strict = {
        template: "/get-static-paths/[[...slug]]",
        pageRegex: /^\/get-static-paths(?:\/(.+?))?(?:\/)?$/,
      };
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(
          vi.fn(),
          (p: string) => p === "/[[...optionalName]]" || p === strict.template,
        ),
        localHandlerInvoker,
        strictDynamicRoutes: [strict],
        prerenderDynamicRoutes: [
          { sourceRoute: strict.template, pageRegex: strict.pageRegex, strict: true },
          // The root catch-all is named by the manifest (as an entry's own key) but grouped under
          // another spelling, so strictDynamicMiss takes the any-match fallback for it.
          {
            sourceRoute: "/[[...optionalName]]-shell",
            template: "/[[...optionalName]]",
            pageRegex: /^(?:\/(.+?))?(?:\/)?$/,
            strict: false,
          },
        ],
        prerenderedPaths: new Set(["/get-static-paths/p1"]),
        buildIdForData: "test123",
      });
      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/get-static-paths/hello/world"),
        res,
        routeResolution("/[[...optionalName]]", {
          routeMatches: { nxtPoptionalName: "get-static-paths/hello/world" },
        }),
      );
      expect(res._status).not.toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    it("does NOT 404 anything when there are no strict dynamic routes", async () => {
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(),
        localHandlerInvoker,
        // strictDynamicRoutes omitted → no gating
      });
      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/blog/never-generated"),
        res,
        routeResolution("/blog/[slug]", { routeMatches: { slug: "never-generated" } }),
      );
      expect(res._status).not.toBe(404);
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    it("applies the fallback:false 404 check to the internal invocation path", async () => {
      // A middleware rewrite lands on a fallback:false dynamic route that was
      // never generated → 404, evaluated against the rewritten path without
      // exposing that internal path through the public request URL.
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(vi.fn(), (p: string) => p === "/blog/[slug]"),
        localHandlerInvoker,
        strictDynamicRoutes: [{ pageRegex: /^\/blog\/([^/]+?)(?:\/)?$/ }],
        prerenderedPaths: new Set(["/blog/first"]),
        buildIdForData: "test123",
      });
      const res = mockRes();
      // Request /rw, but middleware rewrote it to /blog/never (via invokePath).
      await dispatcher.dispatch(
        mockReq("/rw"),
        res,
        routeResolution("/blog/[slug]", {
          routeMatches: { slug: "never" },
          invokePath: "/blog/never",
        }),
      );
      expect(res._status).toBe(404);
      expect(localHandlerInvoker).not.toHaveBeenCalled();
    });

    it("returns 500 (Internal Server Error) for the error kind >= 500", async () => {
      const dispatcher = makeTestDispatcher();
      const res = mockRes();
      await dispatcher.dispatch(mockReq("/boom"), res, {
        kind: "error",
        status: 500,
      });
      expect(res._status).toBe(500);
      expect(res._body).toContain("Internal Server Error");
    });

    // M10: the strict-dynamic-route 404 bypass requires a VERIFIED preview credential —
    // upstream Next validates x-prerender-revalidate and the __prerender_bypass cookie
    // against the build's random previewModeId (loaded as __NEXT_PREVIEW_MODE_ID).
    describe("strict-route preview bypass credentials (M10)", () => {
      const PREVIEW_ID = "build-preview-id";
      let previousPreviewId: string | undefined;

      function makeStrictDispatcher(localHandlerInvoker: ReturnType<typeof vi.fn>) {
        return makeTestDispatcher({
          handlerLoader: nodeHandlerLoader(vi.fn(), (p: string) => p === "/blog/[slug]"),
          localHandlerInvoker,
          strictDynamicRoutes: [{ pageRegex: /^\/blog\/([^/]+?)(?:\/)?$/ }],
          prerenderedPaths: new Set(["/blog/first"]),
          buildIdForData: "test123",
        });
      }

      const strictResolution: ResolveResult = routeResolution("/blog/[slug]", {
        routeMatches: { slug: "nope" },
      });

      beforeEach(() => {
        previousPreviewId = process.env.__NEXT_PREVIEW_MODE_ID;
      });

      afterEach(() => {
        if (previousPreviewId === undefined) delete process.env.__NEXT_PREVIEW_MODE_ID;
        else process.env.__NEXT_PREVIEW_MODE_ID = previousPreviewId;
      });

      it("lets a VERIFIED preview/revalidate request through a fallback:false route", async () => {
        process.env.__NEXT_PREVIEW_MODE_ID = PREVIEW_ID;
        const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
        const dispatcher = makeStrictDispatcher(localHandlerInvoker);

        // On-demand revalidation: header value equals the build's previewModeId.
        const resRevalidate = mockRes();
        await dispatcher.dispatch(
          mockReq("/blog/nope", { "x-prerender-revalidate": PREVIEW_ID }),
          resRevalidate as unknown as ServerResponse,
          strictResolution,
        );
        expect(localHandlerInvoker).toHaveBeenCalledOnce();

        // Draft mode: the bypass cookie's value equals the previewModeId — exactly
        // what Next's setDraftMode writes into the cookie.
        const resDraft = mockRes();
        await dispatcher.dispatch(
          mockReq("/blog/nope", { cookie: `__prerender_bypass=${PREVIEW_ID}` }),
          resDraft as unknown as ServerResponse,
          strictResolution,
        );
        expect(localHandlerInvoker).toHaveBeenCalledTimes(2);
      });

      it("RED TEAM: forged preview credentials do NOT bypass a fallback:false 404", async () => {
        process.env.__NEXT_PREVIEW_MODE_ID = PREVIEW_ID;
        const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
        const dispatcher = makeStrictDispatcher(localHandlerInvoker);

        // Presence alone proves nothing — every forged credential must still 404.
        for (const headers of [
          { "x-prerender-revalidate": "1" },
          { "x-prerender-revalidate": `${PREVIEW_ID}-typo` },
          { cookie: "__prerender_bypass=forged" },
          // A lookalike cookie name must not satisfy the check either.
          { cookie: `x__prerender_bypass=${PREVIEW_ID}` },
        ]) {
          const res = mockRes();
          await dispatcher.dispatch(mockReq("/blog/nope", headers), res, strictResolution);
          expect(res._status).toBe(404);
        }
        expect(localHandlerInvoker).not.toHaveBeenCalled();
      });

      it("never honors a preview bypass when the build has no preview identity", async () => {
        delete process.env.__NEXT_PREVIEW_MODE_ID;
        const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
        const dispatcher = makeStrictDispatcher(localHandlerInvoker);

        const res = mockRes();
        await dispatcher.dispatch(
          mockReq("/blog/nope", {
            "x-prerender-revalidate": PREVIEW_ID,
            cookie: `__prerender_bypass=${PREVIEW_ID}`,
          }),
          res,
          strictResolution,
        );
        expect(res._status).toBe(404);
        expect(localHandlerInvoker).not.toHaveBeenCalled();
      });
    });

    it("serves a FRESH prerender seed without invoking the handler, and reports HIT", async () => {
      // Changed with the static-page seed-serve fix (2026-07-30): this used to assert the
      // handler always runs for a prerender-with-handler. That design assumed "Valkey owns
      // the same lifecycle", but minimal-mode entrypoints never consult the incremental cache
      // for the response — so in production the handler re-rendered on EVERY request and
      // nothing ever cached. `next start` serves the build artifact (via its filesystem
      // cache, reported as HIT) until the revalidate window expires; the seed serve is that
      // behavior. The expiry half is covered by the ISR build-time tests.
      writeFileSync(path.join(tmpDir, "fresh.html"), "<html>build seed</html>");

      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const handler = vi.fn();
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(handler),
        // builtAt now: the 60s revalidate window is open.
        builtAt: new Date().toISOString(),
        staticAssets: [staticAsset("/isr-page", "fresh.html", { prerender: true, revalidate: 60 })],
        localHandlerInvoker,
      });

      const req = mockReq("/isr-page");
      const res = mockRes();
      await dispatcher.dispatch(req, res, routeResolution("/isr-page"));

      expect(localHandlerInvoker).not.toHaveBeenCalled();
      expect(res._body).toContain("build seed");
      expect(res._headers["x-vercel-cache"]).toBe("HIT");
    });

    it("serves a handler-less prerender from the manifest file (pages SSG emits no function)", async () => {
      writeFileSync(path.join(tmpDir, "ssg.html"), "<html>ssg</html>");

      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn(),
          has: vi.fn().mockReturnValue(false),
          get: vi.fn(),
        } as any,
        staticAssets: [staticAsset("/ssg-page", "ssg.html", { prerender: true, status: 200 })],
      });

      const req = mockReq("/ssg-page");
      const res = mockRes();
      await dispatcher.dispatch(req, res, routeResolution("/ssg-page"));

      expect(res._status).toBe(200);
      expect(res._body).toContain("ssg");
    });

    it("returns 405 for POST to a handler-less prerender", async () => {
      writeFileSync(path.join(tmpDir, "ssg.html"), "<html>ssg</html>");
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn(),
          has: vi.fn().mockReturnValue(false),
          get: vi.fn(),
        } as any,
        staticAssets: [staticAsset("/ssg-page", "ssg.html", { prerender: true })],
      });
      const req = mockReq("/ssg-page");
      req.method = "POST";
      const res = mockRes();

      await dispatcher.dispatch(req, res, routeResolution("/ssg-page"));

      expect(res._status).toBe(405);
      expect(res._headers.allow).toBe("GET, HEAD");
      expect(res._body).toBe("");
    });

    it("normalizes origin cache headers on a prerender artifact for the Valkey-owned cache", async () => {
      writeFileSync(path.join(tmpDir, "ssg.html"), "<html>ssg</html>");
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn(),
          has: vi.fn().mockReturnValue(false),
          get: vi.fn(),
        } as any,
        staticAssets: [
          staticAsset("/ssg-page", "ssg.html", {
            headers: {
              "cache-control": "s-maxage=60, stale-while-revalidate=31535940",
              "cache-tag": "must-not-reach-cdn",
              "x-next-cache-tags": "internal-route-tag",
            },
            prerender: true,
          }),
        ],
      });
      const res = mockRes();

      await dispatcher.dispatch(mockReq("/ssg-page"), res, routeResolution("/ssg-page"));

      expect(res._headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
      expect(res._headers["cache-tag"]).toBeUndefined();
      expect(res._headers["x-next-cache-tags"]).toBeUndefined();
    });

    it("invokes the dynamic handler for a seeded Pages data request instead of serving HTML", async () => {
      writeFileSync(path.join(tmpDir, "first.html"), "<html>wrong protocol</html>");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(
          vi.fn(),
          (pathname: string) => pathname === "/blog/[slug]",
        ),
        buildIdForData: "test123",
        outputIds: ["/blog/[slug]"],
        staticAssets: [
          staticAsset("/blog/first", "first.html", { prerender: true, revalidate: 60 }),
        ],
        localHandlerInvoker,
      });
      const res = mockRes();

      await dispatcher.dispatch(
        mockReq("/_next/data/test123/blog/first.json"),
        res,
        routeResolution("/blog/first", { routeMatches: { slug: "first" } }),
      );

      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.objectContaining({ matchedPathname: "/blog/[slug]" }),
      );
      expect(res._body).not.toContain("wrong protocol");
    });

    it("serves the emitted Pages fallback shell for an unseeded fallback:true document", async () => {
      writeFileSync(path.join(tmpDir, "fallback.html"), "<html><p>fallback</p></html>");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(
          vi.fn(),
          (pathname: string) => pathname === "/blog/[slug]",
        ),
        staticAssets: [staticAsset("/blog/[slug]", "fallback.html", { prerender: true })],
        localHandlerInvoker,
        emulatePlatformCache: true,
      });
      const res = mockRes();

      await dispatcher.dispatch(
        mockReq("/blog/unseeded"),
        res,
        routeResolution("/blog/[slug]", { routeMatches: { slug: "unseeded" } }),
      );

      expect(res._body).toContain("fallback");
      expect(localHandlerInvoker).not.toHaveBeenCalled();

      await dispatcher.dispatch(
        mockReq("/blog/unseeded"),
        mockRes(),
        routeResolution("/blog/[slug]", { routeMatches: { slug: "unseeded" } }),
      );
      expect(localHandlerInvoker).toHaveBeenCalledOnce();

      await dispatcher.dispatch(
        mockReq("/blog/crawler", {
          "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)",
        }),
        mockRes(),
        routeResolution("/blog/[slug]", { routeMatches: { slug: "crawler" } }),
      );
      expect(localHandlerInvoker).toHaveBeenCalledTimes(2);
    });

    it("lets POST fall through to the handler instead of 405ing (server actions)", async () => {
      writeFileSync(path.join(tmpDir, "page.html"), "<html>static</html>");

      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(),
        staticAssets: [
          {
            pathname: "/action-page",
            filePath: "page.html",
            cacheControl: "public, max-age=0",
            prerender: true,
          },
        ],
        localHandlerInvoker,
      });

      const req = mockReq("/action-page");
      (req as any).method = "POST";
      const res = mockRes();
      await dispatcher.dispatch(req, res, routeResolution("/action-page"));

      expect(res._status).not.toBe(405);
      expect(localHandlerInvoker).toHaveBeenCalledOnce();
    });

    it("returns 405 for a handler-backed Pages prerender without relying on response headers", async () => {
      writeFileSync(path.join(tmpDir, "page.html"), "<html>static</html>");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue(vi.fn()),
          has: vi.fn().mockReturnValue(true),
          get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "PAGES" }),
        } as any,
        staticAssets: [staticAsset("/pages-ssg", "page.html", { prerender: true })],
        localHandlerInvoker,
      });
      const req = mockReq("/pages-ssg");
      req.method = "POST";
      const res = mockRes();

      await dispatcher.dispatch(req, res, routeResolution("/pages-ssg"));

      expect(res._status).toBe(405);
      expect(localHandlerInvoker).not.toHaveBeenCalled();
    });

    it("marks handler-backed Pages prerenders for client-facing cache normalization", async () => {
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue(vi.fn()),
          has: vi.fn().mockReturnValue(true),
          get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "PAGES" }),
        } as any,
        staticAssets: [staticAsset("/pages-isr", "page.html", { prerender: true })],
        localHandlerInvoker,
      });

      await dispatcher.dispatch(mockReq("/pages-isr"), mockRes(), routeResolution("/pages-isr"));

      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.objectContaining({ normalizePrerenderCacheControl: true }),
      );
    });

    it("does not infer POST 405 from an App response cache header", async () => {
      const handler = vi.fn((_req: IncomingMessage, innerRes: ServerResponse) => {
        innerRes.setHeader("x-nextjs-cache", "HIT");
        innerRes.setHeader("x-next-cache-tags", "internal-route-tag");
        innerRes.end("static page");
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(handler),
      });

      const req = mockReq("/static-page");
      req.method = "POST";
      const res = mockRes();
      await dispatcher.dispatch(req, res, routeResolution("/static-page"));

      expect(handler).toHaveBeenCalledOnce();
      // Non-minimal App entrypoints can emit x-nextjs-cache on a valid Server Action response.
      // Pages prerender POSTs are rejected earlier from output metadata, so this header is not a
      // safe method classifier at the generic invoker boundary.
      expect(res._status).toBe(200);
      expect(res._body).toBe("static page");
      expect(res._headers["x-next-cache-tags"]).toBeUndefined();
    });

    it("waits for entrypoint work registered from the response close event", async () => {
      let backgroundComplete = false;
      const handler = vi.fn(
        (_req: IncomingMessage, innerRes: ServerResponse, ctx: { waitUntil: Function }) => {
          // This mirrors App Router's after() integration: it does not register the task until
          // the response lifecycle fires close.
          innerRes.on("close", () => {
            ctx.waitUntil(
              new Promise<void>((resolve) => {
                setTimeout(() => {
                  backgroundComplete = true;
                  resolve();
                }, 5);
              }),
            );
          });
          innerRes.end("action response");
        },
      );
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue(handler),
          has: vi.fn().mockReturnValue(true),
          get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE" }),
        } as any,
      });

      const res = mockRes();
      await dispatcher.dispatch(mockReq("/action-page"), res, routeResolution("/action-page"));

      expect(res._body).toBe("action response");
      expect(backgroundComplete).toBe(true);
    });

    it("lets Next's filesystem cache own prerenders only in platform-cache emulation", async () => {
      writeFileSync(path.join(tmpDir, "app-static.html"), "<html>seed</html>");
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const options = {
        handlerLoader: {
          load: vi.fn().mockResolvedValue(vi.fn()),
          has: vi.fn().mockReturnValue(true),
          get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE" }),
        } as any,
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [staticAsset("/app-static", "app-static.html", { prerender: true })],
        localHandlerInvoker,
      };
      const dispatcher = createDispatcher({
        ...options,
        emulatePlatformCache: true,
      });

      const resolution = routeResolution("/app-static") as const;
      await dispatcher.dispatch(mockReq("/app-static"), mockRes(), resolution);
      expect(localHandlerInvoker).toHaveBeenLastCalledWith(
        expect.objectContaining({ minimalMode: false }),
      );

      (options.handlerLoader.get as any).mockReturnValue({
        runtime: "nodejs",
        type: "PAGES",
      });
      localHandlerInvoker.mockClear();
      await createDispatcher({ ...options, emulatePlatformCache: true }).dispatch(
        mockReq("/app-static"),
        mockRes(),
        resolution,
      );
      expect(localHandlerInvoker).toHaveBeenLastCalledWith(
        expect.objectContaining({ minimalMode: false }),
      );

      (options.handlerLoader.get as any).mockReturnValue({
        runtime: "nodejs",
        type: "APP_ROUTE",
      });
      localHandlerInvoker.mockClear();
      await createDispatcher({ ...options, emulatePlatformCache: true }).dispatch(
        mockReq("/app-static"),
        mockRes(),
        resolution,
      );
      expect(localHandlerInvoker).toHaveBeenLastCalledWith(
        expect.objectContaining({ minimalMode: false }),
      );

      (options.handlerLoader.get as any).mockReturnValue({
        runtime: "nodejs",
        type: "APP_PAGE",
      });
      localHandlerInvoker.mockClear();
      await createDispatcher(options).dispatch(mockReq("/app-static"), mockRes(), resolution);
      expect(localHandlerInvoker).toHaveBeenLastCalledWith(
        expect.objectContaining({ minimalMode: true }),
      );
    });

    it("waits for an entrypoint-owned asynchronous response stream", async () => {
      const handler = vi.fn((_req: IncomingMessage, innerRes: ServerResponse) => {
        setTimeout(() => {
          innerRes.setHeader("content-type", "application/json");
          innerRes.end('{"ok":true}');
        }, 5);
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(handler),
      });

      const res = mockRes();
      await dispatcher.dispatch(mockReq("/api/proxy"), res, routeResolution("/api/proxy"));

      expect(res._status).toBe(200);
      expect(res._body).toBe('{"ok":true}');
    });

    it("passes the route template and concrete rewrite separately in request metadata", async () => {
      let requestMeta: Record<string, unknown> | undefined;
      const handler = vi.fn((_req: IncomingMessage, innerRes: ServerResponse, ctx: any) => {
        requestMeta = ctx.requestMeta;
        innerRes.end("ok");
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(handler),
      });

      const res = mockRes();
      await dispatcher.dispatch(
        mockReq("/public-post", { host: "deployment.test:4321" }),
        res,
        routeResolution("/blog/[slug]", {
          routeMatches: { nxtPslug: "post-1" },
          invokePath: "/blog/post-1?draft=1",
        }),
      );

      expect(requestMeta).toMatchObject({
        matchedPathname: "/blog/[slug]",
        outputId: "/blog/[slug]",
        resolvedPathname: "/blog/post-1",
        rewrittenPathname: "/blog/post-1",
        initURL: "http://deployment.test:4321/public-post",
        query: { draft: "1" },
        params: { slug: "post-1" },
      });
    });

    it("does not inject the ordinary-request initURL into the Server Action protocol", async () => {
      let requestMeta: Record<string, unknown> | undefined;
      const handler = vi.fn((_req: IncomingMessage, innerRes: ServerResponse, ctx: any) => {
        requestMeta = ctx.requestMeta;
        innerRes.end("ok");
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(handler),
      });

      const req = mockReq("/action", {
        host: "deployment.test:4321",
        "next-action": "action-id",
      });
      req.method = "POST";
      await dispatcher.dispatch(req, mockRes(), routeResolution("/action"));

      expect(requestMeta).not.toHaveProperty("initURL");
    });

    it("passes a concrete resolved pathname for a direct dynamic route", async () => {
      let requestMeta: Record<string, unknown> | undefined;
      const handler = vi.fn((_req: IncomingMessage, innerRes: ServerResponse, ctx: any) => {
        requestMeta = ctx.requestMeta;
        innerRes.end("ok");
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(handler),
      });

      await dispatcher.dispatch(
        mockReq("/blog/post-1?draft=1"),
        mockRes() as unknown as ServerResponse,
        routeResolution("/blog/[slug]", { routeMatches: { nxtPslug: "post-1" } }),
      );

      expect(requestMeta).toMatchObject({
        matchedPathname: "/blog/[slug]",
        resolvedPathname: "/blog/post-1",
        params: { slug: "post-1" },
      });
      expect(requestMeta).not.toHaveProperty("rewrittenPathname");
    });

    it("decodes an encoded slash once inside an ordinary dynamic param", async () => {
      let requestMeta: Record<string, unknown> | undefined;
      const handler = vi.fn((_req: IncomingMessage, innerRes: ServerResponse, ctx: any) => {
        requestMeta = ctx.requestMeta;
        innerRes.end("ok");
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue(handler),
          has: vi.fn().mockReturnValue(true),
          get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE" }),
        } as any,
      });

      await dispatcher.dispatch(
        mockReq("/timestamp/key/%2Fnodejs%2Froute"),
        mockRes() as unknown as ServerResponse,
        routeResolution("/timestamp/key/[key]", { routeMatches: { nxtPkey: "%2Fnodejs%2Froute" } }),
      );

      expect(requestMeta).toMatchObject({ params: { key: "/nodejs/route" } });
    });

    it("does not expose a trailing-slash delimiter as an empty catch-all param", async () => {
      let requestMeta: Record<string, unknown> | undefined;
      const handler = vi.fn((_req: IncomingMessage, innerRes: ServerResponse, ctx: any) => {
        requestMeta = ctx.requestMeta;
        innerRes.end("ok");
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(handler),
      });

      await dispatcher.dispatch(
        mockReq("/product/shirts/mens-polo/1327037/"),
        mockRes() as unknown as ServerResponse,
        {
          kind: "route",
          pool: "ssr",
          matchedPathname: "/product/[...product-params]",
          routeMatches: {
            "1": "shirts/mens-polo/1327037",
            // @next/routing removes punctuation in its internal nxtP alias.
            nxtPproductparams: "shirts/mens-polo/1327037",
          },
          resolvedHeaders: undefined,
        },
      );

      expect(requestMeta).toMatchObject({
        params: { "product-params": ["shirts", "mens-polo", "1327037"] },
      });
    });

    it("recovers a specialized root param missing from routing matches", async () => {
      let requestMeta: Record<string, unknown> | undefined;
      const handler = vi.fn((_req: IncomingMessage, innerRes: ServerResponse, ctx: any) => {
        requestMeta = ctx.requestMeta;
        innerRes.end("ok");
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(handler),
      });

      await dispatcher.dispatch(
        mockReq("/with-root-param/en/posts/1?_rsc=abc", { rsc: "1" }),
        mockRes(),
        routeResolution("/with-root-param/[lang]/posts/[id]", { routeMatches: { id: "1" } }),
      );

      expect(requestMeta).toMatchObject({ params: { lang: "en", id: "1" } });
    });

    it("recovers params through interception markers on an RSC output", async () => {
      let requestMeta: Record<string, unknown> | undefined;
      const handler = vi.fn((_req: IncomingMessage, innerRes: ServerResponse, ctx: any) => {
        requestMeta = ctx.requestMeta;
        innerRes.end("ok");
      });
      const dispatcher = makeTestDispatcher({
        handlerLoader: nodeHandlerLoader(handler),
      });

      await dispatcher.dispatch(
        mockReq("/foo/p/1?_rsc=probe", { rsc: "1" }),
        mockRes(),
        routeResolution("/[locale]/(.)[username]/p/[id].rsc", {
          routeMatches: { username: "foo", id: "1" },
          invokePath: "/en/foo/p/1?_rsc=probe",
        }),
      );

      expect(requestMeta).toMatchObject({
        resolvedPathname: "/en/foo/p/1",
        params: { locale: "en", username: "foo", id: "1" },
      });
    });

    it("passes the concrete locale-prefixed prerender path to the dynamic handler", async () => {
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue(vi.fn()),
          has: vi.fn((pathname: string) => pathname === "/en/[...slug]"),
          get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "PAGES" }),
        } as any,
        poolName: "default",
        outputIds: ["/en/[...slug]"],
        localHandlerInvoker,
      });

      await dispatcher.dispatch(mockReq("/"), mockRes(), {
        kind: "route",
        pool: "default",
        matchedPathname: "/en/company/about-us",
        routeMatches: { nextInternalLocale: "en" },
        resolvedHeaders: undefined,
        invokePath: "/company/about-us?nextInternalLocale=en",
        invocationQuery: { nextInternalLocale: "en" },
      });

      expect(localHandlerInvoker).toHaveBeenCalledWith(
        expect.objectContaining({
          matchedPathname: "/en/[...slug]",
          invocationPath: "/company/about-us?nextInternalLocale=en",
          routeParamPathname: "/en/company/about-us",
        }),
      );
    });

    it("falls back to the parent page handler for .rsc output ids", async () => {
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const has = vi.fn((p: string) => p === "/page");
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue(vi.fn()),
          has,
          get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
        } as any,
        localHandlerInvoker,
        rscConfig: { header: "rsc", suffix: ".rsc" },
      });

      const req = mockReq("/page", { rsc: "1" });
      const res = mockRes();
      await dispatcher.dispatch(req, res, routeResolution("/page.rsc"));

      expect(localHandlerInvoker).toHaveBeenCalledOnce();
      expect(localHandlerInvoker.mock.calls[0][0].matchedPathname).toBe("/page");
    });

    it("strips the .rsc suffix before deriving route params for a concrete prerender variant", async () => {
      // @next/routing >= 16.3.0-preview.10: when a concrete `.rsc` pathname matches
      // statically, the rsc-variant dynamic route is skipped (shouldUseDynamicMatch gate),
      // so the resolution arrives with routeMatches: null. Params must then derive from the
      // SUFFIX-STRIPPED concrete path — "/prerendered.rsc" parsed against /[slug] as-is put
      // "prerendered.rsc" IN THE PARAM (prefetch-app-shell-cached-gsp: "Slug:
      // prerendered.rsc", deterministic in baseline v12).
      const localHandlerInvoker = vi.fn().mockResolvedValue(undefined);
      const has = vi.fn((p: string) => p === "/[slug]");
      const dispatcher = makeTestDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue(vi.fn()),
          has,
          get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
        } as any,
        outputIds: ["/[slug]", "/[slug].rsc"],
        localHandlerInvoker,
        rscConfig: { header: "rsc", suffix: ".rsc" },
      });

      const req = mockReq("/prerendered.rsc", { rsc: "1" });
      const res = mockRes();
      await dispatcher.dispatch(req, res, routeResolution("/prerendered.rsc"));

      expect(localHandlerInvoker).toHaveBeenCalledOnce();
      expect(localHandlerInvoker.mock.calls[0][0].routeParamPathname).toBe("/prerendered");
    });

    // N15: RSC redirects keep the REAL 3xx — measured against `next start` 16.3.0-canary.84:
    //   curl -H 'RSC: 1' /redirect/source?_rsc=abc123
    //   → 308 + `location: /redirect/dest?_rsc=abc123` + `Refresh: 0;url=…`, no
    //     x-nextjs-redirect anywhere. The App Router flight client follows it
    //     (fetch-server-response.ts reads response.redirected); x-nextjs-redirect is a
    //     PAGES-router protocol (written under isNextDataRequest in server/web/adapter.ts,
    //     read only by shared/lib/router/router.ts).
    it("keeps the real 3xx on an RSC redirect (next start parity)", async () => {
      const dispatcher = makeTestDispatcher();
      const res = mockRes();

      await dispatcher.dispatch(mockReq("/old?_rsc=abc", { rsc: "1" }), res, {
        kind: "redirect",
        url: new URL("http://localhost/target"),
        status: 307,
        resolvedHeaders: new Headers({ location: "/target" }),
      });

      expect(res._status).toBe(307);
      expect(res._headers["location"]).toBe("/target");
      expect(res._headers["x-nextjs-redirect"]).toBeUndefined();
      // 307 carries no Refresh — only 308 does (measured).
      expect(res._headers["Refresh"]).toBeUndefined();
    });

    // `next start` sets `Refresh: 0;url=<location>` for the PERMANENT redirect status only
    // (router-server.ts: `if (statusCode === RedirectStatusCode.PermanentRedirect)`), and ends
    // the response with the location string as the body.
    it("adds Refresh on a 308 redirect only, and echoes the location as the body", async () => {
      const dispatcher = makeTestDispatcher();

      const res308 = mockRes();
      await dispatcher.dispatch(mockReq("/old", { rsc: "1" }), res308, {
        kind: "redirect",
        url: new URL("http://localhost/target"),
        status: 308,
        resolvedHeaders: new Headers({ location: "/target" }),
      });
      expect(res308._status).toBe(308);
      expect(res308._headers["location"]).toBe("/target");
      expect(res308._headers["Refresh"]).toBe("0;url=/target");

      const res301 = mockRes();
      await dispatcher.dispatch(mockReq("/old"), res301, {
        kind: "redirect",
        url: new URL("http://localhost/target"),
        status: 301,
      });
      expect(res301._status).toBe(301);
      expect(res301._headers["location"]).toBe("http://localhost/target");
      expect(res301._headers["Refresh"]).toBeUndefined();
    });

    // L2: middlewareRedirectLocation reads the shared public-authority derivation.
    // Client-supplied x-forwarded-host is ignored on the fail-safe path and honored only when
    // proof-verified or explicitly opted in (trustForwardedHost: true); malformed values always
    // fall back to Host.
    describe("middleware redirect Location with forwarded headers (L2)", () => {
      async function dispatchRedirect(
        headers: Record<string, string>,
        target: string,
        trustForwardedHost?: boolean,
      ) {
        const dispatcher =
          trustForwardedHost === undefined
            ? makeTestDispatcher()
            : makeTestDispatcher({ trustForwardedHost });
        const res = mockRes();
        await dispatcher.dispatch(mockReq("/old", headers), res, {
          kind: "redirect",
          url: new URL(target),
          status: 307,
          resolvedHeaders: new Headers({ location: "/target" }),
        });
        return res;
      }

      it("ignores an untrusted client x-forwarded-host on the default fail-safe path", async () => {
        const res = await dispatchRedirect(
          { "x-forwarded-host": "app.example.com:8443", "x-forwarded-proto": "https" },
          "https://app.example.com:8443/target",
        );
        expect(res._status).toBe(307);
        // Host is localhost, not the untrusted x-forwarded-host -> target stays absolute.
        expect(res._headers["location"]).toBe("https://app.example.com:8443/target");
      });

      it("honors a well-formed x-forwarded-host and x-forwarded-proto when trustForwardedHost is opted in", async () => {
        const res = await dispatchRedirect(
          { "x-forwarded-host": "app.example.com:8443", "x-forwarded-proto": "https" },
          "https://app.example.com:8443/target",
          true,
        );
        expect(res._status).toBe(307);
        // Same origin as the opted-in forwarded host → relative Location.
        expect(res._headers["location"]).toBe("/target");
      });

      it("RED TEAM: ignores a malformed x-forwarded-host and falls back to Host even when opted in", async () => {
        const res = await dispatchRedirect(
          { "x-forwarded-host": "http://evil.example/" },
          "http://localhost/target",
          true,
        );
        expect(res._status).toBe(307);
        // The malformed value must not win — Host (localhost) decides → relative.
        expect(res._headers["location"]).toBe("/target");
      });

      it("RED TEAM: a spoofed non-http(s) x-forwarded-proto falls back to http", async () => {
        const res = await dispatchRedirect(
          { "x-forwarded-proto": "javascript:alert(1)" },
          "http://localhost/target",
        );
        expect(res._status).toBe(307);
        expect(res._headers["location"]).toBe("/target");
      });

      it("RED TEAM: an out-of-range forwarded port falls back to Host and never throws into a 500", async () => {
        const res = await dispatchRedirect(
          { "x-forwarded-host": "localhost:99999" },
          "http://localhost/target",
          true,
        );
        expect(res._status).toBe(307);
        // Out-of-range port is rejected by the shared validator → falls back to Host (localhost).
        expect(res._headers["location"]).toBe("/target");
      });
    });

    it("returns 400 for the error resolution kind (malformed percent-encoding)", async () => {
      const dispatcher = makeTestDispatcher();

      const res = mockRes();
      await dispatcher.dispatch(mockReq("/%zz"), res, {
        kind: "error",
        status: 400,
      });

      expect(res._status).toBe(400);
      expect(res._ended).toBe(true);
    });
  });
});

// REGRESSION: getContentType — the map that was extended to fix sitemap
// (application/xml), font, and asset content-types surfacing in e2e. A missing
// entry silently serves the wrong type (e.g. sitemap.xml as octet-stream).
describe("getContentType", () => {
  const cases: [string, string][] = [
    ["/robots.txt", "text/plain; charset=utf-8"],
    ["/a.html", "text/html; charset=utf-8"],
    ["/a.json", "application/json; charset=utf-8"],
    ["/a.js", "application/javascript; charset=utf-8"],
    ["/a.css", "text/css; charset=utf-8"],
    ["/a.rsc", "text/x-component"],
    ["/img.webp", "image/webp"],
    ["/img.avif", "image/avif"],
    ["/img.svg", "image/svg+xml"],
    ["/f.woff2", "font/woff2"],
    ["/f.woff", "font/woff"],
    ["/app.wasm", "application/wasm"],
    ["/site.webmanifest", "application/manifest+json"],
    ["/about", "text/html; charset=utf-8"],
    ["/mystery.xyz", "application/octet-stream"],
  ];
  for (const [p, expected] of cases) {
    it(`${p} -> ${expected}`, () => {
      expect(getContentType(p)).toBe(expected);
    });
  }
});

describe("strictRouteTemplate", () => {
  it("reduces document, data and flight handler pathnames to the route key", () => {
    expect(strictRouteTemplate("/blog/[slug]", "", "b1", [])).toBe("/blog/[slug]");
    expect(strictRouteTemplate("/docs/blog/[slug]", "/docs", "b1", [])).toBe("/blog/[slug]");
    expect(strictRouteTemplate("/_next/data/b1/blog/[slug].json", "", "b1", [])).toBe(
      "/blog/[slug]",
    );
    expect(strictRouteTemplate("/_next/data/b1/index.json", "", "b1", [])).toBe("/");
    expect(strictRouteTemplate("/blog/[slug].rsc", "", "b1", [])).toBe("/blog/[slug]");
    expect(strictRouteTemplate("/blog/[slug].segments/_tree.segment.rsc", "", "b1", [])).toBe(
      "/blog/[slug]",
    );
    expect(strictRouteTemplate("/en/blog/[slug]", "", "b1", ["en", "nl"])).toBe("/blog/[slug]");
  });
});

// Next 16.5 e2e app-dir/not-found/conflict-route "with edge runtime": a root layout exporting
// `runtime = "edge"` compiles `/_not-found` into the edge sandbox. The Node loader cannot import
// that chunk, so an unmatched URL used to fall through to a bare text 404.
describe("edge-runtime not-found", () => {
  it("renders an edge /_not-found through the edge runner with a 404", async () => {
    const edgeRouteRunner = vi.fn().mockResolvedValue({
      response: new Response("<h1>This Is The Not Found Page</h1>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
      waitUntil: Promise.resolve(),
    });
    const load = vi.fn();
    const dispatcher = makeTestDispatcher({
      handlerLoader: {
        load,
        has: vi.fn((p: string) => p === "/_not-found"),
        get: vi.fn().mockReturnValue({
          runtime: "edge",
          type: "APP_PAGE",
          filePath: ".next/server/edge/chunks/not-found.js",
        }),
      } as any,
      edgeRouteRunner,
    });
    const req = mockReq("/random-content");
    req.method = "POST";
    const res = mockRes();

    await dispatcher.dispatch(req, res, { kind: "not-found" });

    expect(load).not.toHaveBeenCalled();
    expect(edgeRouteRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "/_not-found",
        request: expect.objectContaining({
          url: "http://localhost/random-content",
          method: "GET",
          page: { name: "/_not-found" },
        }),
      }),
    );
    expect(res._status).toBe(404);
    expect(res._body).toContain("This Is The Not Found Page");
  });
});
