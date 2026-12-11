import { describe, expect, it } from "vitest";
import { extractRouteParams } from "../../src/pool-server/dispatch.js";
import { createLocalResolver } from "../../src/pool-server/resolve.js";
import { createRequestHandler } from "../../src/routing-service/handler.js";
import type { RoutingManifest } from "../../src/types.js";

function resolveGet(
  resolver: ReturnType<typeof createLocalResolver>,
  pathname: string,
  body = new ReadableStream<Uint8Array>(),
) {
  return resolver.resolve(new URL(pathname, "http://localhost"), new Headers(), "GET", body);
}

const rsc = {
  header: "rsc",
  varyHeader: "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch",
  prefetchHeader: "next-router-prefetch",
  didPostponeHeader: "x-nextjs-postponed",
  contentTypeHeader: "text/x-component",
  suffix: ".rsc",
  prefetchSegmentHeader: "next-router-segment-prefetch",
  prefetchSegmentSuffix: ".segment.rsc",
  prefetchSegmentDirSuffix: ".segments",
  clientParamParsing: false,
  dynamicRSCPrerender: false,
};

function routingManifest({
  routeGraph,
  ...overrides
}: Pick<RoutingManifest, "pathnames" | "poolAssignments"> &
  Partial<Omit<RoutingManifest, "routeGraph">> & {
    routeGraph?: Partial<RoutingManifest["routeGraph"]>;
  }): RoutingManifest {
  return {
    routeGraph: {
      caseSensitive: true,
      beforeMiddleware: [],
      beforeFiles: [],
      afterFiles: [],
      dynamicRoutes: [],
      onMatch: [],
      fallback: [],
      shouldNormalizeNextData: false,
      rsc,
      ...routeGraph,
    },
    i18n: null,
    buildId: "test",
    basePath: "",
    middleware: null,
    pprRoutes: {},
    nextVersion: "16.3.8",
    ...overrides,
  };
}

// Unlike resolve.test.ts, nothing here is mocked: both tiers resolve with real `@next/routing`.
// It locks the compiled route shape emitted by Next for `rewrites: [{ source: "/", ... }]` with
// i18n enabled; mocking this boundary previously hid the index-rewrite regression.
describe("with real @next/routing", () => {
  describe("createLocalResolver with a real routing engine", () => {
    it.each([
      ["/", "en"],
      ["/nl-NL", "nl-NL"],
    ])("resolves an i18n index rewrite for %s", async (pathname, locale) => {
      const manifest: RoutingManifest = routingManifest({
        routeGraph: {
          afterFiles: [
            {
              source: "/:nextInternalLocale(en|nl\\-NL)",
              // The adapter scopes case folding to custom routes so dynamic routes remain
              // case-sensitive through every ordered @next/routing resolution stage.
              sourceRegex: "(?i:^(?:\\/(en|nl\\-NL))(?:\\/)?$)",
              destination: "/$1/company/about-us?nextInternalLocale=$1",
            },
          ],
          dynamicRoutes: [
            {
              source: "/[...slug]",
              sourceRegex: "^[/]?(?<nextLocale>[^/]{1,})/(?<nxtPslug>.+?)(?:/)?$",
              destination: "/$nextLocale/[...slug]?nxtPslug=$nxtPslug",
            },
          ],
        },
        pathnames: ["/[...slug]", "/en/company/about-us", "/nl-NL/company/about-us"],
        i18n: { locales: ["en", "nl-NL"], defaultLocale: "en" },
        buildId: "build-id",
        poolAssignments: {
          "/[...slug]": "default",
          "/en/company/about-us": "default",
          "/nl-NL/company/about-us": "default",
        },
      });

      const result = await resolveGet(createLocalResolver(manifest), `${pathname}`);

      expect(result.kind).toBe("route");
      if (result.kind === "route") {
        expect(result.matchedPathname).toBe(`/${locale}/company/about-us`);
        expect(result.invokePath).toBe(
          `${locale === "en" ? "" : `/${locale}`}/company/about-us?nextInternalLocale=${locale}`,
        );
      }
    });

    it.each([
      ["/en", { locale: "en" }],
      ["/en/books/new", { locale: "en", slug: ["books", "new"] }],
      ["/en/%5B%5B...slug%5D%5D", { locale: "en", slug: ["[[...slug]]"] }],
    ])("preserves real optional catch-all resolution for %s", async (pathname, expected) => {
      const template = "/[locale]/[[...slug]]";
      const manifest: RoutingManifest = routingManifest({
        routeGraph: {
          dynamicRoutes: [
            {
              source: template,
              sourceRegex: "^/(?<nxtPlocale>[^/]+?)(?:/(?<nxtPslug>.+?))?(?:/)?$",
              destination: "/[locale]/[[...slug]]?nxtPlocale=$nxtPlocale&nxtPslug=$nxtPslug",
            },
          ],
        },
        pathnames: [template],
        poolAssignments: { [template]: "default" },
      });
      const result = await resolveGet(createLocalResolver(manifest), `${pathname}`);
      expect(result.kind).toBe("route");
      if (result.kind === "route") {
        expect(extractRouteParams(template, result.routeMatches, pathname)).toEqual(expected);
      }
    });

    it("keeps custom routes insensitive and filesystem dynamic routes sensitive by default", async () => {
      const manifest: RoutingManifest = routingManifest({
        routeGraph: {
          afterFiles: [
            {
              source: "/rewrite",
              sourceRegex: "(?i:^\\/rewrite(?:\\/)?$)",
              destination: "/blog/rewritten",
            },
          ],
          dynamicRoutes: [
            {
              source: "/blog/[slug]",
              sourceRegex: "^\\/blog\\/([^/]+?)(?:\\/)?$",
              destination: "/blog/[slug]?slug=$1",
            },
          ],
        },
        pathnames: ["/blog/[slug]"],
        buildId: "build-id",
        poolAssignments: { "/blog/[slug]": "default" },
      });
      const resolver = createLocalResolver(manifest);
      const body = () => new ReadableStream<Uint8Array>();

      const custom = await resolveGet(resolver, "/REWRITE", body());
      expect(custom.kind).toBe("route");
      if (custom.kind === "route") expect(custom.matchedPathname).toBe("/blog/[slug]");

      const dynamic = await resolveGet(resolver, "/BLOG/direct", body());
      // The resolver still selects a fail-safe pool when no route matches; the important contract
      // is that it does not dispatch the differently-cased request to the dynamic template.
      expect(dynamic.kind).toBe("route");
      if (dynamic.kind === "route") expect(dynamic.matchedPathname).toBe("/BLOG/direct");

      const sensitiveResolver = createLocalResolver({
        ...manifest,
        routeGraph: {
          ...manifest.routeGraph,
          afterFiles: [
            {
              source: "/rewrite",
              sourceRegex: "^\\/rewrite(?:\\/)?$",
              destination: "/blog/rewritten",
            },
          ],
        },
      });
      const sensitiveCustom = await resolveGet(sensitiveResolver, "/REWRITE", body());
      expect(sensitiveCustom.kind).toBe("route");
      if (sensitiveCustom.kind === "route") {
        expect(sensitiveCustom.matchedPathname).toBe("/REWRITE");
      }
    });

    it("continues ordered rewrites before accepting a case-valid dynamic match", async () => {
      const manifest: RoutingManifest = routingManifest({
        routeGraph: {
          afterFiles: [
            { sourceRegex: "(?i:^/start$)", destination: "/BLOG/x" },
            { sourceRegex: "(?i:^/BLOG/x$)", destination: "/blog/x" },
          ],
          dynamicRoutes: [
            {
              sourceRegex: "^/blog/([^/]+?)$",
              destination: "/blog/[slug]?slug=$1",
            },
          ],
        },
        pathnames: ["/blog/[slug]"],
        buildId: "build-id",
        poolAssignments: { "/blog/[slug]": "default" },
      });
      const result = await resolveGet(createLocalResolver(manifest), "/start");

      expect(result.kind).toBe("route");
      if (result.kind === "route") {
        expect(result.matchedPathname).toBe("/blog/[slug]");
        expect(result.invokePath).toBe("/blog/x?slug=x");
      }
    });
  });

  describe("middleware rewrite status with real routing", () => {
    it.each([200, 401, 403])(
      "preserves explicit status %s through same-deployment continuation",
      async (status) => {
        const manifest: RoutingManifest = routingManifest({
          pathnames: ["/"],
          poolAssignments: { "/": "default" },
          middleware: { filePath: "middleware.js" },
        });
        const resolver = createLocalResolver(manifest, {
          handler: async () =>
            new Response(null, {
              status,
              headers: { "x-middleware-rewrite": "http://localhost/" },
            }),
        });
        const result = await resolveGet(resolver, "/private");
        expect(result.kind).toBe("route");
        if (result.kind === "route") {
          expect(result.invokePath).toBe("/");
          expect(result.responseStatus).toBe(status === 200 ? undefined : status);
        }
        const extension = createRequestHandler(manifest, {
          handler: async () =>
            new Response(null, {
              status,
              headers: { "x-middleware-rewrite": "http://localhost/" },
            }),
        });
        const response = await extension([
          { key: ":path", value: "/private" },
          { key: ":method", value: "GET" },
          { key: ":scheme", value: "http" },
          { key: ":authority", value: "localhost" },
        ]);
        const statusHeader = response.requestHeaders?.response?.headerMutation?.setHeaders?.find(
          (entry) => entry.header.key === "x-mw-response-status",
        );
        expect(statusHeader?.header.value).toBe(status === 200 ? undefined : String(status));
      },
    );
  });

  describe("RSC prefix-rewrite root-param recovery (proxy-prefix-rewrite-prefetch-loop)", () => {
    const manifest: RoutingManifest = routingManifest({
      routeGraph: {
        dynamicRoutes: [
          {
            source: "/en/[...pages]",
            sourceRegex: "^/en/(?<nxtPpages>.+?)(\\.rsc|\\.segments/.+\\.segment\\.rsc|)(?:/)?$",
            destination: "/en/[...pages]$2?nxtPpages=$nxtPpages",
          },
          {
            source: "/[locale]/[...pages]",
            sourceRegex:
              "^/(?<nxtPlocale>[^/]+?)/(?<nxtPpages>.+?)(\\.rsc|\\.segments/.+\\.segment\\.rsc|)(?:/)?$",
            destination: "/[locale]/[...pages]$3?nxtPlocale=$nxtPlocale&nxtPpages=$nxtPpages",
          },
        ],
      },
      pathnames: [
        "/[locale]/[...pages]",
        "/en/[...pages]",
        "/en/[...pages].rsc",
        "/en/[...pages].segments/_tree.segment.rsc",
      ],
      poolAssignments: {
        "/[locale]/[...pages]": "default",
        "/en/[...pages]": "default",
        "/en/[...pages].rsc": "default",
        "/en/[...pages].segments/_tree.segment.rsc": "default",
      },
      middleware: { filePath: "middleware.js" },
      nextVersion: "16.5.0",
    });

    const prefixMiddleware = {
      handler: async (request: Request) => {
        const u = new URL(request.url);
        if (u.pathname.startsWith("/en")) {
          return new Response(null, { headers: { "x-middleware-next": "1" } });
        }
        u.pathname = `/en${u.pathname}`;
        return new Response(null, {
          headers: {
            "x-middleware-rewrite": u.toString(),
            "x-nextjs-rewritten-path": u.pathname,
          },
        });
      },
    };

    it("emits invokePath on both tiers for a same-origin RSC middleware rewrite so root params come from the destination", async () => {
      const resolver = createLocalResolver(manifest, prefixMiddleware);
      const local = await resolver.resolve(
        new URL("http://localhost/one/two?_rsc=YlEEoUzFwklQcfa8"),
        new Headers({ rsc: "1" }),
        "GET",
        new ReadableStream<Uint8Array>(),
      );
      expect(local.kind).toBe("route");
      if (local.kind !== "route") return;
      expect(local.matchedPathname).toBe("/en/[...pages].rsc");
      expect(local.invokePath).toBe("/en/one/two");
      expect(local.resolvedHeaders?.get("x-nextjs-rewritten-path")).toBe("/en/one/two");
      expect(
        extractRouteParams(
          "/[locale]/[...pages]",
          local.routeMatches,
          local.invokePath,
          "manifest",
        ),
      ).toEqual({ locale: "en", pages: ["one", "two"] });

      const extension = createRequestHandler(manifest, prefixMiddleware);
      const extRes = await extension([
        { key: ":path", value: "/one/two?_rsc=YlEEoUzFwklQcfa8" },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "http" },
        { key: ":authority", value: "localhost" },
        { key: "rsc", value: "1" },
      ]);
      const setHeaders = new Map(
        (extRes.requestHeaders?.response?.headerMutation?.setHeaders ?? []).map((entry) => [
          entry.header.key,
          entry.header.value,
        ]),
      );
      expect(setHeaders.get("x-output-id")).toBe("/en/[...pages].rsc");
      expect(setHeaders.get("x-invoke-path")).toBe("/en/one/two");
      const extRouteMatches = JSON.parse(setHeaders.get("x-route-matches") ?? "null");
      expect(
        extractRouteParams(
          "/[locale]/[...pages]",
          extRouteMatches,
          setHeaders.get("x-invoke-path"),
          "manifest",
        ),
      ).toEqual({ locale: "en", pages: ["one", "two"] });
      const resolvedHeaders = JSON.parse(setHeaders.get("x-resolved-headers") ?? "{}");
      expect(resolvedHeaders["x-nextjs-rewritten-path"]).toBe("/en/one/two");
    });

    it("emits invokePath on both tiers for an RSC segment prefetch behind a proxy prefix rewrite", async () => {
      const resolver = createLocalResolver(manifest, prefixMiddleware);
      const local = await resolver.resolve(
        new URL("http://localhost/one/two?_rsc=AkPOxcGyhDQw_6hH"),
        new Headers({ rsc: "1", "next-router-segment-prefetch": "/_tree" }),
        "GET",
        new ReadableStream<Uint8Array>(),
      );
      expect(local.kind).toBe("route");
      if (local.kind !== "route") return;
      expect(local.matchedPathname).toBe("/en/[...pages].segments/_tree.segment.rsc");
      expect(local.invokePath).toBe("/en/one/two");
      expect(
        extractRouteParams(
          "/[locale]/[...pages]",
          local.routeMatches,
          local.invokePath,
          "manifest",
        ),
      ).toEqual({ locale: "en", pages: ["one", "two"] });

      const extension = createRequestHandler(manifest, prefixMiddleware);
      const extRes = await extension([
        { key: ":path", value: "/one/two?_rsc=AkPOxcGyhDQw_6hH" },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "http" },
        { key: ":authority", value: "localhost" },
        { key: "rsc", value: "1" },
        { key: "next-router-segment-prefetch", value: "/_tree" },
      ]);
      const setHeaders = new Map(
        (extRes.requestHeaders?.response?.headerMutation?.setHeaders ?? []).map((entry) => [
          entry.header.key,
          entry.header.value,
        ]),
      );
      expect(setHeaders.get("x-output-id")).toBe("/en/[...pages].segments/_tree.segment.rsc");
      expect(setHeaders.get("x-invoke-path")).toBe("/en/one/two");
    });

    it("agrees across direct same-origin and 127.0.0.1→localhost same-deployment continuation", async () => {
      const loopbackMiddleware = {
        handler: async (request: Request) => {
          const u = new URL(request.url);
          u.hostname = "localhost";
          u.pathname = `/en${u.pathname}`;
          return new Response(null, {
            headers: {
              "x-middleware-rewrite": u.toString(),
              "x-nextjs-rewritten-path": u.pathname,
            },
          });
        },
      };
      const resolver = createLocalResolver(manifest, loopbackMiddleware);
      const local = await resolver.resolve(
        new URL("http://127.0.0.1/one/two?_rsc=YlEEoUzFwklQcfa8"),
        new Headers({ rsc: "1" }),
        "GET",
        new ReadableStream<Uint8Array>(),
      );
      expect(local.kind).toBe("route");
      if (local.kind !== "route") return;
      expect(local.matchedPathname).toBe("/en/[...pages].rsc");
      expect(local.invokePath).toBe("/en/one/two");
      expect(
        extractRouteParams(
          "/[locale]/[...pages]",
          local.routeMatches,
          local.invokePath,
          "manifest",
        ),
      ).toEqual({ locale: "en", pages: ["one", "two"] });
    });

    it("leaves invokePath undefined for a non-rewritten RSC control carrying ?_rsc", async () => {
      const resolver = createLocalResolver(manifest, prefixMiddleware);
      const local = await resolver.resolve(
        new URL("http://localhost/en/one/two?tab=1&_rsc=zz"),
        new Headers({ rsc: "1" }),
        "GET",
        new ReadableStream<Uint8Array>(),
      );
      expect(local.kind).toBe("route");
      if (local.kind !== "route") return;
      expect(local.matchedPathname).toBe("/en/[...pages].rsc");
      expect(local.invokePath).toBeUndefined();
      expect(local.resolvedHeaders?.get("x-nextjs-rewritten-path")).toBeNull();
      expect(
        extractRouteParams("/[locale]/[...pages]", local.routeMatches, "/en/one/two", "manifest"),
      ).toEqual({ locale: "en", pages: ["one", "two"] });

      const extension = createRequestHandler(manifest, prefixMiddleware);
      const extRes = await extension([
        { key: ":path", value: "/en/one/two?tab=1&_rsc=zz" },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "http" },
        { key: ":authority", value: "localhost" },
        { key: "rsc", value: "1" },
      ]);
      const setHeaders = new Map(
        (extRes.requestHeaders?.response?.headerMutation?.setHeaders ?? []).map((entry) => [
          entry.header.key,
          entry.header.value,
        ]),
      );
      expect(setHeaders.get("x-output-id")).toBe("/en/[...pages].rsc");
      expect(setHeaders.has("x-invoke-path")).toBe(false);
    });

    it("emits invokePath on both tiers for a config rewrite of an RSC request to a partially specialized route", async () => {
      const configRewriteManifest: RoutingManifest = {
        ...manifest,
        middleware: null,
        routeGraph: {
          ...manifest.routeGraph,
          afterFiles: [
            {
              source: "/alias/:path*",
              sourceRegex: "(?i:^\\/alias(?:\\/(.*))?(?:\\/)?$)",
              destination: "/en/$1",
            },
          ],
        },
      };
      const resolver = createLocalResolver(configRewriteManifest);
      const local = await resolver.resolve(
        new URL("http://localhost/alias/one/two?_rsc=cfg123"),
        new Headers({ rsc: "1" }),
        "GET",
        new ReadableStream<Uint8Array>(),
      );
      expect(local.kind).toBe("route");
      if (local.kind !== "route") return;
      expect(local.matchedPathname).toBe("/en/[...pages].rsc");
      expect(local.invokePath).toBe("/en/one/two");
      expect(local.resolvedHeaders?.get("x-nextjs-rewritten-path")).toBe("/en/one/two");
      expect(
        extractRouteParams(
          "/[locale]/[...pages]",
          local.routeMatches,
          local.invokePath,
          "manifest",
        ),
      ).toEqual({ locale: "en", pages: ["one", "two"] });

      const extension = createRequestHandler(configRewriteManifest, null);
      const extRes = await extension([
        { key: ":path", value: "/alias/one/two?_rsc=cfg123" },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "http" },
        { key: ":authority", value: "localhost" },
        { key: "rsc", value: "1" },
      ]);
      const setHeaders = new Map(
        (extRes.requestHeaders?.response?.headerMutation?.setHeaders ?? []).map((entry) => [
          entry.header.key,
          entry.header.value,
        ]),
      );
      expect(setHeaders.get("x-output-id")).toBe("/en/[...pages].rsc");
      expect(setHeaders.get("x-invoke-path")).toBe("/en/one/two");
    });
  });
});
