// tests/routing-phase-order.real-routing.test.ts
//
// Next 16.5 e2e routing-server/router/docs-router-contract, 404-page, 500-page: the documented
// routing phases, driven through BOTH tiers' real entry points with the REAL @next/routing
// (nothing mocked — the defects below live exactly at the adapter / @next/routing seam, which
// a mocked `resolveRoutes` cannot show). The route shapes are copied from the routing manifest
// Next 16.5 emits for the docs-router-contract fixture.
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { appendedArrayParams } from "../src/manifest.js";
import { rewriteMarkerKey } from "../src/routing-common.js";
import { createLocalResolver } from "../src/pool-server/resolve.js";
import { createRequestHandler } from "../src/routing-service/handler.js";
import type { RoutingManifest } from "../src/types.js";
import type { HeaderValue } from "../src/routing-service/ext-proc-types.js";

const ORIGIN = "http://app.example.com";
/** This process's provenance marker prefix (per-process random). */
const MARKER = rewriteMarkerKey(0).slice(0, -1);

function manifest(overrides: Partial<RoutingManifest> = {}): RoutingManifest {
  return {
    routeGraph: {
      caseSensitive: true,
      beforeMiddleware: [
        {
          source: "/:path*",
          sourceRegex: "(?i:^(?:\\/((?:[^\\/]+?)(?:\\/(?:[^\\/]+?))*))?(?:\\/)?$)",
          headers: { "x-contract-phase": "config-headers" },
        },
        {
          source: "/:path+/",
          sourceRegex: "(?i:^(?:\\/((?:[^\\/]+?)(?:\\/(?:[^\\/]+?))*))\\/$)",
          headers: { Location: "/$1" },
          status: 308,
        },
        {
          source: "/order/redirect",
          sourceRegex: "(?i:^\\/order\\/redirect(?:\\/)?$)",
          headers: { Location: "/api/echo?stage=config-redirect" },
          status: 307,
        },
      ],
      beforeFiles: [],
      afterFiles: [],
      dynamicRoutes: [],
      onMatch: [],
      fallback: [
        {
          source: "/order/:path*",
          sourceRegex: "(?i:^\\/order(?:\\/((?:[^\\/]+?)(?:\\/(?:[^\\/]+?))*))?(?:\\/)?$)",
          destination: "/api/echo?stage=fallback&path=$1",
          // What manifest.ts tags for `/order/:path*` -> `/api/echo?stage=fallback`.
          appendedArrayParams: ["path"],
        },
      ],
      shouldNormalizeNextData: false,
    },
    pathnames: ["/", "/404", "/500", "/api/echo", "/order/proxy"],
    i18n: null,
    buildId: "build-id",
    basePath: "",
    middleware: { filePath: ".next/server/middleware.js", runtime: "nodejs", matchers: [] },
    poolAssignments: {
      "/": "default",
      "/404": "default",
      "/500": "default",
      "/api/echo": "default",
      "/order/proxy": "default",
    },
    pprRoutes: {},
    nextVersion: "16.5.0",
    ...overrides,
  } as RoutingManifest;
}

/** proxy.js from the fixture: answers `/order/*` itself, otherwise `next()` with a header. */
function proxyModule() {
  const handler = vi.fn(async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/order/")) {
      return new Response(JSON.stringify({ destination: "proxy" }), {
        status: 202,
        headers: { "content-type": "application/json", "x-contract-proxy": "ran" },
      });
    }
    return new Response(null, {
      headers: { "x-middleware-next": "1", "x-contract-proxy": "ran" },
    });
  });
  return { module: { handler, default: vi.fn() }, handler };
}

async function phase1(target: string, m = manifest(), headers: Record<string, string> = {}) {
  const proxy = proxyModule();
  const result = await createLocalResolver(m, proxy.module).resolve(
    new URL(`${ORIGIN}${target}`),
    new Headers({ host: "app.example.com", ...headers }),
    "GET",
    new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
  );
  return { result, proxy };
}

async function phase2(target: string, m = manifest(), headers: Record<string, string> = {}) {
  const proxy = proxyModule();
  const requestHeaders = [
    { key: ":path", value: target },
    { key: ":method", value: "GET" },
    { key: ":scheme", value: "http" },
    { key: ":authority", value: "app.example.com" },
    { key: "host", value: "app.example.com" },
    ...Object.entries(headers).map(([key, value]) => ({ key, value })),
  ] as HeaderValue[];
  const response = await createRequestHandler(m, proxy.module)(requestHeaders);
  const immediate = response.immediateResponse;
  const immediateHeader = (key: string) =>
    immediate?.headers?.setHeaders?.find((h) => h.header?.key.toLowerCase() === key)?.header?.value;
  const dispatch = (key: string) =>
    response.requestHeaders?.response?.headerMutation?.setHeaders?.find(
      (h) => h.header?.key === key,
    )?.header?.value;
  return { response, proxy, status: immediate?.status?.code, immediateHeader, dispatch };
}

describe("config redirects finish the request before Proxy (both tiers)", () => {
  it("answers the redirect without invoking middleware and keeps the request query", async () => {
    const p1 = await phase1("/order/redirect?original=preserved");
    expect(p1.result.kind).toBe("redirect");
    if (p1.result.kind !== "redirect") throw new Error("unreachable");
    expect(p1.result.status).toBe(307);
    expect(p1.result.url.pathname + p1.result.url.search).toBe(
      "/api/echo?original=preserved&stage=config-redirect",
    );
    expect(p1.result.resolvedHeaders?.get("x-contract-proxy")).toBeNull();
    expect(p1.proxy.handler).not.toHaveBeenCalled();

    const p2 = await phase2("/order/redirect?original=preserved");
    expect(p2.status).toBe(307);
    expect(p2.immediateHeader("location")).toBe(
      "/api/echo?original=preserved&stage=config-redirect",
    );
    expect(p2.immediateHeader("x-contract-proxy")).toBeUndefined();
    expect(p2.proxy.handler).not.toHaveBeenCalled();
  });

  it("still runs middleware for a request no redirect rule finishes", async () => {
    const p1 = await phase1("/order/proxy");
    expect(p1.proxy.handler).toHaveBeenCalledOnce();
    const p2 = await phase2("/order/proxy");
    expect(p2.proxy.handler).toHaveBeenCalledOnce();
  });
});

describe("headers() reach a Proxy-authored response (both tiers)", () => {
  it("puts the config header under the middleware's own headers", async () => {
    const p1 = await phase1("/order/proxy");
    expect(p1.result.kind).toBe("middleware-response");
    if (p1.result.kind !== "middleware-response") throw new Error("unreachable");
    expect(p1.result.response.status).toBe(202);
    expect(p1.result.resolvedHeaders?.get("x-contract-phase")).toBe("config-headers");

    const p2 = await phase2("/order/proxy");
    expect(p2.status).toBe(202);
    expect(p2.immediateHeader("x-contract-phase")).toBe("config-headers");
    expect(p2.immediateHeader("x-contract-proxy")).toBe("ran");
  });

  it("lets the middleware's header win over a config header of the same name", async () => {
    const m = manifest();
    m.routeGraph.beforeMiddleware[0]!.headers = { "x-contract-proxy": "config" };
    const p2 = await phase2("/order/proxy", m);
    expect(p2.immediateHeader("x-contract-proxy")).toBe("ran");
  });
});

describe("a fallback rewrite's :path* capture is an array (both tiers)", () => {
  it("splits the capture into repeated query values, as next start's params do", async () => {
    const m = manifest({ middleware: null });
    const p1 = await createLocalResolver(m).resolve(
      new URL(`${ORIGIN}/order/unknown/deep`),
      new Headers({ host: "app.example.com" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    expect(p1.kind).toBe("route");
    if (p1.kind !== "route") throw new Error("unreachable");
    expect(p1.invocationQuery).toEqual({ stage: "fallback", path: ["unknown", "deep"] });
    expect(p1.invokePath).toBe("/api/echo?stage=fallback&path=unknown&path=deep");

    const requestHeaders = [
      { key: ":path", value: "/order/unknown/deep" },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "app.example.com" },
      { key: "host", value: "app.example.com" },
    ] as HeaderValue[];
    const p2 = await createRequestHandler(m, null)(requestHeaders);
    const set = p2.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
    const query = set.find((h) => h.header?.key === "x-invoke-query")?.header?.value;
    expect(JSON.parse(query ?? "{}")).toEqual({ stage: "fallback", path: ["unknown", "deep"] });
  });

  // `next start` 16.5 answers `/implicit/a+b` with `{"path":["a+b"]}`: an appended repeat param
  // stays an array even with one segment (the handler receives the query object).
  it("keeps a single-segment capture an array", async () => {
    const p1 = await createLocalResolver(manifest({ middleware: null })).resolve(
      new URL(`${ORIGIN}/order/unknown`),
      new Headers({ host: "app.example.com" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    if (p1.kind !== "route") throw new Error(`expected a route, got ${p1.kind}`);
    expect(p1.invocationQuery).toEqual({ stage: "fallback", path: ["unknown"] });
  });
});

describe("the Pages error documents answer with their own status (both tiers)", () => {
  it.each([
    ["/404", 404],
    ["/500", 500],
  ])("stamps %s with %i", async (target, status) => {
    const m = manifest({ middleware: null });
    const p1 = await createLocalResolver(m).resolve(
      new URL(`${ORIGIN}${target}`),
      new Headers({ host: "app.example.com" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    if (p1.kind !== "route") throw new Error(`expected a route, got ${p1.kind}`);
    expect(p1.responseStatus).toBe(status);

    const p2 = await phase2(target, m);
    expect(p2.dispatch("x-mw-response-status")).toBe(String(status));
  });

  it("leaves an ordinary page at its own status", async () => {
    const p1 = await createLocalResolver(manifest({ middleware: null })).resolve(
      new URL(`${ORIGIN}/`),
      new Headers({ host: "app.example.com" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    if (p1.kind !== "route") throw new Error(`expected a route, got ${p1.kind}`);
    expect(p1.responseStatus).toBeUndefined();
  });
});

// Audit G5: @next/routing reports a middleware rewrite whose origin differs from the request's
// as `externalRewrite`. Next's NextURL renders a loopback request host (`127.0.0.1`) as
// `localhost`, so `NextResponse.rewrite(new URL(path, request.url))` behind a loopback authority
// (emulate, the local harness, a sidecar hop) is such a rewrite although it targets this very
// deployment. The pool continues it in place; the edge used to stamp `x-external-rewrite-url`,
// and the pool then proxied the request back to the public origin — a hairpin that re-ran
// middleware and lost the Pages data negotiation and the rewrite signals.
describe("a same-deployment middleware rewrite is a continuation on both tiers", () => {
  function rewriteModule(target: string) {
    const handler = vi.fn(async () => {
      return new Response(null, { headers: { "x-middleware-rewrite": target } });
    });
    return { handler, default: vi.fn() };
  }
  const noRules = () =>
    manifest({ routeGraph: { ...manifest().routeGraph, beforeMiddleware: [] } });
  const edgeRequest = (authority: string) =>
    [
      { key: ":path", value: "/somewhere" },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: authority },
      { key: "host", value: authority },
    ] as HeaderValue[];

  it("continues in the pool and hands the request to the pool at the edge", async () => {
    const target = "http://localhost:3000/api/echo?via=mw";
    const p1 = await createLocalResolver(noRules(), rewriteModule(target)).resolve(
      new URL("http://127.0.0.1:3000/somewhere"),
      new Headers({ host: "127.0.0.1:3000" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    expect(p1.kind).toBe("route");
    if (p1.kind !== "route") throw new Error("unreachable");
    expect(p1.matchedPathname).toBe("/api/echo");

    const p2 = await createRequestHandler(
      noRules(),
      rewriteModule(target),
    )(edgeRequest("127.0.0.1:3000"));
    const mutation = p2.requestHeaders?.response?.headerMutation;
    // Untrusted hand-off: every dispatch header is cleared, none is stamped.
    expect(mutation?.setHeaders ?? []).toEqual([]);
    expect(mutation?.removeHeaders).toContain("x-external-rewrite-url");
    expect(mutation?.removeHeaders).toContain("x-output-id");
  });

  it("still proxies a rewrite to another origin", async () => {
    const p2 = await createRequestHandler(
      noRules(),
      rewriteModule("https://upstream.example.net/x"),
    )(edgeRequest("app.example.com"));
    const set = p2.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
    expect(set.find((h) => h.header?.key === "x-external-rewrite-url")?.header?.value).toBe(
      "https://upstream.example.net/x",
    );
  });
});

// Review P2 (explicit vs implicit repeat params, raw captures). Next's adapter output compiles
// these rewrites with the real @vercel/routing-utils (as build-complete does), the build tags
// them with manifest.ts appendedArrayParams from the ORIGINAL destinations, and both tiers must
// hand the handler exactly the query `next start` 16.5.0 gave an API route echoing `req.query`.
// Recorded on a production `next start` of a fixture with this next.config (next build
// --webpack; commit message has the probe).
describe("rewrite capture queries match next start (both tiers)", () => {
  const require = createRequire(import.meta.url);
  const { convertRewrites } = require("next/dist/compiled/@vercel/routing-utils") as {
    convertRewrites: (
      rewrites: { source: string; destination: string }[],
      internal: string[],
    ) => { src: string; dest: string }[];
  };
  const userRewrites = [
    { source: "/implicit/:path*", destination: "/api/echo" },
    { source: "/explicit/:path*", destination: "/api/echo?path=:path*" },
    { source: "/single/:slug", destination: "/api/echo" },
    { source: "/single-explicit/:slug", destination: "/api/echo?slug=:slug" },
    { source: "/plus/:rest+", destination: "/api/echo" },
    { source: "/mixed/:slug/:path*", destination: "/api/echo?s=:slug" },
  ];
  const afterFiles = userRewrites.map((rewrite) => {
    const [compiled] = convertRewrites([rewrite], ["nextInternalLocale"]);
    const tag = appendedArrayParams(rewrite.source, rewrite.destination);
    return {
      source: rewrite.source,
      sourceRegex: compiled!.src,
      destination: compiled!.dest,
      ...(tag.length > 0 ? { appendedArrayParams: tag } : {}),
    };
  });
  const m = () =>
    manifest({
      middleware: null,
      routeGraph: { ...manifest().routeGraph, beforeMiddleware: [], afterFiles, fallback: [] },
    });

  // [request, `next start` req.query]
  const measured: [string, Record<string, string | string[]>][] = [
    ["/implicit/a/b", { path: ["a", "b"] }],
    ["/implicit/a+b/c", { path: ["a+b", "c"] }],
    ["/implicit/a%2Fb/c", { path: ["a%2Fb", "c"] }],
    ["/implicit/a%25b/c", { path: ["a%25b", "c"] }],
    ["/implicit/a+b", { path: ["a+b"] }],
    ["/implicit/caf%C3%A9/x", { path: ["caf%C3%A9", "x"] }],
    ["/implicit", {}],
    ["/implicit/a/b?path=client&q=1", { path: ["a", "b"], q: "1" }],
    ["/explicit/a/b", { path: "a/b" }],
    ["/explicit/a+b/c", { path: "a+b/c" }],
    ["/explicit/a%2Fb/c", { path: "a%2Fb/c" }],
    ["/single/a+b", { slug: "a+b" }],
    ["/single/a%2Fb", { slug: "a%2Fb" }],
    ["/single-explicit/a+b", { slug: "a+b" }],
    ["/plus/a+b/c", { rest: ["a+b", "c"] }],
    ["/mixed/x+y/a/b", { s: "x+y", slug: "x+y", path: ["a", "b"] }],
  ];

  it("tags only the appended repeat params at build time", () => {
    expect(afterFiles.map((r) => [r.source, r.appendedArrayParams])).toEqual([
      ["/implicit/:path*", ["path"]],
      ["/explicit/:path*", undefined],
      ["/single/:slug", undefined],
      ["/single-explicit/:slug", undefined],
      ["/plus/:rest+", ["rest"]],
      ["/mixed/:slug/:path*", ["path"]],
    ]);
  });

  it.each(measured)("%s", async (target, expected) => {
    const p1 = await createLocalResolver(m()).resolve(
      new URL(`${ORIGIN}${target}`),
      new Headers({ host: "app.example.com" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    if (p1.kind !== "route") throw new Error(`expected a route, got ${p1.kind}`);
    expect(p1.invocationQuery ?? {}).toEqual(expected);

    const p2 = await createRequestHandler(
      m(),
      null,
    )([
      { key: ":path", value: target },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "app.example.com" },
      { key: "host", value: "app.example.com" },
    ] as HeaderValue[]);
    const set = p2.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
    const query = set.find((h) => h.header?.key === "x-invoke-query")?.header?.value;
    expect(JSON.parse(query ?? "{}")).toEqual(expected);
  });
});

// Review P2: a headers() Set-Cookie on a Proxy-authored response. Measured on `next start`
// 16.5: a cookie-less Proxy body keeps the configured cookie; a Proxy cookie replaces it.
describe("config Set-Cookie on a Proxy-authored response (both tiers)", () => {
  const cookieManifest = () =>
    manifest({
      routeGraph: {
        ...manifest().routeGraph,
        beforeMiddleware: [
          {
            source: "/x",
            sourceRegex: "(?i:^\\/x(?:\\/)?$)",
            headers: { "Set-Cookie": "config=1; Path=/", "x-config": "yes" },
          },
        ],
      },
    });
  function cookieProxy(cookie: string | undefined) {
    const handler = vi.fn(async () => {
      const response = new Response("hello", { status: 202 });
      if (cookie) response.headers.append("set-cookie", cookie);
      return response;
    });
    return { handler, default: vi.fn() };
  }
  async function bothTiers(cookie: string | undefined) {
    const p1 = await createLocalResolver(cookieManifest(), cookieProxy(cookie)).resolve(
      new URL(`${ORIGIN}/x`),
      new Headers({ host: "app.example.com" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    if (p1.kind !== "middleware-response") throw new Error(`expected a middleware response`);
    // dispatch.ts writes config headers under the middleware's own: a Proxy cookie replaces.
    const p1Cookies =
      p1.response.headers.getSetCookie().length > 0
        ? p1.response.headers.getSetCookie()
        : (p1.resolvedHeaders?.getSetCookie() ?? []);
    const p2 = await createRequestHandler(
      cookieManifest(),
      cookieProxy(cookie),
    )([
      { key: ":path", value: "/x" },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "app.example.com" },
      { key: "host", value: "app.example.com" },
    ] as HeaderValue[]);
    const set = p2.immediateResponse?.headers?.setHeaders ?? [];
    return {
      p1Cookies,
      p2Status: p2.immediateResponse?.status?.code,
      p2Cookies: set.filter((h) => h.header?.key === "set-cookie").map((h) => h.header?.value),
      p2Config: set.find((h) => h.header?.key === "x-config")?.header?.value,
    };
  }

  it("keeps the configured cookie when Proxy sets none", async () => {
    const r = await bothTiers(undefined);
    expect(r.p1Cookies).toEqual(["config=1; Path=/"]);
    expect(r.p2Status).toBe(202);
    expect(r.p2Cookies).toEqual(["config=1; Path=/"]);
    expect(r.p2Config).toBe("yes");
  });

  it("lets a Proxy cookie replace the configured ones", async () => {
    const r = await bothTiers("mw=1; Path=/");
    expect(r.p1Cookies).toEqual(["mw=1; Path=/"]);
    expect(r.p2Cookies).toEqual(["mw=1; Path=/"]);
    expect(r.p2Config).toBe("yes");
  });
});

// Only the rewrite @next/routing actually
// APPLIED may shape the query: an inactive conditional rule (failed `has`) or a later rule that
// never ran must not, even when its own regex matches the pathname and its decoded capture happens
// to equal the value. Captures inside literal text (`prefix-:slug`) and inside repeated keys are
// raw too, and a chained rewrite's captures come from the pathname IT matched. Expected values
// recorded on a production `next start` 16.5.0 of a fixture with exactly these rewrites.
describe("only applied rewrites shape the query, with next start's raw values (both tiers)", () => {
  const require = createRequire(import.meta.url);
  const { convertRewrites } = require("next/dist/compiled/@vercel/routing-utils") as {
    convertRewrites: (
      rewrites: { source: string; destination: string; has?: unknown[] }[],
      internal: string[],
    ) => { src: string; dest: string; has?: unknown[] }[];
  };
  const compile = (rewrites: { source: string; destination: string; has?: unknown[] }[]) =>
    rewrites.map((rewrite) => {
      const [compiled] = convertRewrites([rewrite], ["nextInternalLocale"]);
      const tag = appendedArrayParams(rewrite.source, rewrite.destination);
      return {
        source: rewrite.source,
        sourceRegex: compiled!.src,
        destination: compiled!.dest,
        ...(rewrite.has ? { has: rewrite.has } : {}),
        ...(tag.length > 0 ? { appendedArrayParams: tag } : {}),
      };
    });
  const beforeFiles = compile([{ source: "/chain/:x", destination: "/chained/:x" }]);
  const afterFiles = compile([
    {
      source: "/inactive/:slug",
      destination: "/api/echo?slug=:slug",
      has: [{ type: "header", key: "x-never", value: "yes" }],
    },
    { source: "/inactive/:slug", destination: "/api/echo?slug=a%2Fb" },
    { source: "/unreachable/:slug", destination: "/api/echo?slug=a%2Fb" },
    { source: "/unreachable/:slug", destination: "/api/echo?slug=:slug" },
    { source: "/prefix/:slug", destination: "/api/echo?slug=prefix-:slug" },
    { source: "/repeat/:slug", destination: "/api/echo?x=:slug&x=lit" },
    { source: "/chained/:y", destination: "/api/echo?y=:y" },
    { source: "/r/:slug", destination: "/api/echo?slug=:slug" },
  ]);
  const m = () =>
    manifest({
      middleware: null,
      routeGraph: {
        ...manifest().routeGraph,
        beforeMiddleware: [],
        beforeFiles,
        afterFiles,
        fallback: [],
      },
    });

  // [request, `next start` req.query] — /tmp/k8s-impl-scripts/next-probe2.log
  const measured: [string, Record<string, string | string[]>][] = [
    ["/inactive/a%2Fb", { slug: "a/b" }],
    ["/unreachable/a%2Fb", { slug: "a/b" }],
    ["/unreachable/x+y", { slug: "a/b" }],
    ["/prefix/a%2Fb", { slug: "prefix-a%2Fb" }],
    ["/prefix/a+b", { slug: "prefix-a+b" }],
    ["/repeat/a%2Fb", { x: ["a%2Fb", "lit"], slug: "a%2Fb" }],
    ["/chain/q%2B1", { y: "q%2B1" }],
    ["/chain/a%2Fb", { y: "a%2Fb" }],
    // what a client sends can neither claim nor hide a rewrite, and stays its own
    // query data (/tmp/k8s-impl-scripts/next-probe4.log). `_nxtRw<n>` was the old fixed marker.
    ["/inactive/a%2Fb?_nxtRw0=1", { _nxtRw0: "1", slug: "a/b" }],
    ["/r/a%2Fb?_nxtRw999=1", { _nxtRw999: "1", slug: "a%2Fb" }],
    ["/prefix/a%2Fb?_nxtRw999=1", { _nxtRw999: "1", slug: "prefix-a%2Fb" }],
    ["/inactive/a&_nxtRw0=1", { slug: "a/b" }],
    // A capture holding `&` is one value; the pairs @next/routing split it into are not keys.
    ["/r/a&_nxtRw999=1", { slug: "a&_nxtRw999=1" }],
    ["/r/a&x=1?x=2", { x: "2", slug: "a&x=1" }],
    ["/repeat/a&x=9", { x: ["a&x=9", "lit"], slug: "a&x=9" }],
  ];

  it.each(measured)("%s", async (target, expected) => {
    const p1 = await createLocalResolver(m()).resolve(
      new URL(`${ORIGIN}${target}`),
      new Headers({ host: "app.example.com" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    if (p1.kind !== "route") throw new Error(`expected a route, got ${p1.kind}`);
    expect(p1.invocationQuery ?? {}).toEqual(expected);
    // The provenance markers never leave the adapter.
    expect(p1.invokePath ?? "").not.toContain(MARKER);

    const p2 = await createRequestHandler(
      m(),
      null,
    )([
      { key: ":path", value: target },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "app.example.com" },
      { key: "host", value: "app.example.com" },
    ] as HeaderValue[]);
    const set = p2.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
    const query = set.find((h) => h.header?.key === "x-invoke-query")?.header?.value;
    expect(JSON.parse(query ?? "{}")).toEqual(expected);
    for (const h of set) expect(h.header?.value ?? "").not.toContain(MARKER);
  });

  it("keeps the active conditional rule's raw capture when its condition holds", async () => {
    const p1 = await createLocalResolver(m()).resolve(
      new URL(`${ORIGIN}/inactive/a%2Fb`),
      new Headers({ host: "app.example.com", "x-never": "yes" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    if (p1.kind !== "route") throw new Error(`expected a route, got ${p1.kind}`);
    expect(p1.invocationQuery).toEqual({ slug: "a%2Fb" });
  });
});

// multiple configured cookies. The build gives each its own key
// (manifest.ts separateConfigSetCookies); both tiers must hand the client every one, in order,
// as `next start` 16.5 does (`a=1` then `b=2`), for a page and for a cookie-less Proxy body.
describe("every configured cookie reaches the client (both tiers)", () => {
  const separated = () =>
    manifest({
      routeGraph: {
        ...manifest().routeGraph,
        beforeMiddleware: [
          {
            source: "/two-rules",
            sourceRegex: "(?i:^\\/two-rules(?:\\/)?$)",
            headers: { "x-adapter-k8s-config-set-cookie-0000": "a=1; Path=/" },
          },
          {
            source: "/two-rules",
            sourceRegex: "(?i:^\\/two-rules(?:\\/)?$)",
            headers: { "x-adapter-k8s-config-set-cookie-0001": "b=2; Path=/", "x-config": "yes" },
          },
          {
            source: "/order/proxy",
            sourceRegex: "(?i:^\\/order\\/proxy(?:\\/)?$)",
            headers: {
              "x-adapter-k8s-config-set-cookie-0002": "c=3; Path=/",
              "x-adapter-k8s-config-set-cookie-0003": "d=4; Path=/",
            },
          },
        ],
      },
      pathnames: ["/two-rules", "/order/proxy", "/api/echo"],
      poolAssignments: { "/two-rules": "default", "/order/proxy": "default" },
    });
  const edge = async (target: string, mw: Record<string, unknown> | null) =>
    createRequestHandler(
      separated(),
      mw,
    )([
      { key: ":path", value: target },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "app.example.com" },
      { key: "host", value: "app.example.com" },
    ] as HeaderValue[]);

  it("keeps both cookies on a routed page", async () => {
    const m = { ...separated(), middleware: null } as RoutingManifest;
    const p1 = await createLocalResolver(m).resolve(
      new URL(`${ORIGIN}/two-rules`),
      new Headers({ host: "app.example.com" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    if (p1.kind !== "route") throw new Error(`expected a route, got ${p1.kind}`);
    expect(p1.resolvedHeaders?.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(p1.resolvedHeaders?.get("x-config")).toBe("yes");
    expect([...(p1.resolvedHeaders?.keys() ?? [])].join()).not.toContain("x-adapter-k8s");

    const p2 = await createRequestHandler(
      m,
      null,
    )([
      { key: ":path", value: "/two-rules" },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "app.example.com" },
      { key: "host", value: "app.example.com" },
    ] as HeaderValue[]);
    const set = p2.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
    const resolved = JSON.parse(
      set.find((h) => h.header?.key === "x-resolved-headers")?.header?.value ?? "{}",
    );
    expect(resolved["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(Object.keys(resolved).join()).not.toContain("x-adapter-k8s");
  });

  it("keeps both cookies on a cookie-less Proxy body", async () => {
    const p1 = await createLocalResolver(separated(), proxyModule().module).resolve(
      new URL(`${ORIGIN}/order/proxy`),
      new Headers({ host: "app.example.com" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    if (p1.kind !== "middleware-response") throw new Error("expected a middleware response");
    expect(p1.resolvedHeaders?.getSetCookie()).toEqual(["c=3; Path=/", "d=4; Path=/"]);

    const p2 = await edge("/order/proxy", proxyModule().module);
    const cookies = (p2.immediateResponse?.headers?.setHeaders ?? [])
      .filter((h) => h.header?.key === "set-cookie")
      .map((h) => h.header?.value);
    expect(cookies).toEqual(["c=3; Path=/", "d=4; Path=/"]);
  });
});

// Next 16.5 e2e param-matching-routing: a rewrite @next/routing applies but cannot resolve. It
// returns no pathname then, and both tiers used to fall back to the ORIGINAL request URL. The
// graph is the one the adapter emits for that fixture (closed routes only match with the draft
// cookie; outputs keyed by decoded pathname). `next start` 16.5, measured on the same app:
// encoded-alias -> 200 `en/hello%20world`, percent-alias -> 200 `en/100%25`, blocked-alias ->
// 404 (and an RSC request signals the rewritten path).
describe("a rewrite routing cannot resolve continues from its destination (both tiers)", () => {
  const draftOnly = [{ type: "cookie" as const, key: "__prerender_bypass", value: "preview-id" }];
  const outputs = [
    "/en/closed/known",
    "/en/closed/hello world",
    "/en/closed/100%",
    "/en/catalog/[top]/items/[bottom]",
    "/[lang]/catalog/[top]/items/[bottom]",
    "/[lang]/closed/[slug]",
  ];
  const m = () =>
    manifest({
      middleware: null,
      routeGraph: {
        ...manifest().routeGraph,
        beforeMiddleware: [],
        afterFiles: [
          {
            source: "/en/closed/encoded-alias",
            sourceRegex: "(?i:^\\/en\\/closed\\/encoded-alias(?:\\/)?$)",
            destination: "/en/closed/hello%20world",
          },
          {
            source: "/en/closed/percent-alias",
            sourceRegex: "(?i:^\\/en\\/closed\\/percent-alias(?:\\/)?$)",
            destination: "/en/closed/100%25",
          },
          {
            source: "/en/catalog/blocked-alias/items/:bottom",
            sourceRegex: "(?i:^\\/en\\/catalog\\/blocked-alias\\/items(?:\\/([^\\/]+?))(?:\\/)?$)",
            destination: "/fr/catalog/novel-top/items/$1",
          },
          {
            source: "/en/closed/alias",
            sourceRegex: "(?i:^\\/en\\/closed\\/alias(?:\\/)?$)",
            destination: "/en/closed/known",
          },
        ],
        dynamicRoutes: [
          {
            source: "/en/catalog/[top]/items/[bottom]",
            sourceRegex:
              "^[/]?/en/catalog/(?<nxtPtop>[^/]+?)/items/(?<nxtPbottom>[^/]+?)(\\.rsc|\\.segments/.+\\.segment\\.rsc|)(?:/)?$",
            destination:
              "/en/catalog/[top]/items/[bottom]$3?nxtPtop=$nxtPtop&nxtPbottom=$nxtPbottom",
          },
          {
            source: "/[lang]/catalog/[top]/items/[bottom]",
            sourceRegex:
              "^[/]?/(?<nxtPlang>[^/]+?)/catalog/(?<nxtPtop>[^/]+?)/items/(?<nxtPbottom>[^/]+?)(\\.rsc|\\.segments/.+\\.segment\\.rsc|)(?:/)?$",
            destination:
              "/[lang]/catalog/[top]/items/[bottom]$4?nxtPlang=$nxtPlang&nxtPtop=$nxtPtop&nxtPbottom=$nxtPbottom",
            has: draftOnly,
          },
          {
            source: "/[lang]/closed/[slug]",
            sourceRegex:
              "^[/]?/(?<nxtPlang>[^/]+?)/closed/(?<nxtPslug>[^/]+?)(\\.rsc|\\.segments/.+\\.segment\\.rsc|)(?:/)?$",
            destination: "/[lang]/closed/[slug]$3?nxtPlang=$nxtPlang&nxtPslug=$nxtPslug",
            has: draftOnly,
          },
        ],
        fallback: [],
        rsc: {
          header: "rsc",
          varyHeader:
            "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch",
          prefetchHeader: "next-router-prefetch",
          didPostponeHeader: "x-nextjs-postponed",
          contentTypeHeader: "text/x-component",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentSuffix: ".segment.rsc",
          prefetchSegmentDirSuffix: ".segments",
          clientParamParsing: true,
          dynamicRSCPrerender: true,
        },
      },
      pathnames: outputs,
      poolAssignments: Object.fromEntries(outputs.map((p) => [p, "default"])),
    });

  // [request, output dispatched, handler URL]
  const cases: [string, string, string | undefined][] = [
    ["/en/closed/encoded-alias", "/en/closed/hello world", "/en/closed/hello%20world"],
    ["/en/closed/encoded-alias?q=1", "/en/closed/hello world", "/en/closed/hello%20world?q=1"],
    ["/en/closed/percent-alias", "/en/closed/100%", "/en/closed/100%25"],
    // Not `/en/catalog/[top]/items/[bottom]` with the alias's own params: the rewritten path has
    // no route, so the request 404s there.
    [
      "/en/catalog/blocked-alias/items/rewritten-bottom",
      "/fr/catalog/novel-top/items/rewritten-bottom",
      "/fr/catalog/novel-top/items/rewritten-bottom",
    ],
    // Unchanged: a rewrite routing resolves, and an unresolved request nothing rewrote.
    ["/en/closed/alias", "/en/closed/known", "/en/closed/known"],
    ["/en/closed/hello%20world", "/en/closed/hello world", undefined],
    ["/en/nothing-here", "/en/nothing-here", undefined],
  ];

  it.each(cases)("%s", async (target, output, invokePath) => {
    const { result } = await phase1(target, m());
    if (result.kind !== "route") throw new Error(`expected a route, got ${result.kind}`);
    expect(result.matchedPathname).toBe(output);
    expect(result.invokePath).toBe(invokePath);
    expect(result.routeMatches ?? null).toBeNull();
    expect(result.resolvedHeaders?.has("x-adapter-k8s-unresolved-pathname") ?? false).toBe(false);

    const { response, dispatch } = await phase2(target, m());
    expect(response.immediateResponse).toBeUndefined();
    expect(dispatch("x-output-id")).toBe(output);
    expect(dispatch("x-invoke-path")).toBe(invokePath);
    expect(dispatch("x-route-matches")).toBeUndefined();
    expect(dispatch("x-resolved-headers") ?? "").not.toContain("x-adapter-k8s-unresolved");
  });

  it("keeps a Pages data request on the rewritten page", async () => {
    const pages = ["/docs/hello world", "/docs/[slug]"];
    const pagesManifest = manifest({
      middleware: null,
      routeGraph: {
        ...manifest().routeGraph,
        beforeMiddleware: [],
        afterFiles: [
          {
            source: "/docs/alias",
            sourceRegex: "(?i:^\\/docs\\/alias(?:\\/)?$)",
            destination: "/docs/hello%20world",
          },
        ],
        fallback: [],
        shouldNormalizeNextData: true,
      },
      pathnames: pages,
      poolAssignments: Object.fromEntries(pages.map((p) => [p, "default"])),
    });
    const target = "/_next/data/build-id/docs/alias.json";
    const { result } = await phase1(target, pagesManifest, { "x-nextjs-data": "1" });
    if (result.kind !== "route") throw new Error(`expected a route, got ${result.kind}`);
    expect(result.matchedPathname).toBe("/docs/hello world");
    const { dispatch } = await phase2(target, pagesManifest, { "x-nextjs-data": "1" });
    expect(dispatch("x-output-id")).toBe("/docs/hello world");
  });

  it("signals the rewritten path to an RSC request, as next start does", async () => {
    const { result } = await phase1("/en/closed/encoded-alias", m(), { rsc: "1" });
    if (result.kind !== "route") throw new Error(`expected a route, got ${result.kind}`);
    expect(result.resolvedHeaders?.get("x-nextjs-rewritten-path")).toBe("/en/closed/hello%20world");

    const { dispatch } = await phase2("/en/closed/encoded-alias", m(), { rsc: "1" });
    expect(JSON.parse(dispatch("x-resolved-headers") ?? "{}")).toMatchObject({
      "x-nextjs-rewritten-path": "/en/closed/hello%20world",
    });
  });
});

// the continuation above must carry the rewrite's destination query too.
// `next start` 16.5 on the probe app (/tmp/k8s-impl-scripts/next-probe4.log): rewrites to
// `/closed/hello%20world`, a page routing only knows by its decoded name; middleware rewrites
// `/mw/:slug` to `/um/:slug` adding `fromMw=1`. Query echoed by the page (its own `name` param
// left out: here the target is a concrete output).
describe("an unresolved rewrite continues with its destination query (both tiers)", () => {
  const require = createRequire(import.meta.url);
  const { convertRewrites } = require("next/dist/compiled/@vercel/routing-utils") as {
    convertRewrites: (
      rewrites: { source: string; destination: string }[],
      internal: string[],
    ) => { src: string; dest: string }[];
  };
  const afterFiles = [
    { source: "/u/:slug", destination: "/closed/hello%20world?assigned=1&slug=:slug" },
    { source: "/ur/:slug", destination: "/closed/hello%20world?x=1&x=:slug" },
    { source: "/ua/:path*", destination: "/closed/hello%20world" },
    { source: "/uo/:slug", destination: "/closed/hello%20world?keep=over" },
    { source: "/um/:slug", destination: "/closed/hello%20world?q=:slug" },
  ].map((rewrite) => {
    const [compiled] = convertRewrites([rewrite], ["nextInternalLocale"]);
    const tag = appendedArrayParams(rewrite.source, rewrite.destination);
    return {
      source: rewrite.source,
      sourceRegex: compiled!.src,
      destination: compiled!.dest,
      ...(tag.length > 0 ? { appendedArrayParams: tag } : {}),
    };
  });
  const m = () =>
    manifest({
      routeGraph: { ...manifest().routeGraph, beforeMiddleware: [], afterFiles, fallback: [] },
      pathnames: ["/", "/closed/hello world"],
      poolAssignments: { "/": "default", "/closed/hello world": "default" },
    });
  /** proxy.js of the probe app: `/mw/x` -> `/um/x` with `fromMw=1`, otherwise next(). */
  function middleware() {
    const handler = vi.fn(async (request: Request) => {
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/mw/")) {
        return new Response(null, { headers: { "x-middleware-next": "1" } });
      }
      url.pathname = `/um/${url.pathname.slice("/mw/".length)}`;
      url.search = url.search ? `${url.search}&fromMw=1` : "?fromMw=1";
      return new Response(null, { headers: { "x-middleware-rewrite": url.toString() } });
    });
    return { handler, default: vi.fn() };
  }

  const measured: [string, Record<string, string | string[]>][] = [
    ["/u/a%2Fb?keep=2", { keep: "2", assigned: "1", slug: "a%2Fb" }],
    ["/ur/a%2Fb", { x: ["1", "a%2Fb"], slug: "a%2Fb" }],
    ["/ua/a/b%2Fc?keep=2", { keep: "2", path: ["a", "b%2Fc"] }],
    ["/ua?keep=2", { keep: "2" }],
    ["/uo/x?keep=2", { keep: "over", slug: "x" }],
    ["/mw/a%2Fb?keep=2", { keep: "2", fromMw: "1", q: "a%2Fb", slug: "a%2Fb" }],
    ["/u/a&assigned=9", { assigned: "1", slug: "a&assigned=9" }],
    ["/u/a+b", { assigned: "1", slug: "a+b" }],
  ];

  it.each(measured)("%s", async (target, expected) => {
    const mw = middleware();
    const p1 = await createLocalResolver(m(), mw).resolve(
      new URL(`${ORIGIN}${target}`),
      new Headers({ host: "app.example.com" }),
      "GET",
      new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
    );
    if (p1.kind !== "route") throw new Error(`expected a route, got ${p1.kind}`);
    expect(p1.matchedPathname).toBe("/closed/hello world");
    expect(p1.invocationQuery ?? {}).toEqual(expected);
    expect(p1.invokePath ?? "").not.toContain(MARKER);
    // One middleware run, however many routing passes the continuation took.
    expect(mw.handler).toHaveBeenCalledTimes(1);

    const edge = middleware();
    const p2 = await createRequestHandler(
      m(),
      edge,
    )([
      { key: ":path", value: target },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "app.example.com" },
      { key: "host", value: "app.example.com" },
    ] as HeaderValue[]);
    const set = p2.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
    const header = (key: string) => set.find((h) => h.header?.key === key)?.header?.value;
    expect(header("x-output-id")).toBe("/closed/hello world");
    expect(JSON.parse(header("x-invoke-query") ?? "{}")).toEqual(expected);
    for (const h of set) expect(h.header?.value ?? "").not.toContain(MARKER);
    expect(edge.handler).toHaveBeenCalledTimes(1);
  });
});
