// src/image-repositories.ts
//
// Single source of truth for deriving OCI image repository names across chart generation
// (`values.yaml`, `routing-service-deployment.yaml`), build metadata, Docker build/push
// commands (`pipeline/images.ts`), and post-push digest resolution (`cli/deploy.ts`,
// `cli/emit.ts`).
//
// Previously every release pushed to `<registry>/nextjs-app-<pool>` and
// `<registry>/routing-service`, so multiple apps sharing one container registry (e.g.
// `ghcr.io/<owner>` or a shared Artifact Registry repository) collided on the same packages.
// Defaulting the repository prefix to `releaseName` isolates each release's images while
// `image.repositoryPrefix` and `image.routingServiceRepository` keep explicit overrides
// (including legacy names during migration).
import {
  assertSafeImageRepository,
  assertSafePoolName,
  assertSafeReleaseName,
} from "./emit/templates/utils.js";

export const DEFAULT_RELEASE_NAME = "nextjs";
export const LEGACY_IMAGE_REPOSITORY_PREFIX = "nextjs-app";
export const LEGACY_ROUTING_SERVICE_REPOSITORY = "routing-service";

export interface ImageRepositoriesMetadata {
  /** Base / shared-image repository (without registry or tag). */
  shared: string;
  /** Per-pool repository names (equals `shared` under `shared-image`). */
  pools: Record<string, string>;
  /** Routing-service (ext_proc) repository name (without registry or tag). */
  routingService: string;
}

/**
 * Enforce that every image repository that shares the same `:<buildId>` tag in one build is
 * disjoint: if `routingService` collides with `shared` or any pool repository (or two pools
 * collide under `traced-assets`), the later push overwrites the earlier workload's image and
 * digest resolution pins both workloads to the wrong artifact.
 */
export function assertDisjointImageRepositories(
  repos: ImageRepositoriesMetadata,
  opts: {
    containerStrategy: "traced-assets" | "shared-image";
    pools: readonly string[];
    includeRoutingService?: boolean;
  },
): void {
  const checkRouting = opts.includeRoutingService !== false;
  if (opts.containerStrategy === "shared-image") {
    if (checkRouting && repos.routingService === repos.shared) {
      throw new Error(
        `Image repository collision: routingServiceRepository ` +
          `${JSON.stringify(repos.routingService)} equals the shared app repository ` +
          `${JSON.stringify(repos.shared)}. Both push tag ":<buildId>" — choose a distinct ` +
          `image.routingServiceRepository.`,
      );
    }
    return;
  }

  const seenPoolRepos = new Map<string, string>();
  for (const poolName of opts.pools) {
    const repo = repos.pools[poolName];
    if (repo === undefined) {
      throw new Error(
        `Missing image repository for pool "${poolName}" in imageRepositories.pools.`,
      );
    }
    if (checkRouting && repo === repos.routingService) {
      throw new Error(
        `Image repository collision: routingServiceRepository ` +
          `${JSON.stringify(repos.routingService)} collides with pool "${poolName}" repository ` +
          `${JSON.stringify(repo)}. Both push tag ":<buildId>" — choose a distinct ` +
          `image.routingServiceRepository.`,
      );
    }
    const existingPool = seenPoolRepos.get(repo);
    if (existingPool !== undefined) {
      throw new Error(
        `Image repository collision: pools "${existingPool}" and "${poolName}" both resolve to ` +
          `repository ${JSON.stringify(repo)} under traced-assets.`,
      );
    }
    seenPoolRepos.set(repo, poolName);
  }
}

export function deriveImageRepositories(opts: {
  releaseName?: string | undefined;
  pools: readonly string[];
  containerStrategy: "traced-assets" | "shared-image";
  repositoryPrefix?: string | undefined;
  routingServiceRepository?: string | undefined;
}): ImageRepositoriesMetadata {
  const releaseName = opts.releaseName ?? DEFAULT_RELEASE_NAME;
  assertSafeReleaseName(releaseName);

  const prefix = opts.repositoryPrefix ?? releaseName;
  assertSafeImageRepository(prefix, "image.repositoryPrefix", 200);

  const pools: Record<string, string> = {};
  for (const poolName of opts.pools) {
    assertSafePoolName(poolName);
    const repo = opts.containerStrategy === "shared-image" ? prefix : `${prefix}-${poolName}`;
    assertSafeImageRepository(repo, `pool "${poolName}" image repository`);
    pools[poolName] = repo;
  }

  const routingService = opts.routingServiceRepository ?? `${prefix}-routing-service`;
  assertSafeImageRepository(routingService, "image.routingServiceRepository");

  const result: ImageRepositoriesMetadata = {
    shared: prefix,
    pools,
    routingService,
  };
  assertDisjointImageRepositories(result, {
    containerStrategy: opts.containerStrategy,
    pools: opts.pools,
    includeRoutingService: true,
  });
  return result;
}

/**
 * Resolve image repository names from `build-metadata.json` (validating every string and
 * checking for repository collisions at the point of consumption).
 *
 * When `build-metadata.json` predates `imageRepositories` (pre-upgrade build artifact),
 * resolve to the legacy `nextjs-app[-<pool>]` and `routing-service` names so `--skip-build`
 * agrees with the pre-upgrade staged chart on disk instead of pushing or looking up digests
 * under `<release>-<pool>`.
 */
export function resolveImageRepositoriesFromMetadata(opts: {
  metadata: Record<string, unknown>;
  releaseName: string;
  pools: readonly string[];
  containerStrategy: "traced-assets" | "shared-image";
}): ImageRepositoriesMetadata {
  const { metadata, releaseName, pools, containerStrategy } = opts;
  const raw = metadata.imageRepositories;
  if (raw === undefined) {
    return deriveImageRepositories({
      releaseName,
      pools,
      containerStrategy,
      repositoryPrefix: LEGACY_IMAGE_REPOSITORY_PREFIX,
      routingServiceRepository: LEGACY_ROUTING_SERVICE_REPOSITORY,
    });
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      `Invalid imageRepositories in build-metadata.json: expected an object with shared, pools, and routingService.`,
    );
  }
  const obj = raw as Record<string, unknown>;
  assertSafeImageRepository(obj.shared, "build-metadata.json imageRepositories.shared");
  assertSafeImageRepository(
    obj.routingService,
    "build-metadata.json imageRepositories.routingService",
  );
  if (!obj.pools || typeof obj.pools !== "object" || Array.isArray(obj.pools)) {
    throw new Error(
      `Invalid imageRepositories.pools in build-metadata.json: expected a pool-to-repository map.`,
    );
  }
  const rawPools = obj.pools as Record<string, unknown>;
  const resolvedPools: Record<string, string> = {};
  for (const poolName of pools) {
    assertSafePoolName(poolName);
    const repo = rawPools[poolName];
    assertSafeImageRepository(repo, `build-metadata.json imageRepositories.pools.${poolName}`);
    resolvedPools[poolName] = repo;
  }
  const result: ImageRepositoriesMetadata = {
    shared: obj.shared,
    pools: resolvedPools,
    routingService: obj.routingService,
  };
  assertDisjointImageRepositories(result, {
    containerStrategy,
    pools,
    includeRoutingService: true,
  });
  return result;
}
