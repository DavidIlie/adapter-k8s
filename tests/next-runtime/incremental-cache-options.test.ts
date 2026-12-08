// G3: the pool's cold-replica edge fallback builds its own IncrementalCache. 16.5 changed the
// constructor from `getPrerenderManifest()` to `prerenderManifest` + `previewProps`, and passing
// only the old shape threw inside a swallowed try (edge revalidateTag silently lost).
import { describe, expect, it } from "vitest";
import { IncrementalCache } from "next/dist/server/lib/incremental-cache/index.js";
import { fallbackIncrementalCacheOptions } from "../../src/next-runtime/incremental-cache-options.js";

const previewProps = {
  previewModeId: "preview-id",
  previewModeSigningKey: "signing",
  previewModeEncryptionKey: "encryption",
};

class RecordingHandler {
  static created = 0;
  constructor() {
    RecordingHandler.created++;
  }
  async get() {
    return null;
  }
  async set() {}
  async revalidateTag() {}
  resetRequestCache() {}
}

describe("fallbackIncrementalCacheOptions", () => {
  it("constructs the installed Next IncrementalCache with the registered handler", () => {
    const options = fallbackIncrementalCacheOptions({
      fs: undefined,
      serverDistDir: "/tmp/does-not-matter/server",
      previewProps,
      CurCacheHandler: RecordingHandler,
    });
    const before = RecordingHandler.created;
    const cache = new IncrementalCache(options as never) as unknown as {
      cacheHandler?: unknown;
      isOnDemandRevalidate?: boolean;
    };
    expect(cache.cacheHandler).toBeInstanceOf(RecordingHandler);
    expect(RecordingHandler.created).toBe(before + 1);
    expect(cache.isOnDemandRevalidate).not.toBe(true);
  });

  it("keeps the pre-16.5 getPrerenderManifest shape alongside the new keys", () => {
    const options = fallbackIncrementalCacheOptions({
      fs: undefined,
      serverDistDir: "/srv/server",
      previewProps,
      CurCacheHandler: RecordingHandler,
    });
    const legacy = (options.getPrerenderManifest as () => { preview: unknown })();
    expect(legacy.preview).toEqual(previewProps);
    expect(options.prerenderManifest).toBe(legacy);
    expect(options.previewProps).toEqual(previewProps);
    expect(options.minimalMode).toBe(false);
  });
});
