// src/manifest.ts
import path from "node:path";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import type {
  AdapterOutputs,
  BuildCompleteContext,
  PoolDefinition,
  RoutingManifest,
} from "./types.js";
import {
  CONFIG_SET_COOKIE_HEADER_PREFIX,
  mapRouteGraphRoutes,
  PREVIEW_MODE_ID_PLACEHOLDER,
  unsafeConditionPattern,
  type RouteHasCondition,
} from "./routing-common.js";
import { assertSafePathname, assertSafeTrustForwardedHost } from "./emit/templates/utils.js";
import {
  buildPublicRoutingPathnames,
  collectPublicPathnames,
  extractDefaultLocales,
} from "./pool-server/public-files.js";
import { normalizeNextDistDir } from "./next-runtime/dist-dir.js";
import { isGoOnlyPool } from "./next-runtime/go-outputs.js";

// Build-time middleware matcher shape (outputs.middleware.config.matchers).
interface MiddlewareMatcherBuild {
  source: string;
  sourceRegex: string;
  has?: RouteHasCondition[];
  missing?: RouteHasCondition[];
}

/**
 * S11 (AVAILABILITY), build-time half. A middleware matcher's `has`/`missing` VALUE is a regexp
 * from the app's own config, evaluated at request time against a header, cookie, query value or
 * hostname — all attacker-controlled. `conditionRegex` (routing-common.ts) refuses a pattern whose
 * shape backtracks exponentially and degrades that condition to exact string comparison, because a
 * matcher that cannot be evaluated must never silently widen coverage.
 *
 * That degrade is correct but it is a bad way to FIND OUT: coverage narrows silently, in production,
 * announced only by a warning in a pod log. The shape is knowable here, at build, so reject it here
 * — with the same predicate, imported rather than restated, so the build cannot become stricter or
 * laxer than the two resolver tiers it is protecting.
 *
 * Deliberately fatal, with no bypass flag. The pattern does not work at runtime either way: the
 * choice is between a build error naming the matcher and a production behaviour change the author
 * did not ask for. Rewriting the matcher is always available (`(a+)+` is `a+` for matching
 * purposes), and the fail-safe reasoning in `matchesMiddleware` means the alternative to failing is
 * *narrower* middleware coverage, i.e. potentially a skipped auth check.
 */
function assertSafeMatcherConditions(m: MiddlewareMatcherBuild): void {
  for (const field of ["has", "missing"] as const) {
    for (const cond of m[field] ?? []) {
      if (cond.value === undefined) continue; // presence-only, never compiled
      const unsafe = unsafeConditionPattern(cond.value);
      if (!unsafe) continue;
      throw new Error(
        `Middleware matcher ${JSON.stringify(m.source)} has an unevaluatable ` +
          `${field}.${cond.type} condition${cond.key ? ` on ${JSON.stringify(cond.key)}` : ""}: ` +
          `${JSON.stringify(cond.value)} — ${unsafe}. The value is matched against a ` +
          `request-controlled string, so this would be a remote availability bug; the pool and the ` +
          `routing service both refuse to compile it and would fall back to EXACT string ` +
          `comparison, silently narrowing which requests run middleware. Rewrite the pattern ` +
          `without nested quantifiers or repeated alternation (for matching purposes \`(a+)+\` ` +
          `is \`a+\`; replace repeated alternatives with a character class or another linear ` +
          `expression).`,
      );
    }
  }
}

/**
 * P1 (SECURITY). The build's preview identity, from <distDir>/prerender-manifest.json. All three
 * values are credentials: `previewModeId` is the on-demand-revalidation header value AND the
 * draft-mode cookie value, and the two keys sign/encrypt legacy Preview Mode data. The pool reads
 * them from the same file inside its own image; the routing manifest must not carry any of them.
 * Empty when the file is absent (synthetic build contexts, unit tests).
 */
function readPreviewIdentity(distDir: string): {
  previewModeId?: string;
  secrets: string[];
} {
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(distDir, "prerender-manifest.json"), "utf-8"),
    ) as {
      preview?: {
        previewModeId?: unknown;
        previewModeSigningKey?: unknown;
        previewModeEncryptionKey?: unknown;
      };
    };
    const preview = manifest.preview ?? {};
    const previewModeId =
      typeof preview.previewModeId === "string" && preview.previewModeId.length > 0
        ? preview.previewModeId
        : undefined;
    const secrets = [
      preview.previewModeId,
      preview.previewModeSigningKey,
      preview.previewModeEncryptionKey,
    ].filter((v): v is string => typeof v === "string" && v.length > 0);
    return { ...(previewModeId ? { previewModeId } : {}), secrets };
  } catch (err) {
    // Only a MISSING file means "no preview identity" (synthetic build contexts, unit tests). An
    // unreadable or malformed one must not silently switch off both the redaction and the
    // leak guard below while the compiled matchers still carry the id.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { secrets: [] };
    throw new Error(
      `Could not read ${path.join(distDir, "prerender-manifest.json")} to redact the build's ` +
        `preview identity from the routing manifest: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * P1 (SECURITY). The two conditions Next generates from the preview id: every middleware matcher's
 * `missing: [{type: "header", key: "x-prerender-revalidate", value: <id>}]`, and the
 * `has: [{type: "cookie", key: "__prerender_bypass", value: <id>}]` on `fallback: false` dynamic
 * routes. Only THESE are redacted. Any other appearance of the id (a different key, a destination,
 * a future Next field) is deliberately left in place so assertManifestCarriesNoPreviewSecrets fails
 * the build on it, instead of silently becoming a placeholder no tier knows to handle.
 */
function isNextPreviewCondition(c: RouteHasCondition): boolean {
  return (
    (c.type === "header" && c.key?.toLowerCase() === "x-prerender-revalidate") ||
    (c.type === "cookie" && c.key === "__prerender_bypass")
  );
}

/**
 * Copied verbatim, those conditions put a live credential in the routing-manifest ConfigMap
 * (readable with `view` RBAC) and, under `adapter-k8s emit`, in a GitOps repository — enough to skip
 * middleware on every route and to enter draft mode. Replace the id with the unmatchable
 * PREVIEW_MODE_ID_PLACEHOLDER; the pool restores it from its own image at startup.
 */
function redactPreviewModeId(
  conds: RouteHasCondition[],
  previewModeId: string | undefined,
): RouteHasCondition[] {
  if (!previewModeId) return conds;
  return conds.map((c) =>
    isNextPreviewCondition(c) && c.value === previewModeId
      ? { ...c, value: PREVIEW_MODE_ID_PLACEHOLDER }
      : c,
  );
}

/** redactPreviewModeId over every route of a route list (route-graph phases carry has/missing). */
function redactPreviewModeRoutes<
  T extends { has?: RouteHasCondition[]; missing?: RouteHasCondition[] },
>(routes: T[], previewModeId: string | undefined): T[] {
  if (!previewModeId) return routes;
  return routes.map((r) => ({
    ...r,
    ...(r.has ? { has: redactPreviewModeId(r.has, previewModeId) } : {}),
    ...(r.missing ? { missing: redactPreviewModeId(r.missing, previewModeId) } : {}),
  }));
}

/**
 * P1 (SECURITY). Refuse to emit a routing manifest that still contains any preview credential.
 * Redaction covers the two conditions Next is known to generate from the id (isNextPreviewCondition);
 * this catches every other place — a future Next release using it elsewhere, an app's own route on a
 * different key, a new manifest field. Fatal, because the alternative is a
 * credential silently written to a ConfigMap and possibly committed to git.
 */
export function assertManifestCarriesNoPreviewSecrets(
  manifest: RoutingManifest,
  secrets: readonly string[],
): void {
  if (secrets.length === 0) return;
  const serialized = JSON.stringify(manifest);
  for (const secret of secrets) {
    if (!serialized.includes(secret)) continue;
    throw new Error(
      "The routing manifest contains one of this build's preview-mode secrets " +
        "(the `preview` block of prerender-manifest.json). The manifest is written to a " +
        "ConfigMap and, with `adapter-k8s emit`, to your GitOps repository, and the preview id " +
        "lets a request skip middleware and enter draft mode, so the build stops here instead. " +
        "The adapter redacts Next's own preview conditions; if your next.config routes or " +
        "middleware matchers compare `x-prerender-revalidate` or the `__prerender_bypass` cookie " +
        "against a literal value, remove that condition. Otherwise this is an adapter bug: " +
        "please report it with your Next.js version.",
    );
  }
}

/**
 * P1 (SECURITY). The OUTCOME check behind the redaction: after it, no condition Next generates from
 * the preview id — `x-prerender-revalidate` header conditions (middleware matchers) and
 * `__prerender_bypass` cookie conditions (`fallback: false` routes) — may carry a literal value.
 * The secret-substring guard alone trusts prerender-manifest.json to name the id; a missing file,
 * an empty `preview` block, or a stale file from another build would make both redaction and that
 * guard no-ops while the routes still carry the real id. Checking the shape catches all of them.
 */
export function assertPreviewConditionsRedacted(manifest: RoutingManifest): void {
  const lists: {
    where: string;
    items: { has?: RouteHasCondition[]; missing?: RouteHasCondition[] }[];
  }[] = [{ where: "middleware matchers", items: manifest.middleware?.matchers ?? [] }];
  const graph = manifest.routeGraph as Record<string, unknown> | undefined;
  for (const [phase, routes] of Object.entries(graph ?? {})) {
    if (Array.isArray(routes)) lists.push({ where: `routeGraph.${phase}`, items: routes });
  }
  for (const { where, items } of lists) {
    for (const item of items) {
      for (const c of [...(item.has ?? []), ...(item.missing ?? [])]) {
        if (!isNextPreviewCondition(c) || c.value === undefined) continue;
        if (c.value === PREVIEW_MODE_ID_PLACEHOLDER) continue;
        throw new Error(
          `The routing manifest's ${where} still carry a literal ${c.type} condition on ` +
            `${JSON.stringify(c.key)} — the build's preview id, which lets a request skip ` +
            "middleware and enter draft mode — after redaction. The id in " +
            "<distDir>/prerender-manifest.json (`preview.previewModeId`) is missing or does not " +
            "match this build's routes; rebuild from a clean .next directory. If your own " +
            "next.config or middleware matcher compares this header or cookie against a literal, " +
            "remove that condition: it is reserved for Next's preview identity. The manifest is " +
            "written to a ConfigMap and, with `adapter-k8s emit`, to your GitOps repository, so " +
            "the build stops here instead.",
        );
      }
    }
  }
}

export function collectOutputPathnames(outputs: AdapterOutputs): string[] {
  const pathnames = new Set<string>();

  for (const output of [
    ...outputs.pages,
    ...outputs.pagesApi,
    ...outputs.appPages,
    ...outputs.appRoutes,
    ...outputs.prerenders,
    ...outputs.staticFiles,
  ]) {
    pathnames.add(output.pathname);
    // The Pages Router root page is keyed "/index", but @next/routing matches
    // the public request path "/". Without "/" in the set it doesn't see the
    // root as a page, so a catch-all rewrite (`/:path* -> /category/:path*`)
    // wrongly fires for "/". Add the public alias so the root resolves to itself.
    if (output.pathname === "/index") {
      pathnames.add("/");
    }
  }

  if (outputs.middleware) {
    pathnames.add(outputs.middleware.pathname);
  }

  return [...pathnames].sort();
}

// @next/routing 16.3 exposes one caseSensitive flag for every route bucket, while `next start`
// applies experimental.caseSensitiveRoutes to custom rules and always matches filesystem dynamic
// routes with a flagless RegExp. Keep the resolver globally sensitive, and encode the default
// insensitive policy only on custom-route sources. Node 24 is the emitted/runtime floor because
// it is the first supported runtime with scoped regexp modifiers.
function customRouteSources<T extends { sourceRegex: string }>(
  routes: T[],
  caseSensitive: boolean,
): T[] {
  if (caseSensitive) return routes;
  return routes.map((route) =>
    route.sourceRegex && !route.sourceRegex.startsWith("(?i")
      ? { ...route, sourceRegex: `(?i:${route.sourceRegex})` }
      : route,
  );
}

// builtAt is embedded in the chart ConfigMap and every Docker build context, so a
// wall-clock stamp makes two chart generations of the SAME build byte-different —
// busting Docker layer caches and violating the clean chart-regeneration invariant
// (regenerating must be a no-op when nothing changed). Derivation, in order:
//   1. SOURCE_DATE_EPOCH (the reproducible-builds standard, seconds since epoch) when set;
//   2. the mtime of <distDir>/BUILD_ID — written once per `next build`, so it is stable
//      across chart regenerations of the same build output;
//   3. Date.now() only when neither exists (synthetic build contexts, unit tests).
// Consumers (pool-server dispatch.ts ISR anchor) parse this with a NaN fallback —
// keep the ISO-8601 format.
// N50 (review #33): distDir is passed in (ctx.distDir) rather than assuming `.next` —
// with a custom distDir the anchor silently missed and every regeneration re-stamped
// Date.now().
/**
 * The runtime that executes the middleware output. Next reports `nodejs`, `edge`, or — for a
 * `proxy.go` under `experimental.goRoutes` — `go`. Each selects a different execution path at
 * both tiers, so a value this adapter does not recognize stops the build instead of being
 * imported as a Node module.
 */
function middlewareRuntime(middleware: unknown): "nodejs" | "edge" | "go" {
  const runtime = (middleware as { runtime?: unknown }).runtime ?? "nodejs";
  if (runtime === "nodejs" || runtime === "edge" || runtime === "go") return runtime;
  throw new Error(
    `[adapter-k8s] Unsupported middleware runtime ${JSON.stringify(runtime)}; expected ` +
      `"nodejs", "edge" or "go".`,
  );
}

function stableBuiltAt(distDir: string): string {
  const sourceDateEpoch = process.env.SOURCE_DATE_EPOCH;
  if (sourceDateEpoch && /^\d+$/.test(sourceDateEpoch)) {
    return new Date(Number(sourceDateEpoch) * 1000).toISOString();
  }
  try {
    return statSync(path.join(distDir, "BUILD_ID")).mtime.toISOString();
  } catch {
    return new Date().toISOString();
  }
}

// N16. The adapter's PRERENDER outputs expose `config.renderingMode` and the fallback shell the
// build emitted, but NOT `fallbackRootParams` — the build's own record of which ROOT params were
// still unresolved when it declined to emit that shell. That field is the ONLY thing separating
// the two reasons a PPR route can have `fallback: null`, and the pool has to treat them
// oppositely (see the pprCapableRoutes doc comment in types.ts). Read it from
// <distDir>/prerender-manifest.json, whose `dynamicRoutes` map is also the authoritative list of
// route TEMPLATES — concrete generateStaticParams prerenders live under `routes`, so membership
// here doubles as the "this is a template, not an instance" test.
function readDynamicRouteFallbackRootParams(distDir: string): Map<string, string[]> {
  const byRoute = new Map<string, string[]>();
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(distDir, "prerender-manifest.json"), "utf-8"),
    ) as { dynamicRoutes?: Record<string, { fallbackRootParams?: unknown }> };
    for (const [route, entry] of Object.entries(manifest.dynamicRoutes ?? {})) {
      byRoute.set(
        route,
        Array.isArray(entry?.fallbackRootParams)
          ? entry.fallbackRootParams.filter((param): param is string => typeof param === "string")
          : [],
      );
    }
  } catch {
    // No prerender manifest (synthetic build contexts, unit tests) — no route is recorded as
    // PPR-capable-without-shell, which leaves every route in minimal mode. That is the
    // pre-N16 behavior, i.e. this degrades toward the conservative side.
  }
  return byRoute;
}

type RewritePhase = "beforeFiles" | "afterFiles" | "fallback";
const REWRITE_PHASES: readonly RewritePhase[] = ["beforeFiles", "afterFiles", "fallback"];

/** The user rewrites as `next build` recorded them, with their ORIGINAL destinations. */
function readRoutesManifestRewrites(
  distDir: string,
): Record<RewritePhase, { source: string; destination: string }[]> {
  const empty = { beforeFiles: [], afterFiles: [], fallback: [] };
  try {
    const rewrites = (
      JSON.parse(readFileSync(path.join(distDir, "routes-manifest.json"), "utf-8")) as {
        rewrites?: unknown;
      }
    ).rewrites;
    // Older manifests record a bare array, which Next treats as afterFiles.
    const phases = (
      Array.isArray(rewrites) ? { afterFiles: rewrites } : (rewrites ?? {})
    ) as Partial<Record<RewritePhase, unknown>>;
    const pick = (phase: RewritePhase) =>
      (Array.isArray(phases[phase]) ? (phases[phase] as unknown[]) : []).filter(
        (r): r is { source: string; destination: string } =>
          typeof (r as { source?: unknown })?.source === "string" &&
          typeof (r as { destination?: unknown })?.destination === "string",
      );
    return {
      beforeFiles: pick("beforeFiles"),
      afterFiles: pick("afterFiles"),
      fallback: pick("fallback"),
    };
  } catch {
    return empty;
  }
}

/**
 * The source REPEAT parameters (`:path*` / `:path+`) that `next start` appends to a rewrite's
 * destination query as ARRAYS of raw segments. prepareDestination appends source params only
 * when none of them appears in the destination path (or host), and only under keys the
 * destination query does not already name; a repeat param is an array there. Next's adapter
 * output compiles BOTH `/r/:path*` → `/api` and `/r/:path*` → `/api?path=:path*` to the same
 * `/api?path=$1`, yet the first answers `{"path":["a","b"]}` and the second `{"path":"a/b"}`
 * (measured on `next start` 16.5), so the distinction exists only in the original destination.
 */
export function appendedArrayParams(source: string, destination: string): string[] {
  const params = [...source.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)(?:\([^)]*\))?([*+?])?/g)]
    .map((m) => ({ name: m[1]!, repeat: m[2] === "*" || m[2] === "+" }))
    .filter((p) => p.name !== "nextInternalLocale");
  if (!params.some((p) => p.repeat)) return [];
  const queryStart = destination.indexOf("?");
  const pathAndHost = (queryStart === -1 ? destination : destination.slice(0, queryStart)).split(
    "#",
  )[0]!;
  const pathParams = new Set(
    [...pathAndHost.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]),
  );
  if (params.some((p) => pathParams.has(p.name))) return [];
  const queryKeys = new Set(
    queryStart === -1
      ? []
      : new URLSearchParams(destination.slice(queryStart + 1).split("#")[0]).keys(),
  );
  return params.filter((p) => p.repeat && !queryKeys.has(p.name)).map((p) => p.name);
}

/**
 * Tag each compiled rewrite in the route graph with the repeat params `next start` would append
 * as arrays (see appendedArrayParams), read from routes-manifest.json, which keeps the original
 * destinations. Routes are paired by phase and `source` in order (build-complete emits one
 * compiled route per manifest rewrite with the same `source`). Untagged routes — older manifests,
 * adapter-generated rewrites — keep their query values as strings.
 */
function annotateAppendedArrayParams(
  graph: RoutingManifest["routeGraph"],
  rewrites: Record<RewritePhase, { source: string; destination: string }[]>,
): void {
  for (const phase of REWRITE_PHASES) {
    const pending = [...rewrites[phase]];
    const routes = (graph as unknown as Record<string, unknown>)[phase];
    if (!Array.isArray(routes)) continue;
    for (const route of routes as {
      source?: string;
      destination?: string;
      appendedArrayParams?: string[];
    }[]) {
      if (!route.destination || !route.source) continue;
      const index = pending.findIndex((r) => r.source === route.source);
      if (index === -1) continue;
      const [original] = pending.splice(index, 1);
      const names = appendedArrayParams(original!.source, original!.destination);
      if (names.length > 0) route.appendedArrayParams = names;
    }
  }
}

interface ManifestHeaderRule {
  source: string;
  headers: { key: string; value: string }[];
  has?: unknown;
  missing?: unknown;
}

/**
 * Keep every next.config `headers()` cookie. Next's compiled header route stores headers in an
 * object (`convertHeaders`), so a rule with two `Set-Cookie` entries keeps only the last, and
 * @next/routing merges matching rules with `Headers.set`, so two rules each setting a cookie keep
 * only the last too. `next start` sends all of them (measured on 16.5: `a=1` + `b=2`, one rule or
 * two). When the app configures more than one cookie, every `Set-Cookie` value is recompiled — by
 * Next's own `convertHeaders`, from routes-manifest.json's original rule — under its own
 * CONFIG_SET_COOKIE_HEADER_PREFIX key, which both tiers turn back into `Set-Cookie` entries right
 * after resolution (routing-common.ts restoreConfigSetCookies). Rules pair 1:1 with the compiled
 * header routes at the head of `beforeMiddleware` (build-complete maps routesManifest.headers in
 * order). Without routes-manifest.json, or Next's compiler, the graph is left as Next built it.
 */
export function separateConfigSetCookies(
  graph: RoutingManifest["routeGraph"],
  distDir: string,
  projectDir: string,
): void {
  let rules: ManifestHeaderRule[];
  let convertHeaders: (rules: ManifestHeaderRule[]) => { headers?: Record<string, string> }[];
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(distDir, "routes-manifest.json"), "utf-8"),
    ) as { headers?: unknown };
    rules = (Array.isArray(manifest.headers) ? manifest.headers : []).filter(
      (rule): rule is ManifestHeaderRule =>
        typeof (rule as ManifestHeaderRule)?.source === "string" &&
        Array.isArray((rule as ManifestHeaderRule).headers),
    );
    const isCookie = (key: string) => key.toLowerCase() === "set-cookie";
    const cookieCount = rules.reduce(
      (count, rule) => count + rule.headers.filter((h) => isCookie(h.key)).length,
      0,
    );
    if (cookieCount < 2) return;
    // The app's own Next first (the build that produced these routes); the adapter's peer copy
    // otherwise.
    const routingUtils = "next/dist/compiled/@vercel/routing-utils";
    let utils: { convertHeaders: typeof convertHeaders };
    try {
      utils = createRequire(path.join(projectDir, "package.json"))(routingUtils);
    } catch {
      utils = createRequire(import.meta.url)(routingUtils);
    }
    convertHeaders = utils.convertHeaders;
  } catch {
    return;
  }

  const routes = graph.beforeMiddleware as {
    source?: string;
    status?: number;
    headers?: unknown;
  }[];
  let cursor = 0;
  let index = 0;
  for (const rule of rules) {
    // The compiled header route for this rule: next route with the same source and no status
    // (redirects follow all header routes).
    while (
      cursor < routes.length &&
      (routes[cursor]!.status !== undefined || routes[cursor]!.source !== rule.source)
    ) {
      cursor += 1;
    }
    const route = routes[cursor];
    if (!route) return;
    cursor += 1;
    if (!rule.headers.some((h) => h.key.toLowerCase() === "set-cookie")) continue;
    const renamed = rule.headers.map((h) =>
      h.key.toLowerCase() === "set-cookie"
        ? {
            key: `${CONFIG_SET_COOKIE_HEADER_PREFIX}${String(index++).padStart(4, "0")}`,
            value: h.value,
          }
        : h,
    );
    const [compiled] = convertHeaders([{ ...rule, headers: renamed }]);
    if (compiled?.headers) route.headers = compiled.headers;
  }
}

/** An adapter output pathname as prerender-manifest.json keys it: without the basePath. */
function prerenderManifestRouteKey(pathname: string, basePath: string): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return "/";
  return pathname.startsWith(`${basePath}/`) ? pathname.slice(basePath.length) : pathname;
}

export function buildRoutingManifest({
  routing,
  outputs,
  pools,
  buildId,
  basePath,
  i18n,
  trailingSlash,
  caseSensitive = false,
  requestLogging,
  trustForwardedHost,
  nextVersion,
  projectDir,
  distDir,
  distDirRelative,
  runtimeFilePath = (source: string) => path.relative(projectDir, source),
}: {
  routing: BuildCompleteContext["routing"];
  outputs: AdapterOutputs;
  pools: Map<string, PoolDefinition>;
  buildId: string;
  basePath: string;
  i18n: BuildCompleteContext["config"]["i18n"] | null;
  trailingSlash: boolean;
  caseSensitive?: boolean;
  requestLogging?: boolean;
  trustForwardedHost?: boolean;
  nextVersion: string;
  projectDir: string;
  /**
   * Absolute dist directory (ctx.distDir). Defaults to `<projectDir>/.next` for synthetic
   * build contexts and unit tests that predate the parameter.
   */
  distDir?: string;
  distDirRelative?: string;
  runtimeFilePath?: (source: string) => string;
}): RoutingManifest {
  if (trustForwardedHost !== undefined) {
    assertSafeTrustForwardedHost(trustForwardedHost);
  }
  const resolvedDistDir = distDir ?? path.join(projectDir, ".next");
  const runtimeDistDir = normalizeNextDistDir(
    distDirRelative ?? (path.relative(projectDir, resolvedDistDir) || "."),
  );
  const previewIdentity = readPreviewIdentity(resolvedDistDir);
  // Build pool assignments: pathname → pool name.
  // Also track output id → pool so prerenders can inherit their parent's pool.
  const poolAssignments: Record<string, string> = {};
  const poolByOutputId: Record<string, string> = {};
  const routeExecutionTimeoutByOutputId: Record<string, number> = {};
  const routeExecutionTimeouts: Record<string, number> = {};
  const poolResponseHeadTimeouts: Record<string, number> = {};
  for (const [poolName, pool] of pools) {
    if (pool.config.timeout !== undefined) {
      poolResponseHeadTimeouts[poolName] = pool.config.timeout * 1000;
    }
    for (const output of pool.outputs) {
      poolAssignments[output.pathname] = poolName;
      poolByOutputId[output.id] = poolName;
      const maxDuration = (output.config as { maxDuration?: unknown } | undefined)?.maxDuration;
      if (typeof maxDuration === "number" && Number.isFinite(maxDuration) && maxDuration > 0) {
        routeExecutionTimeouts[output.pathname] = Math.round(maxDuration * 1000);
        routeExecutionTimeoutByOutputId[output.id] = routeExecutionTimeouts[output.pathname]!;
      }
    }
  }

  // Prerenders (e.g. /blog/hello) are not classified into pools, but they carry
  // parentOutputId pointing at the originating route (e.g. the /blog/[slug]
  // template). Inherit that parent's pool rather than force-assigning to the
  // first pool, which would be wrong in multi-pool setups.
  for (const prerender of outputs.prerenders) {
    if (poolAssignments[prerender.pathname]) continue;
    const parentOutputId = (prerender as { parentOutputId?: string }).parentOutputId;
    const parentPool = parentOutputId ? poolByOutputId[parentOutputId] : undefined;
    if (parentPool) {
      poolAssignments[prerender.pathname] = parentPool;
      const parentTimeout = parentOutputId
        ? routeExecutionTimeoutByOutputId[parentOutputId]
        : undefined;
      if (parentTimeout !== undefined) routeExecutionTimeouts[prerender.pathname] = parentTimeout;
    }
  }

  // Assign remaining pathnames (static files, unresolved prerenders, /404, /500,
  // /_middleware, /_next/static/*, etc.) to the first non-Go-only pool so a Go-only
  // distroless pool listed first does not receive Node-only paths; fall back to the
  // first pool only if every pool is Go-only.
  const allPathnames = collectOutputPathnames(outputs);
  const poolNames = [...pools.keys()];
  const defaultPool =
    [...pools.entries()].find(([, pool]) => !isGoOnlyPool(pool))?.[0] ?? poolNames[0];
  if (defaultPool) {
    for (const pathname of allPathnames) {
      if (!poolAssignments[pathname]) {
        poolAssignments[pathname] = defaultPool;
      }
    }
  }

  // Detect PPR routes from prerenders — only include entries with both values present
  const pprRoutes: RoutingManifest["pprRoutes"] = {};
  // N16: PPR-capable route TEMPLATES whose build emitted NO fallback shell, each tagged with the
  // unresolved ROOT params that stopped it. See the types.ts doc comment — the pool needs both
  // the membership (a PPR route, so keep it out of the emulated-SSG flip) and the root-param
  // flavour (the only flavour that must run NON-minimal).
  const pprCapableRoutes: Record<string, { rootParams: string[]; allowQuery?: string[] }> = {};
  const dynamicRouteRootParams = readDynamicRouteFallbackRootParams(resolvedDistDir);
  for (const prerender of outputs.prerenders) {
    const config = prerender.config as Record<string, unknown>;
    const fb = (
      prerender as {
        fallback?: {
          postponedState?: string;
          filePath?: string;
          initialHeaders?: Record<string, string | string[]>;
          initialRevalidate?: unknown;
          initialExpiration?: unknown;
        };
      }
    ).fallback;
    // N16: PPR-capable but with NO build-emitted shell (`fallback: null`). Deliberately DISJOINT
    // from pprRoutes: shell-bearing entries are handled via handlerPprInfo. Restricted to
    // prerender-manifest `dynamicRoutes` members, i.e. route TEMPLATES: an earlier revision keyed
    // this by every PARTIALLY_STATIC output, which pulled in the concrete generateStaticParams
    // prerenders (`/without-io/foo`) and `/_global-error` and flipped them non-minimal.
    // prerender-manifest.json keys routes WITHOUT the basePath while adapter outputs carry it, so
    // a raw lookup never matched under a basePath: no shell-less root-param template was
    // recognized, the pool rendered it minimal, and the response stopped at the static shell
    // ("Loading…", the dynamic holes never resumed) — Next 16.5 e2e
    // app-dir/adapter-route-navigation (`basePath: "/base"`, root params outside
    // generateStaticParams, and `cash$2` which only the generic template matches encoded).
    const rootParams = dynamicRouteRootParams.get(
      prerenderManifestRouteKey(prerender.pathname, basePath),
    );
    if (config.renderingMode === "PARTIALLY_STATIC" && rootParams !== undefined) {
      // Shell-BEARING templates are handled via pprRoutes/handlerPprInfo and are deliberately
      // DISJOINT from this map, so keep the existing `fallback: null` restriction.
      if (!(fb?.postponedState && fb.filePath)) {
        pprCapableRoutes[prerender.pathname] = {
          rootParams,
          // Shell-less templates partition the platform cache key too
          // (the with-root same-entry cells prove sharing through the header alone).
          ...(Array.isArray(config.allowQuery)
            ? {
                allowQuery: config.allowQuery.filter((q): q is string => typeof q === "string"),
              }
            : {}),
        };
      }
    }
    if (config.renderingMode === "PARTIALLY_STATIC" && fb?.postponedState && fb.filePath) {
      // Shell cache tags come from the build's initialHeaders (x-next-cache-tags = the
      // `_N_T_/…` implicit path tags). The pool checks them against the shared Valkey manifest
      // to decide resume-vs-blocking-render. Not `x-nextjs-stale-time` — that's client-router
      // stale time, not server expiry.
      const rawTags = fb.initialHeaders?.["x-next-cache-tags"];
      const tags =
        typeof rawTags === "string"
          ? rawTags
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean)
          : Array.isArray(rawTags)
            ? rawTags
                .flatMap((t) => t.split(","))
                .map((t) => t.trim())
                .filter(Boolean)
            : undefined;
      pprRoutes[prerender.pathname] = {
        postponedState: fb.postponedState,
        fallbackFilePath: runtimeFilePath(fb.filePath),
        ...((prerender as { pprChain?: { headers?: Record<string, string> } }).pprChain?.headers
          ? {
              chainHeaders: (prerender as { pprChain: { headers: Record<string, string> } })
                .pprChain.headers,
            }
          : {}),
        ...(fb.initialHeaders ? { initialHeaders: fb.initialHeaders } : {}),
        ...(typeof (fb as { initialStatus?: unknown }).initialStatus === "number"
          ? { initialStatus: (fb as { initialStatus: number }).initialStatus }
          : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
        ...(typeof fb.initialRevalidate === "number" ? { revalidate: fb.initialRevalidate } : {}),
        ...(typeof fb.initialExpiration === "number" ? { expire: fb.initialExpiration } : {}),
        // The build's statement of which params PARTITION the platform
        // cache key (never-enumerable params are excluded). Dispatch's seen-key registry
        // computes HIT-vs-PRERENDER from exactly this list.
        ...(Array.isArray(config.allowQuery)
          ? { allowQuery: config.allowQuery.filter((q): q is string => typeof q === "string") }
          : {}),
      };
    }
  }

  // Every emitted pathname ends up spliced into quoted YAML in the HTTPRoute
  // prefix rules (gateway.ts) — reject `"`/`\`/control characters at the source.
  // Public files join the set: `next start` serves them as FILESYSTEM routes (between
  // beforeFiles and afterFiles), so a rewrite destination like `/another.txt` must resolve —
  // without them @next/routing fell through and every rewrite-to-public-file 404'd
  // (full-run v4: custom-routes-catchall, i18n-ignore-rewrite-source-locale).
  // Emit the same basePath-prefixed and (when i18n is configured) default-locale public
  // pathnames that the pool builds, so ext_proc (`routing-service`) and the pool's Phase-1
  // resolver agree on check_fs matches (preventing catch-all/fallback hijacking under i18n
  // and preventing unprefixed `/file.txt` leaks outside `basePath`).
  const pathnames = [
    ...new Set([
      ...collectOutputPathnames(outputs),
      ...buildPublicRoutingPathnames(
        collectPublicPathnames(projectDir),
        basePath,
        extractDefaultLocales(i18n),
      ),
    ]),
  ].sort();
  for (const pathname of pathnames) {
    assertSafePathname(pathname);
  }

  const manifest: RoutingManifest = {
    // rsc is inside routeGraph per design doc §5.3
    routeGraph: {
      // See customRouteSources: @next/routing's one global flag cannot represent Next's split
      // policy. Dynamic routes remain raw and sensitive at every ordered resolution stage.
      caseSensitive: true,
      beforeMiddleware: customRouteSources(routing.beforeMiddleware, caseSensitive),
      beforeFiles: customRouteSources(routing.beforeFiles, caseSensitive),
      afterFiles: customRouteSources(routing.afterFiles, caseSensitive),
      dynamicRoutes: routing.dynamicRoutes,
      onMatch: customRouteSources(routing.onMatch, caseSensitive),
      fallback: customRouteSources(routing.fallback, caseSensitive),
      shouldNormalizeNextData: routing.shouldNormalizeNextData,
      rsc: routing.rsc,
    },
    pathnames,
    i18n: i18n ?? null,
    buildId,
    builtAt: stableBuiltAt(resolvedDistDir),
    basePath,
    distDir: runtimeDistDir,
    trailingSlash,
    // Omit the default so retained manifests from older builds remain byte-compatible and
    // continue to log. Next's object-form controls apply to its development logger; this
    // production access-log opt-out deliberately follows only the top-level false contract.
    ...(requestLogging === false ? { requestLogging: false as const } : {}),
    ...(trustForwardedHost === true ? { trustForwardedHost: true as const } : {}),
    middleware: outputs.middleware
      ? {
          filePath: runtimeFilePath(outputs.middleware.filePath),
          runtime: middlewareRuntime(outputs.middleware),
          ...(middlewareRuntime(outputs.middleware) === "go"
            ? { executablePath: runtimeFilePath(outputs.middleware.filePath) }
            : {}),
          matchers: (
            (outputs.middleware as { config?: { matchers?: MiddlewareMatcherBuild[] } }).config
              ?.matchers ?? []
          ).map((m) => {
            assertSafeMatcherConditions(m);
            return {
              regexp: m.sourceRegex,
              ...(m.has ? { has: redactPreviewModeId(m.has, previewIdentity.previewModeId) } : {}),
              ...(m.missing
                ? { missing: redactPreviewModeId(m.missing, previewIdentity.previewModeId) }
                : {}),
              originalSource: m.source,
            };
          }),
        }
      : null,
    poolAssignments,
    ...(defaultPool ? { defaultPool } : {}),
    ...(Object.keys(routeExecutionTimeouts).length > 0 ? { routeExecutionTimeouts } : {}),
    ...(Object.keys(poolResponseHeadTimeouts).length > 0 ? { poolResponseHeadTimeouts } : {}),
    pprRoutes,
    // Sorted so two chart generations of the same build are byte-identical.
    pprCapableRoutes: Object.fromEntries(
      Object.entries(pprCapableRoutes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
    nextVersion,
  };
  annotateAppendedArrayParams(manifest.routeGraph, readRoutesManifestRewrites(resolvedDistDir));
  separateConfigSetCookies(manifest.routeGraph, resolvedDistDir, projectDir);
  // Next also writes the id into the ROUTE GRAPH: `fallback: false` dynamic routes carry
  // `has: [{type: "cookie", key: "__prerender_bypass", value: <previewModeId>}, …]` so a draft-mode
  // request may render an ungenerated path (build-complete.js fallbackFalseHasCondition).
  manifest.routeGraph = mapRouteGraphRoutes(manifest.routeGraph, (routes) =>
    redactPreviewModeRoutes(routes, previewIdentity.previewModeId),
  );
  assertManifestCarriesNoPreviewSecrets(manifest, previewIdentity.secrets);
  assertPreviewConditionsRedacted(manifest);
  return manifest;
}
