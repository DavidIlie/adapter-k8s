// src/emit/metadata.ts
//
// build-metadata.json — the hand-off from build to `adapter-k8s deploy` (which reads
// cacheEnabled/cacheManaged to provision or tear down the managed Memorystore, and pools
// to coordinate versioned resources across a cutover).
//
// N50 (review, Medium): every field used to be optional with a `??` default HERE:
//   - `failureModeAllow ?? true` defaulted to fail-OPEN — the middleware-BYPASS direction —
//     in the one file whose entire purpose is recording the fail-closed decision (invariant
//     2). Latent, because the generator always passes a value, but the trap pointed the
//     wrong way: any future caller that forgets the field would silently record "the edge
//     may bypass middleware".
//   - `containerStrategy ?? "traced-assets"` and `cacheEnabled ?? false` duplicated
//     config.ts `applyDefaults`, so the two would drift the moment either changed.
// Both are fixed the same way: the fields are REQUIRED. Callers supply defaults once, in
// applyDefaults (config.ts), and this file only serializes what it is given.
import { parseTargetPlatform, type TargetPlatform } from "../target-platform.js";
import type { PoolImageLayout } from "../pool-image-layout.js";
import type { ImageRepositoriesMetadata } from "../image-repositories.js";

export function generateBuildMetadata({
  buildId,
  nextBuildId,
  nextVersion,
  adapterVersion,
  targetPlatform,
  poolNames,
  goOnlyPools,
  defaultPool,
  generatedAt,
  provider,
  namespace,
  containerRegistry,
  nodeCidrs,
  podCidrs,
  containerStrategy,
  poolImageLayout,
  hasMiddleware,
  failureModeAllow,
  cacheEnabled,
  compressionEnabled,
  cacheManaged,
  cacheExistingSecret,
  incrementalCacheHandler,
  cacheMemorystore,
  distDir,
  fetchCacheSource,
  compositionPlan,
  imagePullSecrets,
  imageRepositories,
}: {
  buildId: string;
  /**
   * Raw build id Next wrote to `<distDir>/BUILD_ID` (`ctx.buildId`). Usually equals `buildId`,
   * but under `deploymentId` mode Next writes its pinned constant while `buildId` carries the
   * unique deployment id; `emit` matches `<distDir>/BUILD_ID` against this field to detect
   * whether an existing build output belongs to the current `.next` build.
   */
  nextBuildId?: string | undefined;
  nextVersion: string;
  /**
   * The `@next-community/adapter-k8s` version that ran `onBuildComplete` — read from the
   * adapter's own package.json, so it names the adapter that SHAPED this build's artifacts even
   * if the app's dependency is upgraded before `emit`. Undefined only when that file is
   * unreadable (a linked checkout without one); never guessed.
   */
  adapterVersion: string | undefined;
  /** OCI platform used for native staging, image builds, digest selection, and scheduling. */
  targetPlatform: TargetPlatform;
  poolNames: string[];
  /** Pools emitted with the zero-Node distroless `go-front` image. */
  goOnlyPools?: string[] | undefined;
  /** Pool selected by the stable portable origin Service. */
  defaultPool: string;
  /**
   * Project-relative dist dir (the S20-validated `distDirRel`, usually ".next"). The deploy
   * step needs it to re-stage `<distDir>/cache/fetch-cache` into the image contexts before
   * `docker build` — the build's own staging races the async fetch-cache writes (see
   * refreshFetchCacheStaging in cli/deploy.ts).
   */
  distDir: string;
  fetchCacheSource?: { workspace: string; dist: string };
  /**
   * Build timestamp. Must be STABLE for a given build (adapter.ts passes the routing
   * manifest's `builtAt`, which is anchored to SOURCE_DATE_EPOCH / the BUILD_ID mtime) —
   * a wall-clock stamp made every chart/metadata regeneration differ, which defeats the
   * only audit for invariant 5 (diff a regenerated artifact against what was applied).
   */
  generatedAt: string;
  containerStrategy: "traced-assets" | "shared-image";
  /** Optional so a newer CLI can still deploy standalone contexts emitted by older builds. */
  poolImageLayout?: PoolImageLayout | undefined;
  hasMiddleware: boolean;
  /** ext_proc callout failure policy. `false` = fail CLOSED (middleware is never bypassed). */
  failureModeAllow: boolean;
  cacheEnabled: boolean;
  compressionEnabled?: boolean;
  /** cache enabled with no BYO url or existingSecret ⇒ the deploy step must provision managed Memorystore. */
  cacheManaged: boolean;
  /** Operator-managed Secret name (`cache.existingSecret`) supplying Valkey url/auth/ca. */
  cacheExistingSecret?: string | undefined;
  /**
   * Whether the adapter's Valkey-backed INCREMENTAL cache handler (ISR + PPR shells) is
   * registered in next.config for this build. False when the app defines EDGE middleware
   * (the handler cannot be bundled into the edge runtime) or brings its own cacheHandler —
   * in which case ISR/PPR-shell revalidation is per-replica even though the shared cache is
   * still provisioned and still backs `use cache` (V2 handler, registered at runtime).
   */
  incrementalCacheHandler: boolean;
  cacheMemorystore?:
    | { region?: string; sizeGb?: number; tier?: string; auth?: boolean }
    | undefined;
  /**
   * Which provider this build targets. The CLI is otherwise unable to tell: it infers "GCP"
   * from the presence of infrastructure.json fields, so a generic build looked to `deploy`
   * exactly like a misconfigured GKE one — it skipped image-digest resolution (silently
   * bypassing the --allow-mutable-tags gate), could not pin a kube context, and tried to
   * discover NetworkPolicy ranges through gcloud.
   */
  provider: string;
  /** Namespace qualified into the ext_proc authority at build time. */
  namespace: string;
  /**
   * Registry the emitted chart's image references were built against. The routing tier's image
   * is baked into its Deployment template at BUILD time, so a chart is only valid for the
   * registry it was emitted for — see the fingerprint check in deploy.ts.
   */
  containerRegistry?: string | undefined;
  /**
   * networkPolicy.nodeCidrs (or the legacy provider.generic.nodeCidrs, which maps in) —
   * deploy prefers it over live node discovery, and emit REQUIRES it for the strict posture.
   */
  nodeCidrs?: string[] | undefined;
  /** networkPolicy.podCidrs — the emit path's replacement for deploy-time pod-CIDR discovery. */
  podCidrs?: string[] | undefined;
  compositionPlan?: { digest: string; targetFingerprint: string } | undefined;
  /**
   * config `imagePullSecrets` — the registry-pull Secret names baked into every rendered
   * pod spec. Recorded so `adapter-k8s emit` can surface them in the bundle README (the
   * operator must make them exist in the target namespace; the adapter never creates them).
   */
  imagePullSecrets?: string[] | undefined;
  /**
   * Resolved OCI image repository names (relative to `containerRegistry`) for shared, pool,
   * and routing-service images. Recorded so `deploy`, `emit`, and digest resolution always
   * use the exact same derivation as the emitted chart.
   */
  imageRepositories?: ImageRepositoriesMetadata | undefined;
}): string {
  const safeTargetPlatform = parseTargetPlatform(targetPlatform, "build metadata targetPlatform");
  return JSON.stringify(
    {
      buildId,
      ...(nextBuildId ? { nextBuildId } : {}),
      nextVersion,
      ...(adapterVersion ? { adapterVersion } : {}),
      targetPlatform: safeTargetPlatform,
      provider,
      namespace,
      ...(containerRegistry ? { containerRegistry } : {}),
      ...(nodeCidrs && nodeCidrs.length > 0 ? { nodeCidrs } : {}),
      ...(podCidrs && podCidrs.length > 0 ? { podCidrs } : {}),
      ...(imagePullSecrets && imagePullSecrets.length > 0 ? { imagePullSecrets } : {}),
      ...(imageRepositories ? { imageRepositories } : {}),
      pools: poolNames,
      ...(goOnlyPools && goOnlyPools.length > 0 ? { goOnlyPools } : {}),
      defaultPool,
      ...(compositionPlan ? { compositionPlan } : {}),
      generatedAt,
      distDir,
      ...(fetchCacheSource ? { fetchCacheSource } : {}),
      containerStrategy,
      ...(poolImageLayout ? { poolImageLayout } : {}),
      hasMiddleware,
      failureModeAllow,
      cacheEnabled,
      ...(compressionEnabled !== undefined ? { compressionEnabled } : {}),
      cacheManaged,
      ...(cacheExistingSecret ? { cacheExistingSecret } : {}),
      incrementalCacheHandler,
      ...(cacheMemorystore ? { cacheMemorystore } : {}),
    },
    null,
    2,
  );
}
