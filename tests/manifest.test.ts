// tests/manifest.test.ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildRoutingManifest,
  collectOutputPathnames,
  separateConfigSetCookies,
} from "../src/manifest.js";
import {
  mockAppPage,
  mockAppRoute,
  mockOutputs,
  mockPrerender,
  mockStaticFile,
  mockRouting,
} from "./helpers/mock-outputs.js";
import type { PoolDefinition } from "../src/types.js";
import { conditionRegex, lookupPool, type RouteHasCondition } from "../src/routing-common.js";

describe("collectOutputPathnames", () => {
  it("collects unique sorted pathnames from all output types", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/about" }), mockAppPage({ pathname: "/" })],
      appRoutes: [mockAppRoute({ pathname: "/api/hello" })],
      staticFiles: [mockStaticFile({ pathname: "/_next/static/chunk.js" })],
    });
    const result = collectOutputPathnames(outputs);
    expect(result).toEqual(["/", "/_next/static/chunk.js", "/about", "/api/hello"]);
  });

  it("adds the public '/' alias for the Pages Router '/index' root output", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/index" }), mockAppPage({ pathname: "/about" })],
    });
    const result = collectOutputPathnames(outputs);
    // both the internal "/index" key and the public "/" the request arrives as
    expect(result).toContain("/");
    expect(result).toContain("/index");
    expect(result).toContain("/about");
  });
});

describe("buildRoutingManifest", () => {
  it("records only the non-default request logging state", () => {
    const page = mockAppPage({ pathname: "/" });
    const common = {
      routing: mockRouting(),
      outputs: mockOutputs({ appPages: [page] }),
      pools: new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [page], config: { routes: ["appPages"] } }],
      ]),
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.3.8",
      projectDir: "/app",
    };

    expect(buildRoutingManifest({ ...common, requestLogging: false }).requestLogging).toBe(false);
    expect(
      buildRoutingManifest({ ...common, requestLogging: true }).requestLogging,
    ).toBeUndefined();
  });

  it("records route maxDuration and pool response-head deadlines", () => {
    const page = mockAppPage({
      pathname: "/reports/[id]",
      config: { maxDuration: 7 } as never,
    });
    const concrete = mockPrerender({
      pathname: "/reports/one",
      parentOutputId: page.id,
      sourcePage: page.pathname,
    });
    const outputs = mockOutputs({ appPages: [page], prerenders: [concrete] });
    const pools = new Map<string, PoolDefinition>([
      [
        "ssr",
        {
          name: "ssr",
          outputs: [page],
          config: { routes: ["appPages"], timeout: 15 },
        },
      ],
    ]);

    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.3.8",
      projectDir: "/app",
    });

    expect(manifest.poolResponseHeadTimeouts).toEqual({ ssr: 15_000 });
    expect(manifest.routeExecutionTimeouts).toEqual({
      "/reports/[id]": 7_000,
      "/reports/one": 7_000,
    });
  });

  describe("middleware runtime", () => {
    const build = (middleware: Record<string, unknown>) => {
      const outputs = mockOutputs({
        appPages: [mockAppPage({ pathname: "/" })],
        middleware: { pathname: "/_middleware", ...middleware } as any,
      });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);
      return buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools,
        buildId: "b",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.5.1",
        projectDir: "/app",
      } as any).middleware;
    };

    it("records a proxy.go executable relative to the app directory, matchers intact", () => {
      const middleware = build({
        filePath: "/app/.next/server/go-proxy-def456",
        runtime: "go",
        config: { matchers: [{ source: "/admin", sourceRegex: "^\\/admin$" }] },
      });
      expect(middleware).toEqual({
        filePath: ".next/server/go-proxy-def456",
        runtime: "go",
        executablePath: ".next/server/go-proxy-def456",
        matchers: [{ regexp: "^\\/admin$", originalSource: "/admin" }],
      });
    });

    it.each([
      [undefined, "nodejs"],
      ["nodejs", "nodejs"],
      ["edge", "edge"],
    ])("keeps runtime %s as %s without an executable path", (runtime, expected) => {
      const middleware = build({
        filePath: "/app/.next/server/middleware.js",
        ...(runtime ? { runtime } : {}),
      });
      expect(middleware?.runtime).toBe(expected);
      expect(middleware).not.toHaveProperty("executablePath");
    });

    it("stops the build on a runtime it does not recognize", () => {
      expect(() => build({ filePath: "/app/.next/server/middleware.js", runtime: "wasm" })).toThrow(
        /Unsupported middleware runtime "wasm"/,
      );
    });
  });

  // REGRESSION: middleware config.matcher must be carried into the routing
  // manifest (build-time sourceRegex -> regexp) so the ext_proc edge can gate
  // middleware. Without it the routing service runs middleware on every path.
  it("extracts middleware matchers (sourceRegex -> regexp) into the manifest", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/" })],
      middleware: {
        pathname: "/_middleware",
        filePath: "/app/.next/server/middleware.js",
        config: {
          matchers: [
            {
              source: "/only-here",
              sourceRegex: "^\\/only-here$",
              has: [{ type: "header", key: "x" }],
            },
            { source: "/other", sourceRegex: "^\\/other$", missing: [{ type: "query", key: "q" }] },
          ],
        },
      } as any,
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    } as any);
    expect(manifest.middleware?.matchers).toEqual([
      {
        regexp: "^\\/only-here$",
        has: [{ type: "header", key: "x" }],
        originalSource: "/only-here",
      },
      { regexp: "^\\/other$", missing: [{ type: "query", key: "q" }], originalSource: "/other" },
    ]);
  });

  // S11 (AVAILABILITY), build-time half. The runtime guard degrades a pathological has/missing
  // pattern to exact string comparison and warns in a pod log — correct, but it narrows middleware
  // coverage silently and in production. The shape is known at build, so the build must fail.
  // See docs/superpowers/specs/2026-07-26-smaller-open-items.md §2.
  describe("pathological has/missing patterns fail the build (S11)", () => {
    function buildWithCondition(cond: RouteHasCondition, field: "has" | "missing" = "has") {
      const outputs = mockOutputs({
        appPages: [mockAppPage({ pathname: "/" })],
        middleware: {
          pathname: "/_middleware",
          filePath: "/app/.next/server/middleware.js",
          config: {
            matchers: [{ source: "/gated", sourceRegex: "^\\/gated$", [field]: [cond] }],
          },
        } as any,
      });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);
      return () =>
        buildRoutingManifest({
          routing: mockRouting(),
          outputs,
          pools,
          buildId: "b",
          basePath: "",
          i18n: null,
          trailingSlash: false,
          nextVersion: "16.2.0",
          projectDir: "/app",
        } as any);
    }

    it("THROWS naming the matcher, the field, the key and the pattern", () => {
      expect(buildWithCondition({ type: "header", key: "x-tier", value: "^(a+)+$" })).toThrow(
        /Middleware matcher "\/gated" has an unevaluatable has\.header condition on "x-tier": "\^\(a\+\)\+\$"/,
      );
    });

    it("explains the consequence rather than just refusing", () => {
      // The message has to say what WOULD have happened, because the failure mode it prevents
      // (exact-match degradation ⇒ middleware skipped for requests that should run it) is not
      // something an author would guess from "invalid pattern".
      expect(buildWithCondition({ type: "header", key: "x", value: "^(a+)+$" })).toThrow(
        /EXACT string comparison, silently narrowing which requests run middleware/,
      );
    });

    it("checks `missing` conditions too, not only `has`", () => {
      expect(buildWithCondition({ type: "cookie", key: "sid", value: "(x*)*" }, "missing")).toThrow(
        /unevaluatable missing\.cookie condition on "sid"/,
      );
    });

    it("rejects quantified alternation before `(a|aa)+` reaches a request value", () => {
      for (const value of ["(a|aa)+", "(aa|a)*", "((?:ab|aba)){2,}"]) {
        expect(buildWithCondition({ type: "query", key: "value", value }), value).toThrow(
          /quantified group containing alternation/,
        );
      }
    });

    it("rejects ambiguous adjacent repetitions found by bounded automaton analysis", () => {
      for (const value of ["a*a*a*a*a*b", "a.*a.*a.*a.*a.*b"]) {
        expect(buildWithCondition({ type: "header", key: "x-value", value }), value).toThrow(
          /bounded automaton analysis/,
        );
      }
    });

    it("allows a presence-only condition (no value is ever compiled)", () => {
      expect(buildWithCondition({ type: "header", key: "x-tier" })).not.toThrow();
    });

    it("allows ordinary patterns, including a single quantifier", () => {
      for (const value of ["beta", "^(beta|canary)$", "^v[0-9]+$", "a+", "^.*$"]) {
        expect(buildWithCondition({ type: "query", key: "flag", value })).not.toThrow();
      }
    });

    // The build check and the runtime guard MUST agree — a build that passes must never hit the
    // degrade path, and a build that fails must be one the runtime would have refused. Pinned by
    // running both predicates over the same corpus rather than by asserting the shared import.
    it("agrees exactly with the runtime guard over a corpus", () => {
      const corpus = [
        "beta",
        "^(beta|canary)$",
        "a+",
        "^v[0-9]+$",
        "^(a+)+$",
        "(x*)*",
        "^(ab+)+$",
        "([0-9]{2,})+",
        "(aa?)+",
        "(a|aa)+",
        "(aa|a)*",
        "((?:ab|aba)){2,}",
        "a*a*a*a*a*b",
        "a.*a.*a.*a.*a.*b",
        "[a-z]+-[0-9]+",
        "^.*$",
      ];
      for (const value of corpus) {
        const buildRejects = (() => {
          try {
            buildWithCondition({ type: "header", key: "k", value })();
            return false;
          } catch {
            return true;
          }
        })();
        // conditionRegex returns null both for "refused" and for "uncompilable"; every corpus
        // entry compiles, so null here means refused.
        const runtimeRefuses = conditionRegex(value) === null;
        expect(runtimeRefuses, `disagreement on ${JSON.stringify(value)}`).toBe(buildRejects);
      }
    });
  });

  it("generates manifest with routeGraph and pool assignments", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/" }), mockAppPage({ pathname: "/about" })],
      appRoutes: [mockAppRoute({ pathname: "/api/hello" })],
    });
    const pools = new Map<string, PoolDefinition>([
      [
        "ssr",
        {
          name: "ssr",
          outputs: [outputs.appPages[0]!, outputs.appPages[1]!],
          config: { routes: ["appPages"] },
        },
      ],
      ["api", { name: "api", outputs: [outputs.appRoutes[0]!], config: { routes: ["appRoutes"] } }],
    ]);
    const routing = mockRouting();
    const manifest = buildRoutingManifest({
      routing,
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.buildId).toBe("test123");
    expect(manifest.poolAssignments).toEqual({
      "/": "ssr",
      "/about": "ssr",
      "/api/hello": "api",
    });
    expect(manifest.routeGraph).toBeDefined();
    expect(manifest.pathnames).toContain("/");
    expect(manifest.pathnames).toContain("/api/hello");
  });

  it("encodes the default insensitive policy only on custom route buckets", () => {
    const routing = mockRouting({
      beforeFiles: [
        { source: "/redir", sourceRegex: "^\\/redir(?:\\/)?$", destination: "/dest", status: 307 },
      ],
      afterFiles: [
        { source: "/rewrite-1", sourceRegex: "^\\/rewrite-1(?:\\/)?$", destination: "/gssp" },
      ],
    });
    const manifest = buildRoutingManifest({
      routing,
      outputs: mockOutputs({}),
      pools: new Map<string, PoolDefinition>(),
      buildId: "test123",
      basePath: "",
      i18n: null,
      caseSensitive: false,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    const rg = manifest.routeGraph as {
      caseSensitive?: boolean;
      afterFiles: Array<{ sourceRegex: string }>;
      beforeFiles: Array<{ sourceRegex: string }>;
    };
    expect(rg.caseSensitive).toBe(true);
    expect(rg.afterFiles[0]!.sourceRegex).toBe("(?i:^\\/rewrite-1(?:\\/)?$)");
    expect(rg.beforeFiles[0]!.sourceRegex).toBe("(?i:^\\/redir(?:\\/)?$)");
    expect(new RegExp(rg.afterFiles[0]!.sourceRegex).test("/Rewrite-1")).toBe(true);
  });

  it("passes the case-sensitive Next config without rewriting any route bucket", () => {
    const routing = mockRouting({
      beforeMiddleware: [{ source: "/bm", sourceRegex: "^\\/bm(?:\\/)?$", destination: "/dest" }],
      beforeFiles: [{ source: "/bf", sourceRegex: "^\\/bf(?:\\/)?$", destination: "/dest" }],
      afterFiles: [{ source: "/af", sourceRegex: "^\\/af(?:\\/)?$", destination: "/dest" }],
      fallback: [{ source: "/fb", sourceRegex: "^\\/fb(?:\\/)?$", destination: "/dest" }],
      onMatch: [{ source: "/om", sourceRegex: "^\\/om(?:\\/)?$", headers: { "x-h": "1" } }],
      dynamicRoutes: [{ source: "/blog/[slug]", sourceRegex: "^\\/blog\\/([^/]+?)(?:\\/)?$" }],
    } as any);
    const manifest = buildRoutingManifest({
      routing,
      outputs: mockOutputs({}),
      pools: new Map<string, PoolDefinition>(),
      buildId: "test123",
      basePath: "",
      i18n: null,
      caseSensitive: true,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    const rg = manifest.routeGraph as typeof manifest.routeGraph &
      Record<
        | "beforeMiddleware"
        | "beforeFiles"
        | "afterFiles"
        | "fallback"
        | "onMatch"
        | "dynamicRoutes",
        Array<{ sourceRegex: string }>
      >;
    expect(rg.caseSensitive).toBe(true);
    for (const bucket of [
      "beforeMiddleware",
      "beforeFiles",
      "afterFiles",
      "fallback",
      "onMatch",
      "dynamicRoutes",
    ] as const) {
      expect(rg[bucket][0]!.sourceRegex.startsWith("(?i:"), bucket).toBe(false);
    }
    expect(new RegExp(rg.beforeMiddleware[0]!.sourceRegex).test("/BM")).toBe(false);
    expect(new RegExp(rg.dynamicRoutes[0]!.sourceRegex).test("/BLOG/x")).toBe(false);
  });

  it("emits sourceRegexes that compile with new RegExp on the deploy runtime", () => {
    // Default custom routes use Node 24 scoped modifiers because @next/routing has only one
    // global case flag. Every emitted image pins that same runtime floor.
    const routing = mockRouting({
      beforeMiddleware: [{ source: "/bm", sourceRegex: "^\\/bm(?:\\/)?$", destination: "/d" }],
      beforeFiles: [{ source: "/bf", sourceRegex: "^\\/bf(?:\\/)?$", destination: "/d" }],
      afterFiles: [{ source: "/af", sourceRegex: "^\\/af(?:\\/)?$", destination: "/d" }],
      fallback: [{ source: "/fb", sourceRegex: "^\\/fb(?:\\/)?$", destination: "/d" }],
      onMatch: [{ source: "/om", sourceRegex: "^\\/om(?:\\/)?$", headers: { "x-h": "1" } }],
      dynamicRoutes: [{ source: "/blog/[slug]", sourceRegex: "^\\/blog\\/([^/]+?)(?:\\/)?$" }],
    } as any);
    const manifest = buildRoutingManifest({
      routing,
      outputs: mockOutputs({
        middleware: {
          pathname: "/_middleware",
          filePath: "/app/.next/server/middleware.js",
          config: { matchers: [{ source: "/m", sourceRegex: "^\\/m$" }] },
        } as any,
      }),
      pools: new Map<string, PoolDefinition>(),
      buildId: "test123",
      basePath: "",
      i18n: null,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });
    const rg = manifest.routeGraph as Record<string, Array<{ sourceRegex?: string }>>;
    const allRegexes = [
      ...["beforeMiddleware", "beforeFiles", "afterFiles", "fallback", "onMatch", "dynamicRoutes"]
        .flatMap((bucket) => rg[bucket] ?? [])
        .map((r) => r.sourceRegex),
      ...(manifest.middleware?.matchers ?? []).map((m) => m.regexp),
    ].filter((r): r is string => typeof r === "string" && r.length > 0);
    expect(allRegexes.length).toBeGreaterThanOrEqual(7);
    for (const regex of allRegexes) {
      expect(() => new RegExp(regex), regex).not.toThrow();
    }
  });

  describe("builtAt determinism (chart-regeneration invariant)", () => {
    // builtAt lands in the chart ConfigMap and every Docker context — a wall-clock
    // stamp makes byte-different charts per regeneration and busts Docker caches.
    const build = (projectDir: string) =>
      buildRoutingManifest({
        routing: mockRouting(),
        outputs: mockOutputs({}),
        pools: new Map<string, PoolDefinition>(),
        buildId: "test123",
        basePath: "",
        i18n: null,
        nextVersion: "16.2.0",
        projectDir,
      });

    let savedEpoch: string | undefined;
    beforeEach(() => {
      savedEpoch = process.env.SOURCE_DATE_EPOCH;
    });
    afterEach(() => {
      if (savedEpoch === undefined) delete process.env.SOURCE_DATE_EPOCH;
      else process.env.SOURCE_DATE_EPOCH = savedEpoch;
    });

    it("stamps builtAt as an ISO timestamp", () => {
      delete process.env.SOURCE_DATE_EPOCH;
      const manifest = build("/app");
      expect(typeof manifest.builtAt).toBe("string");
      expect(Number.isNaN(Date.parse(manifest.builtAt))).toBe(false);
    });

    it("honors SOURCE_DATE_EPOCH (reproducible-builds standard)", () => {
      process.env.SOURCE_DATE_EPOCH = "1750000000";
      const manifest = build("/app");
      expect(manifest.builtAt).toBe(new Date(1750000000 * 1000).toISOString());
    });

    it("anchors builtAt to the .next/BUILD_ID mtime so regeneration is byte-stable", () => {
      delete process.env.SOURCE_DATE_EPOCH;
      const projectDir = mkdtempSync(path.join(os.tmpdir(), "manifest-builtat-"));
      try {
        mkdirSync(path.join(projectDir, ".next"), { recursive: true });
        writeFileSync(path.join(projectDir, ".next", "BUILD_ID"), "test123");
        const past = new Date("2026-01-02T03:04:05Z");
        utimesSync(path.join(projectDir, ".next", "BUILD_ID"), past, past);
        const first = build(projectDir).builtAt;
        const second = build(projectDir).builtAt;
        expect(first).toBe(past.toISOString());
        expect(second).toBe(first);
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    // N50 (review #33): `.next` was hardcoded here too, so with a custom `distDir` the
    // BUILD_ID mtime anchor silently missed and builtAt fell back to Date.now() — the
    // manifest (embedded in the chart ConfigMap AND every Docker context) then differed on
    // every regeneration of the same build.
    it("uses ctx.distDir for the BUILD_ID anchor (custom distDir)", () => {
      delete process.env.SOURCE_DATE_EPOCH;
      const projectDir = mkdtempSync(path.join(os.tmpdir(), "manifest-distdir-"));
      try {
        const distDir = path.join(projectDir, "build");
        mkdirSync(distDir, { recursive: true });
        writeFileSync(path.join(distDir, "BUILD_ID"), "test123");
        const past = new Date("2026-02-03T04:05:06Z");
        utimesSync(path.join(distDir, "BUILD_ID"), past, past);
        const manifest = buildRoutingManifest({
          routing: mockRouting(),
          outputs: mockOutputs({}),
          pools: new Map<string, PoolDefinition>(),
          buildId: "test123",
          basePath: "",
          i18n: null,
          nextVersion: "16.2.0",
          projectDir,
          distDir,
        });
        expect(manifest.builtAt).toBe(past.toISOString());
        expect(manifest.distDir).toBe("build");
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });
  });

  it("rejects pathnames that would break out of the HTTPRoute quoted YAML scalar", () => {
    // poolAssignments keys land in gateway.ts as `path: { value: "<prefix>" }` —
    // a quote/backslash/control char in a page pathname is a chart-YAML injection.
    for (const bad of ['/evil"page', "/evil\\page", "/evil\npage"]) {
      expect(() =>
        buildRoutingManifest({
          routing: mockRouting(),
          outputs: mockOutputs({ appPages: [mockAppPage({ pathname: bad })] }),
          pools: new Map<string, PoolDefinition>(),
          buildId: "test123",
          basePath: "",
          i18n: null,
          nextVersion: "16.2.0",
          projectDir: "/app",
        }),
      ).toThrow(/Unsafe pathname/);
    }
  });

  it("assigns a prerender to its parent route's pool, not the first pool", () => {
    // Multi-pool setup: "web" is first (the default fallback pool), "blog" owns
    // the /blog/[slug] template. A concrete prerender /blog/hello must inherit
    // "blog" via its parentOutputId, not be force-assigned to "web".
    const webPage = mockAppPage({ pathname: "/", id: "/app/page" });
    const blogTemplate = mockAppPage({ pathname: "/blog/[slug]", id: "/app/blog/[slug]" });
    const outputs = mockOutputs({
      appPages: [webPage, blogTemplate],
      prerenders: [
        mockPrerender({
          pathname: "/blog/hello",
          sourcePage: "/blog/[slug]",
          // parentOutputId defaults to `/app/blog/[slug]`, matching blogTemplate.id
        }),
      ],
    });
    const pools = new Map<string, PoolDefinition>([
      ["web", { name: "web", outputs: [webPage], config: { routes: ["appPages"] } }],
      ["blog", { name: "blog", outputs: [blogTemplate], config: { routes: ["/blog/**"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.poolAssignments["/blog/hello"]).toBe("blog");
  });

  it("detects PPR routes from prerenders", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/dashboard" })],
      prerenders: [
        mockPrerender({
          pathname: "/dashboard",
          // @ts-ignore - mock property
          parentOutputId: "/app/dashboard",
          fallback: {
            filePath: "/app/dist/dashboard.html",
            postponedState: "abc123",
          },
          config: { renderingMode: "PARTIALLY_STATIC" as any },
        }),
      ],
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.pprRoutes["/dashboard"]).toEqual({
      postponedState: "abc123",
      fallbackFilePath: "dist/dashboard.html",
    });
  });

  it("captures shell cache tags + revalidate/expire from fallback.initialHeaders", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/dashboard" })],
      prerenders: [
        mockPrerender({
          pathname: "/dashboard",
          // @ts-ignore - mock property
          parentOutputId: "/app/dashboard",
          fallback: {
            filePath: "/app/dist/dashboard.html",
            postponedState: "abc123",
            // @ts-ignore - mock property
            initialHeaders: { "x-next-cache-tags": "_N_T_/layout,_N_T_/page,_N_T_/dashboard" },
            initialRevalidate: 60,
            initialExpiration: 300,
          },
          config: { renderingMode: "PARTIALLY_STATIC" as any },
        }),
      ],
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.pprRoutes["/dashboard"]).toEqual({
      postponedState: "abc123",
      fallbackFilePath: "dist/dashboard.html",
      initialHeaders: { "x-next-cache-tags": "_N_T_/layout,_N_T_/page,_N_T_/dashboard" },
      tags: ["_N_T_/layout", "_N_T_/page", "_N_T_/dashboard"],
      revalidate: 60,
      expire: 300,
    });
  });

  it("excludes PPR routes when postponedState or filePath is missing", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/partial" })],
      prerenders: [
        mockPrerender({
          pathname: "/partial",
          // @ts-ignore - mock property
          parentOutputId: "/app/partial",
          fallback: {
            filePath: undefined,
            postponedState: undefined,
          },
          config: { renderingMode: "PARTIALLY_STATIC" as any },
        }),
      ],
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.pprRoutes["/partial"]).toBeUndefined();
  });

  // N16: `pprRoutes` only carries routes whose build emitted a fallback shell. A PPR-capable
  // route with `fallback: null` still answers with a postponed shell in minimal mode (measured:
  // 1705 B + `x-nextjs-postponed: 1`, no `$RC(` resume, vs `next start`'s 7973 B complete
  // document), so the pool needs a separate list. It is keyed by template with the prerender
  // manifest's `fallbackRootParams` attached, because only the root-param flavour may run
  // NON-minimal — see the RoutingManifest doc comment.
  describe("pprCapableRoutes (N16)", () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-ppr-capable-"));
      mkdirSync(path.join(dir, ".next"), { recursive: true });
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    function writePrerenderManifest(manifest: {
      dynamicRoutes?: Record<string, { fallbackRootParams?: unknown }>;
      routes?: Record<string, unknown>;
    }) {
      writeFileSync(
        path.join(dir, ".next", "prerender-manifest.json"),
        JSON.stringify(manifest),
        "utf-8",
      );
    }

    // N16b: the real adapter output always pairs a PARTIALLY_STATIC template with a same-`groupId`
    // `.rsc` PRERENDER sibling that carries the postponed state
    // (build-complete.js:986-991) — the sibling has a `fallback` object with NO `filePath`.
    // These helpers make the fixtures model that pairing, including DISTINCT groupIds per group:
    // `mockPrerender` otherwise defaults groupId to `sourcePage`, which would put a template and
    // its concrete generateStaticParams instances in one group and let a concrete param's
    // postponed state answer for the template.
    function template(
      pathname: string,
      groupId: number,
      overrides: Record<string, unknown> = {},
    ): ReturnType<typeof mockPrerender> {
      return mockPrerender({
        pathname,
        sourcePage: pathname,
        // @ts-ignore - mock property
        groupId,
        // @ts-ignore - mock property
        fallback: null,
        config: { renderingMode: "PARTIALLY_STATIC" as any },
        ...overrides,
      });
    }

    // The sibling upstream emits at build-complete.js:986-991: `filePath: undefined`, and
    // `postponedState: meta.postponed` — present only when the build render postponed.
    function rscSibling(
      pathname: string,
      groupId: number,
      postponedState: string | undefined,
    ): ReturnType<typeof mockPrerender> {
      return mockPrerender({
        pathname: `${pathname}.rsc`,
        sourcePage: pathname,
        // @ts-ignore - mock property
        groupId,
        fallback: { filePath: undefined, postponedState } as any,
        config: { renderingMode: "PARTIALLY_STATIC" as any },
      });
    }

    function build(prerenders: ReturnType<typeof mockPrerender>[], basePath = "") {
      const outputs = mockOutputs({
        appPages: [mockAppPage({ pathname: "/x/[id]" })],
        prerenders,
      });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);
      return buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools,
        buildId: "test123",
        basePath,
        i18n: null,
        nextVersion: "16.2.0",
        projectDir: dir,
      });
    }

    it("includes a PARTIALLY_STATIC template with fallback: null, which pprRoutes omits", () => {
      writePrerenderManifest({ dynamicRoutes: { "/x/[id]": { fallbackRootParams: [] } } });
      const manifest = build([template("/x/[id]", 1), rscSibling("/x/[id]", 1, undefined)]);
      expect(manifest.pprCapableRoutes).toEqual({
        "/x/[id]": { rootParams: [] },
      });
      expect(manifest.pprRoutes["/x/[id]"]).toBeUndefined();
    });

    // The ROOT params that stopped the build from emitting a shell travel with the entry: they
    // are the only reason the pool may run such a route non-minimal, because upstream keeps
    // unknown root branches blocking and renders a runtime shell per root-param value.
    it("carries the prerender manifest's fallbackRootParams", () => {
      writePrerenderManifest({
        dynamicRoutes: { "/[lang]/x/[id]": { fallbackRootParams: ["lang"] } },
      });
      const manifest = build([
        template("/[lang]/x/[id]", 1),
        rscSibling("/[lang]/x/[id]", 1, undefined),
      ]);
      expect(manifest.pprCapableRoutes).toEqual({
        "/[lang]/x/[id]": { rootParams: ["lang"] },
      });
    });

    // prerender-manifest.json keys routes without the basePath; adapter outputs carry it. A raw
    // lookup missed every template of a basePath app (Next 16.5 e2e adapter-route-navigation).
    it("matches prerender-manifest routes under a basePath", () => {
      writePrerenderManifest({
        dynamicRoutes: { "/[team]/x/[id]": { fallbackRootParams: ["team"] } },
      });
      const manifest = build(
        [template("/base/[team]/x/[id]", 1), rscSibling("/base/[team]/x/[id]", 1, undefined)],
        "/base",
      );
      expect(manifest.pprCapableRoutes).toEqual({
        "/base/[team]/x/[id]": { rootParams: ["team"] },
      });
    });

    it("matches basePath-prefixed output pathnames against the basePath-free manifest", () => {
      // build-complete.ts prefixes output pathnames with basePath; prerender-manifest keys are
      // unprefixed (G10).
      writePrerenderManifest({
        dynamicRoutes: { "/[lang]/x/[id]": { fallbackRootParams: ["lang"] } },
      });
      const outputs = mockOutputs({
        appPages: [mockAppPage({ pathname: "/docs/[lang]/x/[id]" })],
        prerenders: [
          template("/docs/[lang]/x/[id]", 1),
          rscSibling("/docs/[lang]/x/[id]", 1, undefined),
        ],
      });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);
      const manifest = buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools,
        buildId: "test123",
        basePath: "/docs",
        i18n: null,
        nextVersion: "16.2.0",
        projectDir: dir,
      });
      expect(manifest.pprCapableRoutes).toEqual({
        "/docs/[lang]/x/[id]": { rootParams: ["lang"] },
      });
    });

    // DISJOINT from pprRoutes, not a superset: a shell-bearing entry is already driven
    // non-minimal via handlerPprInfo.
    it("EXCLUDES routes that already have a build-emitted shell (disjoint from pprRoutes)", () => {
      writePrerenderManifest({ dynamicRoutes: { "/x/[id]": { fallbackRootParams: [] } } });
      const manifest = build([
        template("/x/[id]", 1, {
          fallback: { filePath: "/app/dist/x.html", postponedState: "abc" },
        }),
        rscSibling("/x/[id]", 1, "abc"),
      ]);
      expect(manifest.pprCapableRoutes).toEqual({});
      expect(manifest.pprRoutes["/x/[id]"]).toBeDefined();
    });

    // Only prerender-manifest `dynamicRoutes` members are TEMPLATES. Concrete
    // generateStaticParams instances (`routes`) and the `.rsc`/`.segments/` flight variants are
    // PARTIALLY_STATIC with no fallback of their own; listing them flipped them to non-minimal,
    // which resumed fallback shells upstream expects NOT to be resumed
    // (app-dir/fallback-shells regressed 5 tests).
    it("excludes concrete prerenders and the .rsc / .segments/ flight variants", () => {
      writePrerenderManifest({
        dynamicRoutes: { "/x/[id]": { fallbackRootParams: [] } },
        routes: { "/x/foo": {} },
      });
      const manifest = build([
        template("/x/[id]", 1),
        rscSibling("/x/[id]", 1, undefined),
        // The concrete instance lives in its OWN group (upstream increments prerenderGroupId per
        // route), which is what keeps its postponed state out of the template's flag.
        mockPrerender({
          pathname: "/x/foo",
          sourcePage: "/x/[id]",
          // @ts-ignore - mock property
          groupId: 2,
          // @ts-ignore - mock property
          fallback: null,
          config: { renderingMode: "PARTIALLY_STATIC" as any },
        }),
        mockPrerender({
          pathname: "/x/[id].segments/_tree.segment.rsc",
          sourcePage: "/x/[id]",
          // @ts-ignore - mock property
          groupId: 1,
          // @ts-ignore - mock property
          fallback: null,
          config: { renderingMode: "PARTIALLY_STATIC" as any },
        }),
      ]);
      expect(manifest.pprCapableRoutes).toEqual({
        "/x/[id]": { rootParams: [] },
      });
    });

    it("excludes non-PPR rendering modes", () => {
      writePrerenderManifest({ dynamicRoutes: { "/x/[id]": { fallbackRootParams: [] } } });
      const manifest = build([
        template("/x/[id]", 1, { config: { renderingMode: "STATIC" as any } }),
      ]);
      expect(manifest.pprCapableRoutes).toEqual({});
    });

    // Missing/unreadable manifest must fail toward minimal mode (pre-N16 behavior), never
    // toward "every PPR route is root-param-capable".
    it("is empty when the prerender manifest is absent", () => {
      const manifest = build([template("/x/[id]", 1)]);
      expect(manifest.pprCapableRoutes).toEqual({});
    });
  });

  it("places rsc inside routeGraph", () => {
    const outputs = mockOutputs({ appPages: [mockAppPage({ pathname: "/" })] });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });

    expect(manifest.routeGraph.rsc).toBeDefined();
    expect(manifest.routeGraph.rsc.header).toBe("RSC");
    expect((manifest as any).rsc).toBeUndefined();
  });
});

// Matrix iteration 4 (plans/prerender-matrix-catchup.md): the platform cache key must
// exclude never-enumerable params, and `config.allowQuery` is the build's own statement of
// which params PARTITION the key. Emit it on both PPR maps so dispatch can compute keys.
describe("allowQuery on PPR manifest entries (matrix key registry)", () => {
  it("carries allowQuery on shell-bearing pprRoutes entries", () => {
    const outputs = mockOutputs({
      appPages: [mockAppPage({ pathname: "/m/[lang]/[id]" })],
      prerenders: [
        mockPrerender({
          pathname: "/m/[lang]/[id]",
          fallback: { filePath: "/app/dist/m.html", postponedState: "st" },
          config: {
            renderingMode: "PARTIALLY_STATIC" as any,
            allowQuery: ["lang"],
          },
        }),
      ],
    });
    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
    ]);
    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "test123",
      basePath: "",
      i18n: null,
      nextVersion: "16.2.0",
      projectDir: "/app",
    });
    expect((manifest.pprRoutes["/m/[lang]/[id]"] as any)?.allowQuery).toEqual(["lang"]);
  });
});

describe("buildRoutingManifest public files", () => {
  // Full-run v4 (custom-routes-catchall, i18n-ignore-rewrite-source-locale): a next.config
  // rewrite whose destination is a PUBLIC file 404'd — the manifest's `pathnames` came only
  // from build outputs, so @next/routing had no filesystem route for `/another.txt` and the
  // rewrite fell through (`next start` serves public files as filesystem routes between
  // beforeFiles and afterFiles). Public pathnames must join the manifest.
  it("includes public/ file pathnames so rewrites can target them", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const projectDir = mkdtempSync(nodePath.join(os.tmpdir(), "manifest-public-"));
    try {
      mkdirSync(nodePath.join(projectDir, "public", "static"), { recursive: true });
      writeFileSync(nodePath.join(projectDir, "public", "another.txt"), "some text");
      writeFileSync(nodePath.join(projectDir, "public", "static", "data.txt"), "some data...");
      const outputs = mockOutputs({ appPages: [mockAppPage({ pathname: "/hello" })] });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);
      const manifest = buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools,
        buildId: "b",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.2.0",
        projectDir,
      } as any);
      expect(manifest.pathnames).toContain("/another.txt");
      expect(manifest.pathnames).toContain("/static/data.txt");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("emits ONLY basePath-prefixed public pathnames (no unprefixed leak) and adds default-locale variants only when i18n is set", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const projectDir = mkdtempSync(nodePath.join(os.tmpdir(), "manifest-public-bp-"));
    try {
      mkdirSync(nodePath.join(projectDir, "public"), { recursive: true });
      writeFileSync(nodePath.join(projectDir, "public", "file.txt"), "PUBLIC-FILE");
      writeFileSync(nodePath.join(projectDir, "public", "hello world.txt"), "SPACE");
      const outputs = mockOutputs({
        appPages: [mockAppPage({ pathname: "/basepath/hello" })],
      });
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [outputs.appPages[0]!], config: { routes: ["appPages"] } }],
      ]);

      // 1) basePath without i18n: ONLY basePath-prefixed entries (no unprefixed /file.txt, no locale entries)
      const bpOnly = buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools,
        buildId: "b",
        basePath: "/basepath",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.5.0",
        projectDir,
      } as any);
      expect(bpOnly.pathnames).toContain("/basepath/file.txt");
      expect(bpOnly.pathnames).toContain("/basepath/hello world.txt");
      expect(bpOnly.pathnames).toContain("/basepath/hello%20world.txt");
      expect(bpOnly.pathnames).not.toContain("/file.txt");
      expect(bpOnly.pathnames).not.toContain("/hello world.txt");
      expect(bpOnly.poolAssignments["/basepath/file.txt"]).toBeUndefined();

      // 2) basePath + i18n (defaultLocale + domain defaultLocale): adds ONLY default locales, never non-default
      const bpI18n = buildRoutingManifest({
        routing: mockRouting(),
        outputs,
        pools,
        buildId: "b",
        basePath: "/basepath",
        i18n: {
          locales: ["en", "sv", "nl"],
          defaultLocale: "en",
          domains: [{ domain: "example.nl", defaultLocale: "nl" }],
        },
        trailingSlash: false,
        nextVersion: "16.5.0",
        projectDir,
      } as any);
      expect(bpI18n.pathnames).toContain("/basepath/file.txt");
      expect(bpI18n.pathnames).toContain("/basepath/en/file.txt");
      expect(bpI18n.pathnames).toContain("/basepath/nl/file.txt");
      expect(bpI18n.pathnames).toContain("/basepath/en/hello%20world.txt");
      expect(bpI18n.pathnames).not.toContain("/file.txt");
      expect(bpI18n.pathnames).not.toContain("/en/file.txt");
      expect(bpI18n.pathnames).not.toContain("/basepath/sv/file.txt");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("lets ext_proc routing-service match i18n public files ahead of a catch-all page and fallback rewrite", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const { createRequestHandler } = await import("../src/routing-service/handler.js");
    const projectDir = mkdtempSync(nodePath.join(os.tmpdir(), "manifest-extproc-i18n-"));
    try {
      mkdirSync(nodePath.join(projectDir, "public"), { recursive: true });
      writeFileSync(nodePath.join(projectDir, "public", "file.txt"), "PUBLIC-FILE");
      const pages = ["en", "sv", "nl"].map((l) =>
        mockAppPage({ id: `/basepath/${l}/[...slug]`, pathname: `/basepath/${l}/[...slug]` }),
      );
      const outputs = mockOutputs({ pages });
      const pools = new Map<string, PoolDefinition>([
        ["main", { name: "main", outputs: pages, config: { routes: ["pages"] } }],
      ]);
      const manifest = buildRoutingManifest({
        routing: mockRouting({
          dynamicRoutes: [
            {
              source: "/basepath/:nextLocale/[...slug]",
              sourceRegex: "^\\/basepath[/]?(?<nextLocale>[^/]{1,})/(?<nxtPslug>.+?)(?:/)?$",
              destination: "/basepath/$nextLocale/[...slug]?nxtPslug=$nxtPslug",
            },
          ],
          fallback: [
            {
              source: "/basepath/:path*",
              sourceRegex: "^\\/basepath(?:/(.*))?$",
              destination: "https://legacy.example.com/$1",
            },
          ],
        }),
        outputs,
        pools,
        buildId: "b",
        basePath: "/basepath",
        i18n: {
          locales: ["en", "sv", "nl"],
          defaultLocale: "en",
          domains: [{ domain: "example.nl", defaultLocale: "nl" }],
        },
        trailingSlash: false,
        nextVersion: "16.5.0",
        projectDir,
      } as any);

      const handle = createRequestHandler(manifest, null);
      const dispatch = async (reqPath: string, authority = "example.com") => {
        const res = await handle([
          { key: ":method", value: "GET" },
          { key: ":path", value: reqPath },
          { key: ":authority", value: authority },
          { key: ":scheme", value: "https" },
          { key: "host", value: authority },
        ]);
        const setHeaders = res.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
        const map = new Map(setHeaders.map((h) => [h.header.key, h.header.value]));
        return {
          immediateStatus: res.immediateResponse?.status?.code,
          outputId: map.get("x-output-id"),
          invokePath: map.get("x-invoke-path"),
          extRewrite: map.get("x-external-rewrite-url"),
        };
      };

      // Default locale (implicit + explicit) and domain default locale resolve to the public file,
      // NOT the catch-all page and NOT the external fallback rewrite.
      expect(await dispatch("/basepath/file.txt")).toEqual({
        immediateStatus: undefined,
        outputId: "/basepath/en/file.txt",
        invokePath: "/basepath/en/file.txt",
        extRewrite: undefined,
      });
      expect(await dispatch("/basepath/en/file.txt")).toEqual({
        immediateStatus: undefined,
        outputId: "/basepath/en/file.txt",
        invokePath: undefined,
        extRewrite: undefined,
      });
      expect(await dispatch("/basepath/file.txt", "example.nl")).toEqual({
        immediateStatus: undefined,
        outputId: "/basepath/nl/file.txt",
        invokePath: "/basepath/nl/file.txt",
        extRewrite: undefined,
      });
      expect(await dispatch("/basepath/nl/file.txt")).toEqual({
        immediateStatus: undefined,
        outputId: "/basepath/nl/file.txt",
        invokePath: undefined,
        extRewrite: undefined,
      });
      // Non-default locale falls through check_fs to the catch-all page.
      expect(await dispatch("/basepath/sv/file.txt")).toEqual({
        immediateStatus: undefined,
        outputId: "/basepath/sv/[...slug]",
        invokePath: undefined,
        extRewrite: undefined,
      });
      // Manifest itself omits unprefixed public pathnames when basePath is set.
      expect(manifest.pathnames).not.toContain("/file.txt");
      expect(manifest.pathnames).not.toContain("/en/file.txt");

      // Non-i18n basePath app with a fallback rewrite: ext_proc matches /basepath/file.txt via
      // check_fs (no fallback rewrite), while /file.txt outside basePath misses check_fs and falls
      // through to the fallback rewrite (previously /file.txt matched check_fs via manifest.ts).
      const bpOnlyManifest = buildRoutingManifest({
        routing: mockRouting({
          fallback: [
            {
              source: "/:path*",
              sourceRegex: "^(?:/(.*))?$",
              destination: "https://legacy.example.com/$1",
            },
          ],
        }),
        outputs: mockOutputs({
          pages: [mockAppPage({ id: "/basepath/ok", pathname: "/basepath/ok" })],
        }),
        pools: new Map<string, PoolDefinition>([
          [
            "main",
            {
              name: "main",
              outputs: [mockAppPage({ id: "/basepath/ok", pathname: "/basepath/ok" })],
              config: { routes: ["pages"] },
            },
          ],
        ]),
        buildId: "b",
        basePath: "/basepath",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.5.0",
        projectDir,
      } as any);
      const bpHandle = createRequestHandler(bpOnlyManifest, null);
      const bpDispatch = async (reqPath: string) => {
        const res = await bpHandle([
          { key: ":method", value: "GET" },
          { key: ":path", value: reqPath },
          { key: ":authority", value: "example.com" },
          { key: ":scheme", value: "https" },
          { key: "host", value: "example.com" },
        ]);
        const setHeaders = res.requestHeaders?.response?.headerMutation?.setHeaders ?? [];
        const map = new Map(setHeaders.map((h) => [h.header.key, h.header.value]));
        return {
          outputId: map.get("x-output-id"),
          extRewrite: map.get("x-external-rewrite-url"),
        };
      };
      expect(await bpDispatch("/basepath/file.txt")).toEqual({
        outputId: "/basepath/file.txt",
        extRewrite: undefined,
      });
      expect(await bpDispatch("/file.txt")).toEqual({
        outputId: undefined,
        extRewrite: "https://legacy.example.com/file.txt",
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

// Review P2: `/r/:path*` -> `/api` and `/r/:path*` -> `/api?path=:path*` compile to the same
// `/api?path=$1`, but `next start` 16.5 answers `["a","b"]` for the first and `"a/b"` for the
// second. Only routes-manifest.json keeps the original destination, so the build tags the
// appended repeat params there.
describe("appendedArrayParams tagging", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-array-params-"));
    mkdirSync(path.join(dir, ".next"), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function build(rewrites: unknown, afterFiles: Record<string, unknown>[]) {
    writeFileSync(path.join(dir, ".next", "routes-manifest.json"), JSON.stringify({ rewrites }));
    const outputs = mockOutputs({ pagesApi: [] });
    return buildRoutingManifest({
      routing: mockRouting({ afterFiles: afterFiles as never }),
      outputs,
      pools: new Map<string, PoolDefinition>(),
      buildId: "test123",
      basePath: "",
      i18n: null,
      nextVersion: "16.5.0",
      projectDir: dir,
    });
  }
  const compiled = (source: string) => ({
    source,
    sourceRegex: "^\\/r(?:\\/((?:[^\\/]+?)(?:\\/(?:[^\\/]+?))*))?(?:\\/)?$",
    destination: "/api?path=$1",
  });

  it("tags only the rewrite whose original destination left the param to be appended", () => {
    const manifest = build(
      {
        beforeFiles: [],
        afterFiles: [
          { source: "/r/:path*", destination: "/api" },
          { source: "/r/:path*", destination: "/api?path=:path*" },
          { source: "/s/:path*", destination: "/api/:path*" },
        ],
        fallback: [],
      },
      [
        compiled("/r/:path*"),
        compiled("/r/:path*"),
        { ...compiled("/s/:path*"), destination: "/api/$1" },
      ],
    );
    const tags = (manifest.routeGraph.afterFiles as { appendedArrayParams?: string[] }[]).map(
      (route) => route.appendedArrayParams,
    );
    expect(tags).toEqual([["path"], undefined, undefined]);
  });

  it("reads the legacy bare-array rewrites as afterFiles, and tolerates no manifest", () => {
    const manifest = build([{ source: "/r/:path*", destination: "/api" }], [compiled("/r/:path*")]);
    expect(
      (manifest.routeGraph.afterFiles[0] as { appendedArrayParams?: string[] }).appendedArrayParams,
    ).toEqual(["path"]);
    rmSync(path.join(dir, ".next", "routes-manifest.json"));
    const untagged = buildRoutingManifest({
      routing: mockRouting({ afterFiles: [compiled("/r/:path*")] as never }),
      outputs: mockOutputs({}),
      pools: new Map<string, PoolDefinition>(),
      buildId: "test123",
      basePath: "",
      i18n: null,
      nextVersion: "16.5.0",
      projectDir: dir,
    });
    expect(
      (untagged.routeGraph.afterFiles[0] as { appendedArrayParams?: string[] }).appendedArrayParams,
    ).toBeUndefined();
  });
});

// two configured cookies reached the client as one. `next start` 16.5 sends
// `a=1` and `b=2` for one rule with two Set-Cookie entries and for two rules with one each
// (/tmp/k8s-impl-scripts/next-probe2.log).
describe("separateConfigSetCookies", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-config-cookies-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const rules = [
    {
      source: "/one-rule",
      headers: [
        { key: "Set-Cookie", value: "a=1; Path=/" },
        { key: "Set-Cookie", value: "b=2; Path=/" },
      ],
    },
    { source: "/two-rules", headers: [{ key: "Set-Cookie", value: "a=1; Path=/" }] },
    {
      source: "/two-rules",
      headers: [
        { key: "Set-Cookie", value: "b=2; Path=/" },
        { key: "x-config", value: "yes" },
      ],
    },
    { source: "/param/:id", headers: [{ key: "Set-Cookie", value: "id=:id; Path=/" }] },
    { source: "/plain", headers: [{ key: "x-plain", value: "1" }] },
  ];
  // What Next's convertHeaders emits for those rules: one slot per header name.
  const compiled = () => [
    { source: "/one-rule", sourceRegex: "^\\/one-rule$", headers: { "Set-Cookie": "b=2; Path=/" } },
    {
      source: "/two-rules",
      sourceRegex: "^\\/two-rules$",
      headers: { "Set-Cookie": "a=1; Path=/" },
    },
    {
      source: "/two-rules",
      sourceRegex: "^\\/two-rules$",
      headers: { "Set-Cookie": "b=2; Path=/", "x-config": "yes" },
    },
    {
      source: "/param/:id",
      sourceRegex: "^\\/param(?:\\/([^\\/]+?))$",
      headers: { "Set-Cookie": "id=$1; Path=/" },
    },
    { source: "/plain", sourceRegex: "^\\/plain$", headers: { "x-plain": "1" } },
    {
      source: "/:path+/",
      sourceRegex: "^(?:\\/((?:[^\\/]+?)(?:\\/(?:[^\\/]+?))*))\\/$",
      headers: { Location: "/$1" },
      status: 308,
    },
  ];

  it("gives every configured cookie its own ordered key, compiled by Next", () => {
    writeFileSync(path.join(dir, "routes-manifest.json"), JSON.stringify({ headers: rules }));
    const graph = { beforeMiddleware: compiled() } as never as Parameters<
      typeof separateConfigSetCookies
    >[0];
    separateConfigSetCookies(graph, dir, dir);
    expect(graph.beforeMiddleware.map((route) => (route as { headers?: unknown }).headers)).toEqual(
      [
        {
          "x-adapter-k8s-config-set-cookie-0000": "a=1; Path=/",
          "x-adapter-k8s-config-set-cookie-0001": "b=2; Path=/",
        },
        { "x-adapter-k8s-config-set-cookie-0002": "a=1; Path=/" },
        { "x-adapter-k8s-config-set-cookie-0003": "b=2; Path=/", "x-config": "yes" },
        { "x-adapter-k8s-config-set-cookie-0004": "id=$1; Path=/" },
        { "x-plain": "1" },
        { Location: "/$1" },
      ],
    );
  });

  it("leaves a single configured cookie (nothing can collapse) and a missing manifest alone", () => {
    writeFileSync(
      path.join(dir, "routes-manifest.json"),
      JSON.stringify({ headers: [rules[1], rules[4]] }),
    );
    const one = {
      beforeMiddleware: compiled().slice(1, 2).concat(compiled()[4]!),
    } as never as Parameters<typeof separateConfigSetCookies>[0];
    separateConfigSetCookies(one, dir, dir);
    expect((one.beforeMiddleware[0] as { headers?: unknown }).headers).toEqual({
      "Set-Cookie": "a=1; Path=/",
    });
    rmSync(path.join(dir, "routes-manifest.json"));
    const untouched = { beforeMiddleware: compiled() } as never as Parameters<
      typeof separateConfigSetCookies
    >[0];
    separateConfigSetCookies(untouched, dir, dir);
    expect(untouched.beforeMiddleware).toEqual(compiled());
  });
});

describe("buildRoutingManifest — Go-only pool listed first", () => {
  it("prefers the first non-Go-only pool as defaultPool for static/error/unmatched paths", () => {
    const goRoute = {
      ...mockAppRoute({ id: "/api/go", pathname: "/api/go" }),
      runtime: "go",
    } as never;
    const page = mockAppPage({ pathname: "/" });
    const staticAsset = mockStaticFile({ pathname: "/_next/static/app.js" });
    const notFound = mockStaticFile({ pathname: "/404" });
    const serverError = mockStaticFile({ pathname: "/500" });
    const outputs = mockOutputs({
      appPages: [page],
      appRoutes: [goRoute],
      staticFiles: [staticAsset, notFound, serverError],
    });
    const pools = new Map<string, PoolDefinition>([
      ["go", { name: "go", outputs: [goRoute], config: { routes: ["/api/go"] } }],
      ["web", { name: "web", outputs: [page], config: { routes: ["**"] } }],
    ]);

    const manifest = buildRoutingManifest({
      routing: mockRouting(),
      outputs,
      pools,
      buildId: "b",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.5.1",
      projectDir: "/app",
    });

    expect(manifest.defaultPool).toBe("web");
    expect(manifest.poolAssignments["/api/go"]).toBe("go");
    expect(manifest.poolAssignments["/_next/static/app.js"]).toBe("web");
    expect(manifest.poolAssignments["/404"]).toBe("web");
    expect(manifest.poolAssignments["/500"]).toBe("web");
    expect(
      lookupPool(
        manifest.poolAssignments,
        undefined,
        "/does-not-exist",
        undefined,
        manifest.defaultPool,
      ),
    ).toBe("web");
  });
});
