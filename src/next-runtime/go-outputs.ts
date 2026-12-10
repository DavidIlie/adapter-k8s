// src/next-runtime/go-outputs.ts

/**
 * Next 16.5 `experimental.goRoutes` (vercel/next.js#100130, #101464, backported in #102610).
 *
 * A `route.go` handler reaches `onBuildComplete` as an ordinary route output with
 * `runtime: "go"` whose `filePath` is ONE native executable shared by every Go route
 * (`.next/server/go-routes-<hash>`); a `proxy.go` arrives as `outputs.middleware` with
 * `runtime: "go"`. The adapter has no Go runtime: the pool server `import()`s every handler as
 * JavaScript. MEASURED on a real 16.5.0 build (2026-12-03): on a Linux CI host whose arch
 * matches the target the native-artifact guard passes, the build and the blue/green cutover go
 * green, and every Go route then answers 500 (`SyntaxError` loading the executable); `proxy.go`
 * crash-loops every pool after the images were pushed. On macOS the build failed only by accident,
 * with a native-addon message that never mentions Go.
 *
 * Next also cannot cross-compile the executable (`GOOS=linux next build` still emits the host's
 * binary), so honest support needs a Linux build stage per target platform. Until then refuse the
 * build up front, before anything is staged or pushed, and name the routes.
 */
export function assertNoGoRuntimeOutputs(outputs: unknown): void {
  if (!outputs || typeof outputs !== "object") return;
  const offenders: string[] = [];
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
      offenders.push(`${name} (${kind})`);
    }
  }
  if (offenders.length === 0) return;
  throw new Error(
    `[adapter-k8s] This build contains Go handlers from Next.js experimental.goRoutes: ` +
      `${offenders.join(", ")}. adapter-k8s cannot run them yet — the pool server loads every ` +
      `handler as JavaScript, so each Go route would deploy successfully and then answer 500 ` +
      `(and proxy.go would crash every pool). Remove the route.go / proxy.go files or disable ` +
      `experimental.goRoutes to deploy with this adapter.`,
  );
}
