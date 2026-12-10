// Constructor options for a Node-side IncrementalCache the pool builds itself (the cold-replica
// edge fallback in pool-server/index.ts). Mirrors NextNodeServer.getIncrementalCache.
//
// The constructor contract changed between the supported releases:
//   - 16.3 reads `getPrerenderManifest()` and derives the preview id from its `preview` field.
//   - 16.5 takes `prerenderManifest` and `previewProps` directly and dereferences
//     `previewProps.previewModeId` unconditionally (incremental-cache/index.ts). Passing only the
//     16.3 shape threw `Cannot read properties of undefined (reading 'previewModeId')`; the
//     caller swallows construction errors, so on 16.5 every cold replica silently ran edge
//     functions without the shared cache and their revalidateTag writes were lost (G3).
// Supplying both shapes keeps one call site valid on every supported release; each version
// ignores the keys it does not know.
export interface PreviewProps {
  previewModeId: string;
  previewModeSigningKey: string;
  previewModeEncryptionKey: string;
}

export function fallbackIncrementalCacheOptions(options: {
  fs: unknown;
  serverDistDir: string;
  previewProps: PreviewProps;
  CurCacheHandler: unknown;
}): Record<string, unknown> {
  // The edge fallback only needs the fetch/tag surface; route cache controls stay empty exactly
  // as before (an empty manifest answers "no build-time lifetime" for every key).
  const prerenderManifest = {
    version: -1,
    routes: {},
    dynamicRoutes: {},
    notFoundRoutes: [],
    preview: options.previewProps,
  };
  return {
    fs: options.fs,
    dev: false,
    flushToDisk: false,
    fetchCache: true,
    minimalMode: false,
    serverDistDir: options.serverDistDir,
    requestHeaders: {},
    // 16.3 shape.
    getPrerenderManifest: () => prerenderManifest,
    // 16.5 shape.
    prerenderManifest,
    previewProps: options.previewProps,
    CurCacheHandler: options.CurCacheHandler,
  };
}
