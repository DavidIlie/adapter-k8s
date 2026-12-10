import { createRequire } from "node:module";
import path from "node:path";
import type { ResponseCacheOwner } from "next/dist/server/lib/route-cache-key.js";

export type RouteCacheKeyFn = (pathname: string, owner: ResponseCacheOwner) => string;

/**
 * Resolve Next 16.3.8+ / 16.5's `getRouteCacheKey` from the app's own `next` install so build-time
 * staging and runtime pool lookups share the exact same key derivation. Returns `undefined` on
 * older Next releases where response-cache keys are plain pathnames.
 */
export function resolveRouteCacheKey(appDir: string): RouteCacheKeyFn | undefined {
  try {
    const appRequire = createRequire(path.join(appDir, "package.json"));
    const candidate = (
      appRequire("next/dist/server/lib/route-cache-key") as { getRouteCacheKey?: unknown }
    ).getRouteCacheKey;
    return typeof candidate === "function" ? (candidate as RouteCacheKeyFn) : undefined;
  } catch {
    return undefined;
  }
}
