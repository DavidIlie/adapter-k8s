import type { KubernetesJsonValue, KubernetesManifest } from "../composition-plan/types.js";

/** Build-time marker; the rendered HTTPRoute records origin/owning instead. */
export const NATIVE_POOL_ROUTING_ANNOTATION = "adapter-k8s.dev/native-pool-routing";
export const NATIVE_POOL_ROUTING_CANDIDATE = "candidate";

/**
 * Pools whose stable `<release>-<pool>` Services already select ready predecessor pods
 * before this deploy's E1 cutover flips selectors.
 *
 * - First install (`previousBuildId === null`) or rebuilt-cluster deploy recovery with no
 *   surviving predecessor Deployments (`emptyPreviousMeansFirstDeploy: true`): all incoming
 *   pools become active directly, so all incoming pools are established.
 * - Upgrade with a known predecessor topology: only `previousPools` have ready endpoints
 *   before E1; newly added pools must stay out of HTTPRoute rules until cutover.
 * - Upgrade whose predecessor topology is unknown (`previousPools === undefined`, e.g.
 *   offline `emit --previous-build` without a prior bundle): fail safe to `[]` so per-pool
 *   rules are omitted and traffic lands on the established default fallback Service.
 */
export function resolveEstablishedPools(options: {
  previousBuildId: string | null;
  previousPools: readonly string[] | undefined;
  pools: readonly string[];
  emptyPreviousMeansFirstDeploy?: boolean;
}): string[] {
  const { previousBuildId, previousPools, pools, emptyPreviousMeansFirstDeploy = false } = options;
  if (!previousBuildId) return [...pools];
  if (previousPools === undefined) return [];
  if (previousPools.length === 0) return emptyPreviousMeansFirstDeploy ? [...pools] : [];
  return [...previousPools];
}

/** Incoming pools that are not yet backed by ready predecessor endpoints. */
export function findUnestablishedPools(
  pools: readonly string[],
  establishedPools: readonly string[],
): string[] {
  const established = new Set(establishedPools);
  return pools.filter((pool) => !established.has(pool));
}

/** True when two pool lists contain the exact same set of pool names. */
export function hasSamePoolTopology(
  previousPools: readonly string[] | undefined,
  pools: readonly string[],
): boolean {
  if (!previousPools) return false;
  return [...previousPools].sort().join("\n") === [...pools].sort().join("\n");
}

function record(value: KubernetesJsonValue | undefined): Record<string, KubernetesJsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function isNativePoolRoutingRoute(manifest: KubernetesManifest): boolean {
  return (
    manifest.apiVersion === "gateway.networking.k8s.io/v1" &&
    manifest.kind === "HTTPRoute" &&
    manifest.metadata.annotations?.[NATIVE_POOL_ROUTING_ANNOTATION] ===
      NATIVE_POOL_ROUTING_CANDIDATE
  );
}

export function nativePoolRoutingRules(manifest: KubernetesManifest): KubernetesJsonValue[] {
  const rules = record(manifest.body?.spec).rules;
  return Array.isArray(rules) ? rules : [];
}

export function isNativePoolRule(rule: KubernetesJsonValue): boolean {
  const matches = record(rule).matches;
  return (
    Array.isArray(matches) &&
    matches.some((match) => {
      const headers = record(match).headers;
      return (
        Array.isArray(headers) &&
        headers.some((header) => record(header).name === "x-upstream-pool")
      );
    })
  );
}

export function nativePoolRoutingVariant(
  manifest: KubernetesManifest,
  direct: boolean,
): KubernetesManifest {
  const rules = nativePoolRoutingRules(manifest);
  const originRules = rules.filter((rule) => !isNativePoolRule(rule));
  if (originRules.length !== 1) {
    throw new Error(`Native HTTPRoute ${manifest.metadata.name} must have one origin fallback`);
  }
  return {
    ...manifest,
    metadata: {
      ...manifest.metadata,
      annotations: {
        ...manifest.metadata.annotations,
        [NATIVE_POOL_ROUTING_ANNOTATION]: direct ? "owning" : "origin",
      },
    },
    body: {
      ...manifest.body,
      spec: { ...record(manifest.body?.spec), rules: direct ? rules : originRules },
    },
  };
}
