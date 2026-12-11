// src/next-runtime/go-outputs.ts
import { chmod, stat } from "node:fs/promises";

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
 *   - `allowGoProxy` (enabled by `experimental: { goRoutes: true }`): both the ext_proc routing
 *     tier and pool Phase 1 supervise the `proxy.go` executable as a child process
 *     (`next-runtime/go-proxy.ts`).
 */
export interface GoRuntimeOutputAllowances {
  /** Admit `runtime: "go"` App Route outputs (`route.go`). */
  allowGoRoutes?: boolean;
  /** Admit a `runtime: "go"` middleware output (`proxy.go`). */
  allowGoProxy?: boolean;
}

/** The `proxy.go` middleware output of a build, when it has one. */
export function goProxyOutput(outputs: unknown): { filePath: string } | undefined {
  const middleware = (outputs as { middleware?: { runtime?: unknown; filePath?: unknown } } | null)
    ?.middleware;
  if (middleware?.runtime !== "go") return undefined;
  if (typeof middleware.filePath !== "string" || middleware.filePath === "") {
    throw new Error(
      "[adapter-k8s] The build's proxy.go output has no executable path; cannot stage it.",
    );
  }
  return { filePath: middleware.filePath };
}

/**
 * Make a staged copy of the Go proxy executable runnable by the image's unprivileged user.
 * The copy keeps whatever mode the build host gave the source, and both tiers refuse to start
 * on a file they cannot execute — so a restrictive umask would otherwise pass the build and
 * fail every pod at boot. Throws when the copy is not there: staging records its failures for a
 * later report, and a proxy that did not reach the image must stop the build at this step.
 */
export async function markStagedGoProxyExecutable(stagedPath: string): Promise<void> {
  const info = await stat(stagedPath).catch(() => null);
  if (!info?.isFile()) {
    throw new Error(
      `[adapter-k8s] The proxy.go executable was not staged at ${stagedPath}. Refusing to emit ` +
        `an image without the proxy the build requires.`,
    );
  }
  await chmod(stagedPath, 0o755);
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
      `proxy.go is off by default: enable \`experimental: { goRoutes: true }\` in the ` +
        `adapter-k8s config on a Linux host matching the target platform, or use proxy.ts / ` +
        `middleware.ts instead.`,
    );
  }
  if (refusedOther) {
    reasons.push(
      `Only App Router route.go handlers (appRoutes) and proxy.go (middleware) can run on the ` +
        `Go runtime; the other Go outputs listed have no runtime in adapter-k8s.`,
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

/**
 * True when a pool owns at least one route output and every output in it runs on the Go
 * runtime (`route.go`). Such a pool can run the zero-Node distroless `go-front` image when
 * an ext_proc routing tier is present to mint `x-internal-dispatch-proof`.
 */
export function isGoOnlyPool(pool: { outputs: ReadonlyArray<{ runtime?: unknown }> }): boolean {
  return pool.outputs.length > 0 && pool.outputs.every((o) => o.runtime === "go");
}

/**
 * Determine which pools qualify for the zero-Node distroless `go-front` image and identify
 * the fallback Node pool Service for untrusted / body-capable requests.
 *
 * Requires `experimental.goRoutes`, per-pool images (not `shared-image`), an active
 * ext_proc routing tier (GKE traffic extension or Envoy Gateway) so normal traffic arrives
 * with a verified `x-internal-dispatch-proof`, AND at least one sibling Node pool to serve
 * as the fallback for mutating requests under middleware, `/_not-found`, and `retention-cleanup`.
 * Prefers a non-empty Node pool (`pool.outputs.length > 0`) as `fallbackNodePool`, falling back
 * to any non-Go pool if all non-Go pools are empty. If an app has no Node pool at all, every
 * Go pool stays on the Node pool image (`GoProcessManager`) so local Phase-1 routing works.
 */
export function resolveGoOnlyPools<T extends { outputs: ReadonlyArray<{ runtime?: unknown }> }>(
  pools: ReadonlyMap<string, T>,
  opts: {
    goRoutesEnabled: boolean;
    sharedImage: boolean;
    hasRoutingService: boolean;
  },
): {
  goOnlyPools: Set<string>;
  fallbackNodePool: string | undefined;
} {
  let nonEmptyNodePool: string | undefined;
  let anyNodePool: string | undefined;
  const candidateGoOnlyPools: string[] = [];

  for (const [poolName, pool] of pools) {
    if (isGoOnlyPool(pool)) {
      candidateGoOnlyPools.push(poolName);
    } else {
      if (anyNodePool === undefined) anyNodePool = poolName;
      if (nonEmptyNodePool === undefined && pool.outputs.length > 0) {
        nonEmptyNodePool = poolName;
      }
    }
  }

  const fallbackNodePool = nonEmptyNodePool ?? anyNodePool;
  const goOnlyPools = new Set<string>();
  if (
    opts.goRoutesEnabled &&
    !opts.sharedImage &&
    opts.hasRoutingService &&
    fallbackNodePool !== undefined
  ) {
    for (const poolName of candidateGoOnlyPools) {
      goOnlyPools.add(poolName);
    }
  }
  return { goOnlyPools, fallbackNodePool };
}
