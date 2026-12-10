// src/next-runtime/go-outputs.ts

/**
 * Next 16.5 `experimental.goRoutes` (vercel/next.js#100130, #101464, backported in #102610).
 *
 * A `route.go` handler reaches `onBuildComplete` as an ordinary route output with
 * `runtime: "go"` whose `filePath` is ONE native executable shared by every Go route
 * (`.next/server/go-routes-<hash>`); a `proxy.go` arrives as `outputs.middleware` with
 * `runtime: "go"`. Neither is JavaScript, and the pool server `import()`s every handler it is
 * not told otherwise about. MEASURED on a real 16.5.0 build (2026-12-03) before any Go support
 * existed: on a Linux CI host whose arch matches the target the native-artifact guard passes,
 * the build and the blue/green cutover go green, and every Go route then answers 500
 * (`SyntaxError` loading the executable); `proxy.go` crash-loops every pool after the images
 * were pushed. On macOS the build failed only by accident, with a native-addon message that
 * never mentions Go.
 *
 * So Go outputs are refused up front, before anything is staged or pushed, unless the operator
 * opted in to the runtime that can actually execute them:
 *
 *   - `allowGoRoutes` (adapter config `experimental: { goRoutes: true }`): the pool supervises
 *     the shared executable as a child process and proxies `runtime: "go"` App Route outputs to
 *     it. Only `outputs.appRoutes` is admitted; a Go output of any other kind has no runtime.
 *   - `allowGoProxy`: `proxy.go` runs in the routing tier, which has no Go runtime yet. It stays
 *     refused even when Go routes are allowed, because ext_proc fails closed for an app with
 *     middleware and a proxy that cannot load would take every request down with it.
 */
export interface GoRuntimeOutputAllowances {
  /** Admit `runtime: "go"` App Route outputs (`route.go`). */
  allowGoRoutes?: boolean;
  /** Admit a `runtime: "go"` middleware output (`proxy.go`). */
  allowGoProxy?: boolean;
}

interface GoOutputRef {
  kind: string;
  name: string;
}

function collectGoOutputs(outputs: unknown): GoOutputRef[] {
  if (!outputs || typeof outputs !== "object") return [];
  const found: GoOutputRef[] = [];
  for (const [kind, value] of Object.entries(outputs as Record<string, unknown>)) {
    const items = Array.isArray(value) ? value : value ? [value] : [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const { runtime, pathname, sourcePage } = item as {
        runtime?: unknown;
        pathname?: unknown;
        sourcePage?: unknown;
      };
      if (runtime !== "go") continue;
      const name =
        kind === "middleware"
          ? "proxy.go"
          : typeof sourcePage === "string"
            ? `${sourcePage}.go`
            : String(pathname);
      found.push({ kind, name });
    }
  }
  return found;
}

export function assertNoGoRuntimeOutputs(
  outputs: unknown,
  opts: GoRuntimeOutputAllowances = {},
): void {
  const allowGoRoutes = opts.allowGoRoutes === true;
  const allowGoProxy = opts.allowGoProxy === true;
  const refused = collectGoOutputs(outputs).filter(({ kind }) =>
    kind === "middleware" ? !allowGoProxy : !(allowGoRoutes && kind === "appRoutes"),
  );
  if (refused.length === 0) return;

  const list = refused.map(({ kind, name }) => `${name} (${kind})`).join(", ");
  const refusedProxy = refused.some(({ kind }) => kind === "middleware");
  const refusedRoutes = refused.some(({ kind }) => kind === "appRoutes");
  const refusedOther = refused.some(({ kind }) => kind !== "middleware" && kind !== "appRoutes");

  const reasons: string[] = [];
  if (refusedRoutes) {
    reasons.push(
      `route.go handlers are off by default: without the Go route runtime the pool server ` +
        `would load each one as JavaScript, deploy successfully and then answer 500. Set ` +
        `\`experimental: { goRoutes: true }\` in the adapter-k8s config to run them (the build ` +
        `must then run on a Linux host or container matching the target platform), or remove ` +
        `the route.go files.`,
    );
  }
  if (refusedProxy) {
    reasons.push(
      `proxy.go is not supported${allowGoRoutes ? " even with `experimental: { goRoutes: true }`" : ""}: ` +
        `the routing tier cannot execute a Go proxy, and it fails closed for an app with ` +
        `middleware, so every request would fail. Use proxy.ts / middleware.ts, or remove ` +
        `proxy.go.`,
    );
  }
  if (refusedOther) {
    reasons.push(
      `Only App Router route.go handlers (appRoutes) can run on the Go route runtime; the ` +
        `other Go outputs listed have no runtime in adapter-k8s.`,
    );
  }
  throw new Error(
    `[adapter-k8s] This build contains Go handlers from Next.js experimental.goRoutes that ` +
      `adapter-k8s will not deploy: ${list}. ${reasons.join(" ")}`,
  );
}

/** A `runtime: "go"` App Route output as Next 16.5.1 emits it. */
export interface GoRouteOutput {
  id: string;
  pathname: string;
  filePath: string;
}

/**
 * The Go App Route outputs of a build, and the one executable they share.
 *
 * Next compiles every `route.go` of a build into a single program and throws if two routes
 * name different executables (build-complete.ts, "Go routes must share one executable"). The
 * pool runtime depends on that — it supervises exactly one child — so the adapter re-checks it
 * here instead of assuming it, and fails the build if a future Next release changes the shape.
 */
export function collectGoRouteOutputs(outputs: unknown): {
  routes: GoRouteOutput[];
  executable: string | undefined;
} {
  const routes: GoRouteOutput[] = [];
  const appRoutes = (outputs as { appRoutes?: unknown } | null | undefined)?.appRoutes;
  for (const item of Array.isArray(appRoutes) ? appRoutes : []) {
    if (!item || typeof item !== "object") continue;
    const { runtime, id, pathname, filePath } = item as Record<string, unknown>;
    if (runtime !== "go") continue;
    if (typeof id !== "string" || typeof pathname !== "string" || typeof filePath !== "string") {
      throw new Error(
        `[adapter-k8s] Unsupported Next.js Go route output: expected string id, pathname and ` +
          `filePath, got ${JSON.stringify({ id, pathname, filePath })}.`,
      );
    }
    routes.push({ id, pathname, filePath });
  }
  const executables = [...new Set(routes.map((route) => route.filePath))];
  if (executables.length > 1) {
    throw new Error(
      `[adapter-k8s] Unsupported Next.js Go route output: expected every route.go to share one ` +
        `executable, found ${executables.length} (${executables.join(", ")}).`,
    );
  }
  return { routes, executable: executables[0] };
}
