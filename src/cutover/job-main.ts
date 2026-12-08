// src/cutover/job-main.ts
//
// GitOps PR2: the in-cluster cutover Job's entrypoint, bundled to dist/cutover-job.cjs
// and baked into ghcr.io/next-community/adapter-k8s-cutover (same repo, same release
// train). One implementation, two entrypoints (design principle 2): this main wires the
// SAME runCutover the CLI's runDeploy calls — the Job path and the CLI path cannot
// drift — with the three Job-specific differences:
//
//   1. inputs come from the mounted emit-metadata ConfigMap + the state CM + the live
//      cluster (from-cluster.ts), never a local checkout;
//   2. state runs cluster-CM-only (state.ts `clusterOnly` — no persistent
//      `.k8s-adapter/`, inverted recovery semantics);
//   3. a gate failure exits NONZERO after the edge restore (the same restore code —
//      createEdgeRecovery wired straight at revertRoutingServiceToBuild), which the
//      reconciler surfaces as a failed Job; and the failed build id is recorded in the
//      state CM (the poison pill, design §8 risk 4) so a reconciler's retry loop cannot
//      flap the HPA warm-up against a build that will never pass.
//
// PLAIN Job semantics (real-cluster gap #4): nothing here depends on Argo hook ordering.
// The Job races the sync that applied it, and the FIRST gate (D1 exact-version rollout wait,
// 600s) is exactly the wait a PostSync hook would have provided. A2: the routing gate that
// follows it derives its own, larger budget from the routing tier's live replica count; both
// budgets are decided inside runCutover, so the Job and the CLI cannot diverge on them.
import { edgeFailurePolicy } from "./edge-policy.js";
import { runCutover, runRevert } from "./run.js";
import { createEdgeRecovery, revertRoutingServiceToBuild } from "./edge.js";
import type { ScalingBehaviorConfig } from "../types.js";
import {
  CutoverExitError,
  CutoverStateCommitError,
  type PoolDeploy,
  type PoolScalingSpec,
} from "./inputs.js";
import { EXEC_TIMEOUTS, execCapture } from "../cli/exec.js";
import { sanitizeForTerminal } from "../cli/terminal.js";
import {
  assertSafeHpaBehavior,
  assertSafeTargetMemory,
  poolResourceNames,
  sanitizeK8sName,
} from "../emit/templates/utils.js";
import { CUTOVER_ANNOTATION_KEY } from "../emit/templates/service.js";
import { DEFAULT_POOL_SCALING } from "../emit/templates/values-yaml.js";
import { readState, writeState, type AdapterState } from "../cli/state.js";
import { discoverBuildPools, recordedBuildPools } from "../cli/pool-topology.js";
import {
  buildCutoverInputsFromCluster,
  describeSelectorMismatch,
  isAlreadyPromoted,
  liveSelectorsMatchBuild,
  readJobEmitMetadata,
  readLiveServiceSelector,
  readPreviousReplicas,
  type JobEmitMetadata,
} from "./from-cluster.js";
import { loadDeployedCompositionPlan } from "../cli/composition-plan.js";

const DEFAULT_METADATA_PATH = "/etc/adapter-k8s/emit-metadata.json";

/**
 * Record a failed promotion in the state CM (poison pill). Only when prior state EXISTS:
 * the record rides the existing state body unchanged (build pointers still name the
 * serving build — a gate failure never moves them), and on a first deploy there is no
 * serving build to truthfully record, so fabricating a CM would record a never-serving
 * build as current (the exact lie E2's ordering exists to prevent). Best-effort: the
 * poison pill is an optimization against warm-up flapping, and a failed WRITE must never
 * mask the gate failure that is the Job's actual verdict.
 */
async function recordFailedPromotion(opts: {
  state: AdapterState | null;
  buildId: string;
  releaseName: string;
  namespace: string;
}): Promise<void> {
  const { state, buildId, releaseName, namespace } = opts;
  if (!state) {
    console.warn(
      `  ! Not recording the failed promotion of "${buildId}": no prior deploy state ` +
        `exists to carry the record (first-deploy failure). Reconciler retries will ` +
        `re-run the gates.`,
    );
    return;
  }
  if (state.failedPromotions?.includes(buildId)) return; // already poisoned
  try {
    const { generation, updatedAt, ...body } = state;
    void updatedAt;
    await writeState(
      "/tmp",
      {
        ...body,
        failedPromotions: [...(state.failedPromotions ?? []), buildId],
        basedOnGeneration: generation ?? null,
      },
      releaseName,
      namespace,
      { clusterOnly: true },
    );
    console.error(
      `  Recorded failed promotion of build "${buildId}" in the state ConfigMap. ` +
        `Re-syncs will refuse to re-promote it; set cutover.forcePromotion: true (or ` +
        `FORCE_PROMOTION=true) after fixing the build to override.`,
    );
  } catch (err) {
    console.warn(
      `  ! Could not record the failed promotion (${err instanceof Error ? err.message : String(err)}). ` +
        `Reconciler retries will re-run the gates.`,
    );
  }
}

/**
 * Best-effort read of the currently-serving build's HPA scaling config per pool so rollback
 * recreates the target build's HPA with matching min/max/CPU bounds (planRollbackCapacity
 * further raises min/max to cover observed live replicas).
 */
async function readCurrentScalingByPool(
  releaseName: string,
  namespace: string,
  currentBuildId: string,
  pools: readonly string[],
): Promise<Map<string, PoolScalingSpec>> {
  const out = new Map<string, PoolScalingSpec>();
  for (const pool of pools) {
    const hpaName = poolResourceNames(releaseName, pool, currentBuildId).hpa;
    const res = await execCapture(
      "kubectl",
      ["get", "hpa", hpaName, "-n", namespace, "--ignore-not-found", "-o", "json"],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (res.exitCode === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as {
          spec?: {
            minReplicas?: number;
            maxReplicas?: number;
            metrics?: Array<{
              type?: string;
              resource?: { name?: string; target?: { averageUtilization?: number } };
            }>;
            behavior?: ScalingBehaviorConfig;
          };
        };
        const min =
          typeof parsed.spec?.minReplicas === "number" && parsed.spec.minReplicas >= 1
            ? parsed.spec.minReplicas
            : DEFAULT_POOL_SCALING.min;
        const max =
          typeof parsed.spec?.maxReplicas === "number" && parsed.spec.maxReplicas >= min
            ? parsed.spec.maxReplicas
            : Math.max(DEFAULT_POOL_SCALING.max, min);
        const cpuMetric = parsed.spec?.metrics?.find(
          (m) => m.type === "Resource" && m.resource?.name === "cpu",
        );
        const targetCPU =
          typeof cpuMetric?.resource?.target?.averageUtilization === "number" &&
          cpuMetric.resource.target.averageUtilization >= 1
            ? cpuMetric.resource.target.averageUtilization
            : DEFAULT_POOL_SCALING.targetCPU;
        const memMetric = parsed.spec?.metrics?.find(
          (m) => m.type === "Resource" && m.resource?.name === "memory",
        );
        let targetMemory: number | undefined;
        const rawMem = memMetric?.resource?.target?.averageUtilization;
        if (typeof rawMem === "number") {
          try {
            assertSafeTargetMemory(rawMem, `pool "${pool}" scaling.targetMemory`);
            targetMemory = rawMem;
          } catch {
            targetMemory = undefined;
          }
        }
        let behavior: ScalingBehaviorConfig | undefined;
        if (parsed.spec?.behavior !== undefined) {
          try {
            assertSafeHpaBehavior(parsed.spec.behavior, `pool "${pool}" scaling.behavior`);
            behavior = parsed.spec.behavior;
          } catch {
            behavior = undefined;
          }
        }
        out.set(pool, {
          min,
          max,
          targetCPU,
          ...(targetMemory !== undefined ? { targetMemory } : {}),
          ...(behavior !== undefined ? { behavior } : {}),
        });
        continue;
      } catch {
        // Fall through to chart defaults.
      }
    }
    out.set(pool, { ...DEFAULT_POOL_SCALING });
  }
  return out;
}

/**
 * Clear `adapter-k8s.io/cutover: pending` on every stable active Service after a durable
 * promotion (forward or rollback). Best-effort — a failure here never fails a committed cutover.
 */
async function clearCutoverPendingAnnotations(opts: {
  releaseName: string;
  namespace: string;
  pools: readonly string[];
  hasPortableOrigin: boolean;
}): Promise<void> {
  const { releaseName, namespace, pools, hasPortableOrigin } = opts;
  const stableServices = [
    ...pools.map((pool) => sanitizeK8sName(`${releaseName}-${pool}`)),
    ...(hasPortableOrigin ? [sanitizeK8sName(`${releaseName}-origin`)] : []),
  ];
  for (const svc of stableServices) {
    const cleared = await execCapture(
      "kubectl",
      ["annotate", "service", svc, "-n", namespace, `${CUTOVER_ANNOTATION_KEY}-`],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (cleared.exitCode !== 0) {
      console.warn(
        `  ! Could not clear the ${CUTOVER_ANNOTATION_KEY}: pending marker on ${svc} ` +
          `(non-fatal): ` +
          `${sanitizeForTerminal(cleared.stderr.trim()) || `exit ${cleared.exitCode}`}`,
      );
    }
  }
}

/**
 * Forward GitOps rollback execution (`emit --rollback-to <buildId>`): verifies LIVE in the
 * cluster that the target build is still the retained rollback target and that every one of
 * its retained Deployments, dispatch Secrets, and (when composed) composition-plan ConfigMap
 * still exist BEFORE mutating any scale, edge, or Service selector, then delegates to the
 * shared `runRevert` orchestrator in `cluster-only` state mode.
 */
async function executeRollbackJob(opts: {
  metadata: JobEmitMetadata;
  state: AdapterState | null;
}): Promise<number> {
  const { metadata, state } = opts;
  const { releaseName, namespace, buildId } = metadata;
  const rollback = metadata.rollback!;

  console.log(
    `adapter-k8s cutover Job (forward rollback #${rollback.sequence}): ` +
      `release ${releaseName}, ${rollback.fromBuildId} → ${buildId}`,
  );

  if (!state) {
    throw new Error(
      `Cannot execute rollback to build "${buildId}": no committed deploy state ConfigMap ` +
        `exists for release "${releaseName}" in namespace "${namespace}". Traffic was NOT switched.`,
    );
  }
  const currentBuildId = state.buildId;
  if (currentBuildId === buildId) {
    throw new Error(
      `Cluster state already records build "${buildId}" as serving, but live Service selectors ` +
        `disagreed. Inspect active Services and ${releaseName}-adapter-state before retrying.`,
    );
  }
  if (currentBuildId !== rollback.fromBuildId) {
    throw new Error(
      `Cannot execute rollback ${rollback.fromBuildId} → ${buildId}: cluster state records ` +
        `currently serving build "${currentBuildId}", not expected source build ` +
        `"${rollback.fromBuildId}". Stale rollback metadata will not revert a different serving ` +
        `build. Traffic stays on "${currentBuildId}".`,
    );
  }
  if (state.previousBuildId !== buildId) {
    throw new Error(
      `Cannot roll back to build "${buildId}": cluster state records currently serving build ` +
        `"${currentBuildId}" with retained previous build ${JSON.stringify(state.previousBuildId ?? null)}. ` +
        `Build "${buildId}" is not the retained rollback target (its resources may already have ` +
        `been deleted by cleanup). Traffic stays on "${currentBuildId}". Re-deploy "${buildId}" ` +
        `as a new forward build instead.`,
    );
  }

  const targetPools = recordedBuildPools(state, buildId) ?? metadata.poolTopology;
  const currentPools =
    recordedBuildPools(state, currentBuildId) ??
    (await discoverBuildPools(releaseName, currentBuildId, namespace));
  const sortedTargetPools = [...targetPools].sort();
  const sortedCurrentPools = [...currentPools].sort();
  if (
    sortedTargetPools.length !== sortedCurrentPools.length ||
    sortedTargetPools.some((pool, i) => pool !== sortedCurrentPools[i])
  ) {
    throw new Error(
      `Cannot execute rollback ${rollback.fromBuildId} → ${buildId}: pool topology changed ` +
        `between serving build "${currentBuildId}" ([${sortedCurrentPools.join(", ")}]) and ` +
        `target build "${buildId}" ([${sortedTargetPools.join(", ")}]). Re-deploy "${buildId}" ` +
        `as a fresh forward build instead so Helm renders the full stable Service set. Traffic ` +
        `stays on "${currentBuildId}".`,
    );
  }

  // Verify every stable Service (pool Services + portable origin when applicable) exists AND
  // currently matches ALL THREE selector labels (`app.kubernetes.io/name`, non-empty
  // `app.kubernetes.io/component`, and `app.kubernetes.io/version`) for the expected outgoing
  // source build BEFORE warming pods or touching HPAs.
  const expectedSourceSelector = sanitizeK8sName(rollback.fromBuildId);
  const expectedOriginComponent = metadata.hasPortableOrigin
    ? (state.defaultPools?.[currentBuildId] ??
      metadata.previousDefaultPool ??
      (targetPools.length === 1 ? targetPools[0] : undefined))
    : undefined;
  if (metadata.hasPortableOrigin && !expectedOriginComponent) {
    throw new Error(
      `Cannot execute rollback ${rollback.fromBuildId} → ${buildId}: unable to determine ` +
        `expected outgoing defaultPool for stable Service "${sanitizeK8sName(`${releaseName}-origin`)}" ` +
        `(neither cluster state nor emit-metadata recorded previousDefaultPool). Traffic was NOT switched.`,
    );
  }
  const requiredServices: Array<{ svcName: string; expectedComponent: string }> = [
    ...targetPools.map((pool) => ({
      svcName: sanitizeK8sName(`${releaseName}-${pool}`),
      expectedComponent: pool,
    })),
    ...(metadata.hasPortableOrigin
      ? [
          {
            svcName: sanitizeK8sName(`${releaseName}-origin`),
            expectedComponent: expectedOriginComponent!,
          },
        ]
      : []),
  ];
  for (const { svcName, expectedComponent } of requiredServices) {
    const svcRead = await readLiveServiceSelector(svcName, namespace);
    if (svcRead.status === "error") {
      throw new Error(
        `Could not verify live stable Service "${svcName}" before rollback ` +
          `(${svcRead.detail}). Traffic stays on "${currentBuildId}".`,
      );
    }
    if (svcRead.status === "missing") {
      throw new Error(
        `Cannot execute rollback ${rollback.fromBuildId} → ${buildId}: required stable Service ` +
          `"${svcName}" is missing in namespace "${namespace}". Traffic stays on ` +
          `"${currentBuildId}". Re-deploy "${buildId}" as a fresh forward build.`,
      );
    }
    const mismatch = describeSelectorMismatch(svcRead.selector, {
      name: releaseName,
      component: expectedComponent,
      version: expectedSourceSelector,
    });
    if (mismatch !== null) {
      throw new Error(
        `Cannot execute rollback ${rollback.fromBuildId} → ${buildId}: live stable Service ` +
          `"${svcName}" selector disagrees with expected outgoing build "${rollback.fromBuildId}" ` +
          `(${mismatch}). Traffic was NOT switched.`,
      );
    }
  }
  const previousDeploys: PoolDeploy[] = targetPools.map((pool) => {
    const names = poolResourceNames(releaseName, pool, buildId);
    return { pool, name: names.deployment, hpa: names.hpa };
  });
  const currentDeploys: PoolDeploy[] = currentPools.map((pool) => {
    const names = poolResourceNames(releaseName, pool, currentBuildId);
    return { pool, name: names.deployment, hpa: names.hpa };
  });

  // Fail closed BEFORE touching scale, HPAs, routing edge, or selectors: every retained
  // Deployment and its referenced dispatch Secret must still exist in the cluster.
  for (const dep of previousDeploys) {
    const read = await execCapture(
      "kubectl",
      ["get", "deployment", dep.name, "-n", namespace, "--ignore-not-found", "-o", "json"],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (read.exitCode !== 0) {
      throw new Error(
        `Could not verify retained Deployment "${dep.name}" for rollback target "${buildId}" ` +
          `(kubectl exit ${read.exitCode}: ${sanitizeForTerminal(read.stderr.trim())}). ` +
          `Traffic stays on "${currentBuildId}".`,
      );
    }
    if (!read.stdout.trim()) {
      throw new Error(
        `Cannot roll back to build "${buildId}": retained Deployment "${dep.name}" no longer ` +
          `exists in namespace "${namespace}" (it was deleted by cleanup or never retained). ` +
          `Traffic stays on "${currentBuildId}". Re-deploy "${buildId}" as a new forward build instead.`,
      );
    }
    let parsedDeploy: {
      spec?: {
        template?: {
          spec?: {
            containers?: Array<{
              name?: string;
              env?: Array<{ name?: string; valueFrom?: { secretKeyRef?: { name?: string } } }>;
            }>;
          };
        };
      };
    };
    try {
      parsedDeploy = JSON.parse(read.stdout) as typeof parsedDeploy;
    } catch (err) {
      throw new Error(
        `Could not parse retained Deployment "${dep.name}" for rollback target "${buildId}": ` +
          `${err instanceof Error ? err.message : String(err)}. Traffic stays on "${currentBuildId}".`,
      );
    }
    const poolContainer = parsedDeploy.spec?.template?.spec?.containers?.find(
      (c) => c.name === "pool-server",
    );
    const dispatchSecret = poolContainer?.env?.find((e) => e.name === "INTERNAL_HEADER_SECRET")
      ?.valueFrom?.secretKeyRef?.name;
    if (dispatchSecret) {
      const secretCheck = await execCapture(
        "kubectl",
        ["get", "secret", dispatchSecret, "-n", namespace, "--ignore-not-found", "-o", "name"],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (secretCheck.exitCode !== 0 || !secretCheck.stdout.trim()) {
        throw new Error(
          `Cannot roll back to build "${buildId}": its retained dispatch Secret ` +
            `"${dispatchSecret}" is missing or unreadable in namespace "${namespace}"` +
            (secretCheck.stderr.trim()
              ? ` (kubectl: ${sanitizeForTerminal(secretCheck.stderr.trim())})`
              : "") +
            `. Traffic stays on "${currentBuildId}".`,
        );
      }
    }
  }

  const targetComposition = metadata.hasPortableOrigin
    ? await loadDeployedCompositionPlan({ releaseName, namespace, buildId })
    : null;
  if (metadata.hasPortableOrigin && !targetComposition) {
    throw new Error(
      `Cannot roll back to build "${buildId}": its retained composition-plan ConfigMap is ` +
        `missing in namespace "${namespace}". Traffic stays on "${currentBuildId}".`,
    );
  }
  const currentFingerprint = state.compositionPlans?.[currentBuildId]?.targetFingerprint;
  if (
    targetComposition &&
    currentFingerprint &&
    targetComposition.plan.target.fingerprint !== currentFingerprint
  ) {
    throw new Error(
      `Cannot roll back to build "${buildId}": its target composition fingerprint ` +
        `(${targetComposition.plan.target.fingerprint}) does not match the currently serving ` +
        `build "${currentBuildId}" (${currentFingerprint}). Traffic stays on "${currentBuildId}".`,
    );
  }

  const scalingByPool = await readCurrentScalingByPool(
    releaseName,
    namespace,
    currentBuildId,
    targetPools,
  );

  try {
    await runRevert({
      projectDir: "/tmp",
      stateStore: "cluster-only",
      releaseName,
      namespace,
      currentBuildId,
      previousBuildId: buildId,
      poolNames: targetPools,
      currentPoolNames: currentPools,
      previousDeploys,
      currentDeploys,
      scalingByPool,
      state,
      targetComposition,
      registry: metadata.registry,
      projectId: metadata.projectId,
      outputDir: "/tmp",
      hasRouteExtJob: metadata.hasRouteExtJob,
      hasEnvoyExtensionPolicy: metadata.hasEnvoyExtensionPolicy,
      cdnEnabled: metadata.cdnEnabled,
    });
  } catch (err) {
    if (!(err instanceof CutoverExitError)) {
      console.error(err instanceof Error ? err.message : String(err));
    }
    return err instanceof CutoverExitError ? err.code : 1;
  }

  await clearCutoverPendingAnnotations({
    releaseName,
    namespace,
    pools: targetPools,
    hasPortableOrigin: metadata.hasPortableOrigin,
  });
  console.log(`\nRollback promotion complete: build "${buildId}" is serving.`);
  return 0;
}

export async function jobMain(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const metadataPath = env.EMIT_METADATA_PATH || DEFAULT_METADATA_PATH;
  const forcePromotion = env.FORCE_PROMOTION === "true" || env.FORCE_PROMOTION === "1";

  const metadata = readJobEmitMetadata(metadataPath);
  // The chart injects RELEASE_NAME/NAMESPACE independently (downward API for the
  // namespace). A mismatch with the mounted metadata means the bundle was applied
  // somewhere it was not emitted for — the cross-wiring class the variant-scoped state
  // file exists to prevent. Refuse before touching anything.
  if (env.RELEASE_NAME && env.RELEASE_NAME !== metadata.releaseName) {
    throw new Error(
      `RELEASE_NAME env ("${env.RELEASE_NAME}") does not match the mounted emit-metadata ` +
        `("${metadata.releaseName}"). Refusing to promote a cross-wired bundle.`,
    );
  }
  if (env.NAMESPACE && env.NAMESPACE !== metadata.namespace) {
    throw new Error(
      `The Job is running in namespace "${env.NAMESPACE}" but the bundle was emitted for ` +
        `"${metadata.namespace}". Refusing to promote a cross-wired bundle.`,
    );
  }
  const { releaseName, namespace, buildId } = metadata;
  console.log(`adapter-k8s cutover Job: release ${releaseName}, build ${buildId}`);

  // ONE cluster-only state read feeds the short-circuit, the poison pill, and the
  // cutover inputs — one read, one consistent view. N20 discipline is inside readState
  // (an unreadable CM throws ClusterStateReadError; only a proven-absent one is null).
  const state = await readState("/tmp", releaseName, { clusterOnly: true, namespace });

  const selectors = {
    releaseName,
    namespace,
    buildId,
    pools: metadata.poolTopology,
    originDefaultPool: metadata.hasPortableOrigin ? metadata.defaultPool : undefined,
  };
  const previousBuildId = state?.buildId && state.buildId !== buildId ? state.buildId : null;
  const alreadyServing = previousBuildId !== null && (await liveSelectorsMatchBuild(selectors));

  // The same restore code as deploy's abort paths, wired DIRECTLY at the module function
  // (the CLI routes it through ./rollback.js only because its orchestration tests mock
  // that boundary). The sync that applied this bundle already overwrote the stable
  // routing-manifest ConfigMap, so the edge MAY be on the new build from the moment this
  // Job starts — arm the recovery immediately (deploy arms it at helm-invocation time;
  // here the reconciler was "helm").
  let failurePolicy = metadata.trafficExtension
    ? { kind: "gke" as const, ...metadata.trafficExtension }
    : edgeFailurePolicy(
        undefined,
        releaseName,
        metadata.projectId,
        metadata.hasRouteExtJob,
        metadata.hasEnvoyExtensionPolicy,
      );
  const edgeRecovery = createEdgeRecovery({
    releaseName,
    namespace,
    buildId,
    previousBuildId: previousBuildId,
    registry: metadata.registry,
    targetImageDigest: previousBuildId ? state?.routingImageDigests?.[previousBuildId] : undefined,
    targetPlatform: previousBuildId ? state?.targetPlatforms?.[previousBuildId] : undefined,
    get failurePolicy() {
      return failurePolicy;
    },
    revertRoutingService: revertRoutingServiceToBuild,
  });
  if (!alreadyServing) edgeRecovery.markHelmMutationAttempted();

  // Cheap-idempotent short-circuit (design §4.3): a re-applied pod for an
  // already-promoted build logs and exits 0 without touching HPAs.
  if (await isAlreadyPromoted({ ...selectors, state })) {
    console.log(
      `Build "${buildId}" is already promoted (state CM and live selectors agree). ` +
        `Nothing to do.`,
    );
    return 0;
  }

  // Forward GitOps rollback bundle (`emit --rollback-to <buildId>`): verify live retained
  // resources and re-promote via `runRevert` instead of running a forward new-build cutover.
  if (metadata.rollback) {
    return executeRollbackJob({ metadata, state });
  }

  // Poison pill (design §8 risk 4): this build already failed its gates on this release.
  // Refuse CHEAPLY — before the replica read, before any HPA warm-up — so a reconciler
  // retry loop costs one short-lived pod per interval instead of a capacity wobble on
  // the serving build. Exit nonzero: the Job must keep reading as failed.
  if (!alreadyServing && !forcePromotion && state?.failedPromotions?.includes(buildId)) {
    await edgeRecovery.restoreEdgeToPreviousBuild();
    console.error(
      `Build "${buildId}" is recorded as a FAILED promotion in the state ConfigMap — a ` +
        `previous cutover Job's gate battery rejected it and restored the edge. Refusing ` +
        `to re-promote it (re-running the HPA warm-up against a build that will not pass ` +
        `is a capacity wobble on the serving build, every sync retry). Fix the build and ` +
        `emit a new one, or override deliberately with cutover.forcePromotion: true ` +
        `(FORCE_PROMOTION=true).`,
    );
    return 3;
  }

  if (state && metadata.previousBuildId && state.buildId !== metadata.previousBuildId) {
    console.warn(
      `  ! emit-metadata says the previous build is "${metadata.previousBuildId}", but the ` +
        `state ConfigMap says "${state.buildId}" is serving. Trusting the cluster (a ` +
        `promotion landed between emit and this sync); gates verify against the live truth.`,
    );
  }

  // Only composed-target bundles render a composition-plan ConfigMap (helm.ts gates it
  // and origin-service.yaml on the same compiledTarget, which is what hasPortableOrigin
  // records). For those, a missing plan is a hard refusal, not a silently skipped gate;
  // provider-ingress bundles have no plan to load and promote on the base battery.
  let inputs: ReturnType<typeof buildCutoverInputsFromCluster>;
  try {
    const compositionSnapshot = metadata.hasPortableOrigin
      ? await loadDeployedCompositionPlan({
          releaseName,
          namespace,
          buildId,
        })
      : null;
    if (metadata.hasPortableOrigin && !compositionSnapshot) {
      throw new Error(
        `Composition plan ConfigMap is missing for build "${buildId}" in namespace ` +
          `"${namespace}". The Job cannot verify HTTPRoute, Certificate, or other ` +
          `target readiness without it; refusing to promote. Rebuild and re-emit so the ` +
          `bundle chart renders the per-build composition-plan ConfigMap.`,
      );
    }

    failurePolicy = edgeFailurePolicy(
      compositionSnapshot?.plan,
      releaseName,
      metadata.projectId,
      metadata.hasRouteExtJob,
      metadata.hasEnvoyExtensionPolicy,
    );
    inputs = buildCutoverInputsFromCluster({
      metadata,
      state,
      previousReplicasByPool:
        state?.buildId && state.buildId !== buildId
          ? await readPreviousReplicas({
              releaseName,
              namespace,
              previousBuildId: state.buildId,
              previousPools: state.poolTopologies?.[state.buildId] ?? [],
            })
          : new Map(),
      compositionSnapshot,
    });
  } catch (error) {
    await edgeRecovery.restoreEdgeToPreviousBuild();
    throw error;
  }

  try {
    await runCutover(inputs, {
      restoreEdgeToPreviousBuild: edgeRecovery.restoreEdgeToPreviousBuild,
      edgeStatusLines: edgeRecovery.edgeStatusLines,
    });
  } catch (err) {
    // Every runCutover abort path has already restored the edge and the warmed HPA
    // bounds (N25/N67 — the same code deploy runs). What remains is the Job's verdict:
    // record the poison pill and exit nonzero so the reconciler reports a failed Job.
    if (!(err instanceof CutoverExitError)) {
      console.error(err instanceof Error ? err.message : String(err));
    }
    if (!(err instanceof CutoverStateCommitError) && !alreadyServing) {
      await edgeRecovery.restoreEdgeToPreviousBuild();
      await recordFailedPromotion({ state, buildId, releaseName, namespace });
    }
    return err instanceof CutoverExitError ? err.code : 1;
  }

  // The bundle stamps every stable active Service `adapter-k8s.io/cutover: pending`
  // ("this selector awaits the Job's promotion"). The promotion is now durable (E2
  // committed), so CLEAR the marker — a live object must not read as pending forever,
  // which is indistinguishable from a Job that never ran. The NEXT bundle's sync
  // re-stamps pending, which is again true for that bundle's build.
  //
  // Clearing — not setting "complete" — is forced by server-side apply, measured live
  // in both wrong designs: SSA ownership identity is (manager, OPERATION), so any
  // annotate/patch is an Update-owner that can never impersonate helm's Apply-owner —
  // kubectl's default manager conflicted, and --field-manager=helm STILL conflicted
  // ("helm"+Update ≠ "helm"+Apply) — and each left the next sync's re-stamp to pending
  // failing with a field conflict, i.e. a reconciler reports the release broken after
  // every promotion. (The E1 selector patches never hit this because emit pins the next
  // bundle's selector to the SAME value the promotion set; equal values don't
  // conflict.) A REMOVAL is the design that cannot conflict: updates ignore ownership,
  // deletion drops the field's managedFields entry, and the next apply finds no live
  // value and no foreign owner. Absent = promoted; the state ConfigMap stays the
  // authority. Best-effort: a failure here never fails a committed promotion.
  await clearCutoverPendingAnnotations({
    releaseName,
    namespace,
    pools: metadata.poolTopology,
    hasPortableOrigin: metadata.hasPortableOrigin,
  });

  console.log(`\nPromotion complete: build "${buildId}" is serving.`);
  return 0;
}

// Bundled entrypoint (dist/cutover-job.cjs). Guarded like cli/index.ts so tests can
// import jobMain without triggering a real run.
if (!process.env.VITEST) {
  jobMain().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`\nCutover Job failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
