// Cross-bundle request context shared between `pool-server.cjs` and `cache-handler.cjs`.
// Those two entrypoints are separate esbuild bundles loaded in the same Node process, so a
// module-local AsyncLocalStorage would be duplicated. Storing the ALS instance on a
// `Symbol.for(...)` global slot keeps both bundles on the exact same store (same pattern as
// `register.ts`), while `readIncrementalCacheRequestContext()` stays 100% edge-safe (no static
// `node:*` imports at module evaluation).

export interface IncrementalCacheRequestContext {
  /**
   * True for dynamic-RSC navigations/runtime-prefetches and Server Action requests.
   * In Next 16.3.8+ `app-page-runtime`, those requests never take the `isFallback` template path
   * (`!isRSCRequest || isStaticPrefetchRequest`), and returning `lastModified: -1` on hard expiry
   * causes `response: "empty"` routes to reuse the expired entry's postponed RDC instead of
   * blocking on a fresh render. Returning `null` matches `next start` (fresh render + background
   * prerender).
   */
  bypassExpiredConcretePprSignal?: boolean;
}

const REQUEST_CONTEXT_STORAGE_SYMBOL = Symbol.for(
  "@next-community/adapter-k8s/incremental-cache-request-context",
);

interface RequestContextStorage {
  getStore(): IncrementalCacheRequestContext | undefined;
  run<T>(store: IncrementalCacheRequestContext, callback: () => T): T;
}

function getOrCreateStorage(): RequestContextStorage | undefined {
  const globals = globalThis as Record<symbol, RequestContextStorage | undefined>;
  const existing = globals[REQUEST_CONTEXT_STORAGE_SYMBOL];
  if (existing) return existing;
  const getBuiltin = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
    .process?.getBuiltinModule;
  if (!getBuiltin) return undefined;
  const asyncHooks = getBuiltin("node:async_hooks") as
    | { AsyncLocalStorage?: new () => RequestContextStorage }
    | undefined;
  if (!asyncHooks?.AsyncLocalStorage) return undefined;
  const storage = new asyncHooks.AsyncLocalStorage();
  globals[REQUEST_CONTEXT_STORAGE_SYMBOL] = storage;
  return storage;
}

export function readIncrementalCacheRequestContext(): IncrementalCacheRequestContext | undefined {
  const globals = globalThis as Record<symbol, RequestContextStorage | undefined>;
  return globals[REQUEST_CONTEXT_STORAGE_SYMBOL]?.getStore();
}

export function runWithIncrementalCacheRequestContext<T>(
  ctx: IncrementalCacheRequestContext,
  callback: () => T,
): T {
  const storage = getOrCreateStorage();
  if (!storage) return callback();
  return storage.run(ctx, callback);
}
