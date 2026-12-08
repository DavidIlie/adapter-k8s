// src/cutover/from-cluster.ts
//
// GitOps PR2: the CutoverInputs FROM-CLUSTER implementation — everything the Phase D gate
// battery and Phase E promotion need, assembled from the three sources the in-cluster
// cutover Job actually has (design §4.2 "The cutover Job"):
//
//   1. the emit-metadata ConfigMap the chart mounts into the Job pod (the per-build facts
//      emit recorded: topology, digests, cdnTag, platforms, the three template-existence
//      booleans that replace deploy's chart-directory probes);
//   2. the state ConfigMap `<release>-adapter-state` (cluster-CM-only mode, state.ts) for
//      the previous build's facts — topology (N70), digests, platforms, the generation
//      the E2 commit is based on (N69), and the poison-pill record;
//   3. the live cluster for the two facts Git cannot know: the outgoing build's live
//      replica count (D6/N64) and what the edge/selectors are actually serving.
//
// No filesystem beyond the mounted metadata file, no TTY, no process.exit — the Job's
// main (job-main.ts) maps thrown errors to exit codes.
import { readFileSync } from "node:fs";
import { EXEC_TIMEOUTS, execCapture } from "../cli/exec.js";
import { sanitizeForTerminal } from "../cli/terminal.js";
import { type AdapterState } from "../cli/state.js";
import {
  assertSafeBuildId,
  assertSafeImageRegistry,
  assertSafeNamespace,
  assertSafePoolName,
  assertSafeProjectId,
  assertSafeGcpResourceName,
  assertSafeReleaseName,
  sanitizeK8sName,
} from "../emit/templates/utils.js";
import { DIGEST_RE } from "../pipeline/digests.js";
import { parseTargetPlatform, type TargetPlatform } from "../target-platform.js";
import type { EmitMetadata } from "../cli/emit.js";
import type { CutoverInputs } from "./inputs.js";
import type { LoadedCompositionPlan } from "../cli/composition-plan.js";

export const MAX_SUPPORTED_JOB_EMIT_VERSION = 2;
export const MAX_SUPPORTED_CUTOVER_CONTRACT_VERSION = 2;

export interface JobEmitRollback {
  fromBuildId: string;
  toBuildId: string;
  sequence: number;
}

/** The subset of EmitMetadata the Job consumes, after validation. */
export interface JobEmitMetadata {
  buildId: string;
  previousBuildId: string | null;
  previousDefaultPool?: string;
  /** Outgoing pool topology recorded in the emitted bundle (matches the Job Role's extra Service names). */
  previousPoolTopology?: string[];
  releaseName: string;
  namespace: string;
  registry: string;
  digests: Record<string, string>;
  poolTopology: string[];
  defaultPool: string;
  builtTargetPlatform: TargetPlatform;
  hasRouteExtJob: boolean;
  hasEnvoyExtensionPolicy: boolean;
  trafficExtension?: { projectId: string; extensionName: string };
  cdnEnabled: boolean;
  hasPortableOrigin: boolean;
  hasRoutingTier: boolean;
  hasHealthCheckPolicy: boolean;
  hasExternalSecrets: boolean;
  projectId: string | undefined;
  /** Present when this bundle was emitted by `adapter-k8s emit --rollback-to <buildId>`. */
  rollback?: JobEmitRollback;
}

/**
 * Read and validate the mounted emit-metadata.json. Fail-closed like every other
 * metadata read in this repo: a missing, unparseable, or wrong-shaped file throws with
 * the field named — the Job must never promote on guessed facts. Every value that later
 * lands in a kubectl argv or label selector passes the assertSafe* battery here, at the
 * point of consumption (AGENTS.md), even though emit validated it at write time — the
 * ConfigMap is operator-mutable.
 */
export function readJobEmitMetadata(metadataPath: string): JobEmitMetadata {
  let raw: string;
  try {
    raw = readFileSync(metadataPath, "utf-8");
  } catch (err) {
    throw new Error(
      `Could not read the mounted emit-metadata at ${metadataPath}: ` +
        `${err instanceof Error ? err.message : String(err)}. The chart renders it under ` +
        `cutover.mode: job — is the Job running from an adapter-k8s bundle?`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `The mounted emit-metadata at ${metadataPath} is not valid JSON: ` +
        `${err instanceof Error ? err.message : String(err)}.`,
    );
  }
  const meta = parsed as Partial<EmitMetadata>;
  if (
    typeof meta.emitVersion !== "number" ||
    !Number.isInteger(meta.emitVersion) ||
    meta.emitVersion < 1 ||
    meta.emitVersion > MAX_SUPPORTED_JOB_EMIT_VERSION
  ) {
    throw new Error(
      `emit-metadata.json records unsupported emitVersion ${JSON.stringify(meta.emitVersion)} ` +
        `(supported: 1..${MAX_SUPPORTED_JOB_EMIT_VERSION}) — upgrade the cutover Job image before promoting.`,
    );
  }
  if (meta.cutoverContractVersion !== undefined) {
    if (
      typeof meta.cutoverContractVersion !== "number" ||
      !Number.isInteger(meta.cutoverContractVersion) ||
      meta.cutoverContractVersion < 1 ||
      meta.cutoverContractVersion > MAX_SUPPORTED_CUTOVER_CONTRACT_VERSION
    ) {
      throw new Error(
        `emit-metadata.json records unsupported cutoverContractVersion ` +
          `${JSON.stringify(meta.cutoverContractVersion)} ` +
          `(supported: 1..${MAX_SUPPORTED_CUTOVER_CONTRACT_VERSION}) — upgrade the cutover Job image.`,
      );
    }
  }
  if (typeof meta.buildId !== "string" || !meta.buildId) {
    throw new Error(`emit-metadata.json has no buildId — refusing to promote.`);
  }
  assertSafeBuildId(meta.buildId);
  if (meta.previousBuildId != null) assertSafeBuildId(meta.previousBuildId);
  const previousDefaultPool =
    typeof meta.previousDefaultPool === "string" && meta.previousDefaultPool.length > 0
      ? meta.previousDefaultPool
      : undefined;
  if (previousDefaultPool !== undefined) assertSafePoolName(previousDefaultPool);
  if (typeof meta.releaseName !== "string" || !meta.releaseName) {
    throw new Error(`emit-metadata.json has no releaseName — refusing to promote.`);
  }
  assertSafeReleaseName(meta.releaseName);
  assertSafeNamespace(meta.namespace);
  if (typeof meta.registry !== "string" || !meta.registry) {
    throw new Error(`emit-metadata.json has no registry — the edge revert could not run.`);
  }
  // Validate operator-mutable ConfigMap metadata at consumption, even though emit
  // validated it at write time. Recovery authorizes executable images separately
  // against workload history; a syntactically valid registry is not that authority.
  assertSafeImageRegistry(meta.registry);
  const digests = meta.digests ?? {};
  for (const [key, digest] of Object.entries(digests)) {
    if (typeof digest !== "string" || !DIGEST_RE.test(digest)) {
      throw new Error(
        `emit-metadata.json digest for "${key}" is not sha256:<64 hex> — refusing to ` +
          `promote on an image reference emit did not produce.`,
      );
    }
  }
  if (!Array.isArray(meta.poolTopology) || meta.poolTopology.length === 0) {
    throw new Error(`emit-metadata.json has no poolTopology — refusing to promote.`);
  }
  for (const pool of meta.poolTopology) assertSafePoolName(pool);
  if (typeof meta.defaultPool !== "string" || !meta.defaultPool) {
    throw new Error(`emit-metadata.json has no defaultPool — refusing to promote.`);
  }
  assertSafePoolName(meta.defaultPool);
  if (!meta.poolTopology.includes(meta.defaultPool)) {
    throw new Error(
      `emit-metadata.json defaultPool must name one of its poolTopology entries; got ` +
        `${JSON.stringify(meta.defaultPool)} — refusing to promote.`,
    );
  }
  if (meta.projectId != null) assertSafeProjectId(meta.projectId);
  const platformRaw = meta.targetPlatforms?.[meta.buildId];
  if (typeof platformRaw !== "string") {
    throw new Error(
      `emit-metadata.json records no target platform for build "${meta.buildId}" — ` +
        `a failed rollout could not restore the edge's architecture selector.`,
    );
  }
  if (typeof meta.hasRoutingTier !== "boolean") {
    throw new Error(
      `emit-metadata.json has no explicit hasRoutingTier declaration. The cutover Job cannot ` +
        `distinguish an intentional pool-local target from a missing ext_proc Deployment.`,
    );
  }
  if (typeof meta.hasHealthCheckPolicy !== "boolean") {
    throw new Error(
      `emit-metadata.json has no explicit hasHealthCheckPolicy declaration. The cutover Job ` +
        `cannot choose its namespaced cleanup permissions from a cluster-wide CRD probe.`,
    );
  }
  if (meta.trafficExtension !== undefined) {
    assertSafeProjectId(meta.trafficExtension?.projectId);
    assertSafeGcpResourceName(meta.trafficExtension?.extensionName, "traffic extension name");
  }
  let rollback: JobEmitRollback | undefined;
  if (meta.rollback !== undefined) {
    if (!meta.rollback || typeof meta.rollback !== "object" || Array.isArray(meta.rollback)) {
      throw new Error(`emit-metadata.json has invalid rollback block — refusing to promote.`);
    }
    const rb = meta.rollback as Partial<JobEmitRollback>;
    if (typeof rb.fromBuildId !== "string" || !rb.fromBuildId) {
      throw new Error(`emit-metadata.json rollback.fromBuildId is missing — refusing to promote.`);
    }
    if (typeof rb.toBuildId !== "string" || !rb.toBuildId) {
      throw new Error(`emit-metadata.json rollback.toBuildId is missing — refusing to promote.`);
    }
    assertSafeBuildId(rb.fromBuildId);
    assertSafeBuildId(rb.toBuildId);
    if (!Number.isInteger(rb.sequence) || (rb.sequence as number) < 1) {
      throw new Error(
        `emit-metadata.json rollback.sequence must be a positive integer — refusing to promote.`,
      );
    }
    if (meta.cutoverContractVersion === undefined || meta.cutoverContractVersion < 2) {
      throw new Error(
        `emit-metadata.json carries a rollback block without cutoverContractVersion >= 2 — ` +
          `refusing to promote untrusted or unversioned rollback metadata.`,
      );
    }
    if (rb.toBuildId !== meta.buildId) {
      throw new Error(
        `emit-metadata.json rollback.toBuildId (${JSON.stringify(rb.toBuildId)}) does not match ` +
          `buildId (${JSON.stringify(meta.buildId)}) — refusing to promote.`,
      );
    }
    if (rb.fromBuildId !== meta.previousBuildId) {
      throw new Error(
        `emit-metadata.json rollback.fromBuildId (${JSON.stringify(rb.fromBuildId)}) does not match ` +
          `previousBuildId (${JSON.stringify(meta.previousBuildId ?? null)}) — refusing to promote.`,
      );
    }
    if (rb.fromBuildId === meta.buildId) {
      throw new Error(
        `emit-metadata.json rollback.fromBuildId and toBuildId both name ` +
          `${JSON.stringify(meta.buildId)} — refusing to promote.`,
      );
    }
    rollback = {
      fromBuildId: rb.fromBuildId,
      toBuildId: rb.toBuildId,
      sequence: rb.sequence as number,
    };
  }
  let previousPoolTopology: string[] | undefined;
  if (meta.previousPoolTopology !== undefined) {
    if (
      !Array.isArray(meta.previousPoolTopology) ||
      meta.previousPoolTopology.some((p) => typeof p !== "string")
    ) {
      throw new Error(`emit-metadata.json has invalid previousPoolTopology — refusing to promote.`);
    }
    for (const p of meta.previousPoolTopology) assertSafePoolName(p);
    previousPoolTopology = [...meta.previousPoolTopology];
  }
  return {
    ...(meta.trafficExtension
      ? {
          trafficExtension: {
            projectId: meta.trafficExtension.projectId,
            extensionName: meta.trafficExtension.extensionName,
          },
        }
      : {}),
    buildId: meta.buildId,
    previousBuildId: meta.previousBuildId ?? null,
    ...(previousDefaultPool !== undefined ? { previousDefaultPool } : {}),
    ...(previousPoolTopology !== undefined ? { previousPoolTopology } : {}),
    releaseName: meta.releaseName,
    namespace: meta.namespace,
    registry: meta.registry,
    digests,
    poolTopology: meta.poolTopology,
    defaultPool: meta.defaultPool,
    builtTargetPlatform: parseTargetPlatform(platformRaw, "emit-metadata targetPlatforms"),
    hasRouteExtJob: meta.hasRouteExtJob === true,
    hasEnvoyExtensionPolicy: meta.hasEnvoyExtensionPolicy === true,
    cdnEnabled: meta.cdnEnabled === true,
    hasPortableOrigin: meta.hasPortableOrigin === true,
    hasRoutingTier: meta.hasRoutingTier,
    hasHealthCheckPolicy: meta.hasHealthCheckPolicy,
    hasExternalSecrets: meta.secretsMode === "external",
    projectId: typeof meta.projectId === "string" && meta.projectId ? meta.projectId : undefined,
    ...(rollback ? { rollback } : {}),
  };
}

export type LiveServiceSelectorResult =
  | { status: "ok"; selector: Record<string, string> }
  | { status: "missing" }
  | { status: "error"; detail: string };

/**
 * Read a live Service's full `.spec.selector` map via `kubectl get service ... -o json`.
 * Using `-o json` guarantees standard JSON across every kubectl version and exposes all
 * three required selector labels (`app.kubernetes.io/name`, `app.kubernetes.io/component`,
 * `app.kubernetes.io/version`) in one read.
 */
export async function readLiveServiceSelector(
  svcName: string,
  namespace: string,
): Promise<LiveServiceSelectorResult> {
  const read = await execCapture(
    "kubectl",
    ["get", "service", svcName, "-n", namespace, "--ignore-not-found", "-o", "json"],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (read.exitCode !== 0) {
    return {
      status: "error",
      detail: `kubectl exit ${read.exitCode}: ${sanitizeForTerminal(read.stderr.trim())}`,
    };
  }
  const raw = read.stdout.trim();
  if (!raw) return { status: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "error", detail: "unparseable Service JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "error", detail: "non-object Service response" };
  }
  const rawSelector = (parsed as { spec?: { selector?: unknown } }).spec?.selector;
  if (!rawSelector || typeof rawSelector !== "object" || Array.isArray(rawSelector)) {
    return { status: "ok", selector: {} };
  }
  const selector: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawSelector as Record<string, unknown>)) {
    if (typeof v === "string") selector[k] = v;
  }
  return { status: "ok", selector };
}

/**
 * Verify full selector agreement across all three adapter-owned Service selector labels:
 * `app.kubernetes.io/name`, `app.kubernetes.io/component` (must be non-empty and exact),
 * and `app.kubernetes.io/version`. Returns `null` when all three match, else a mismatch summary.
 */
export function describeSelectorMismatch(
  selector: Record<string, string>,
  expected: { name: string; component: string; version: string },
): string | null {
  const actualName = selector["app.kubernetes.io/name"] ?? "";
  const actualComponent = selector["app.kubernetes.io/component"] ?? "";
  const actualVersion = selector["app.kubernetes.io/version"] ?? "";
  const diffs: string[] = [];
  if (actualName !== expected.name) {
    diffs.push(`name=${JSON.stringify(actualName)} (expected ${JSON.stringify(expected.name)})`);
  }
  if (actualComponent !== expected.component) {
    diffs.push(
      `component=${JSON.stringify(actualComponent)} (expected ${JSON.stringify(expected.component)})`,
    );
  }
  if (actualVersion !== expected.version) {
    diffs.push(
      `version=${JSON.stringify(actualVersion)} (expected ${JSON.stringify(expected.version)})`,
    );
  }
  return diffs.length > 0 ? diffs.join(", ") : null;
}

/**
 * The cheap-idempotent short-circuit (design §4.3): when the state CM AND the live
 * selectors already agree with this bundle's build, the cutover already happened —
 * a re-applied Job pod (reconciler retry of an unrelated resource, `spec.force`, a
 * hand-run `kubectl create job --from`) must log "already promoted" and exit 0 without
 * touching HPAs or re-running the warm-up (re-running the full gate battery on a Tuesday
 * config tweak is noise; re-running the HPA warm-up is a capacity wobble).
 *
 * BOTH sources must agree: state alone can be stale-ahead (E2 committed, selector patch
 * of a crashed half-run — impossible in program order, but this check is cheap), and
 * selectors alone without the state commit mean the promotion is NOT durable and must
 * re-run. Every stable Service (all pool Services plus `<release>-origin` when applicable)
 * must match on ALL THREE selector labels (`name`, non-empty `component`, and `version`).
 * Selector read failures return false — the gate battery is the authority.
 */
export async function isAlreadyPromoted(opts: {
  releaseName: string;
  namespace: string;
  buildId: string;
  pools: string[];
  state: AdapterState | null;
  originDefaultPool?: string | undefined;
}): Promise<boolean> {
  if (opts.state?.buildId !== opts.buildId) return false;
  return liveSelectorsMatchBuild(opts);
}

/**
 * Whether every stable Service already selects this build: each pool Service its own pool, and
 * `<release>-origin` (when `originDefaultPool` is set) the default pool. All three selector
 * labels must match — `name`, a non-empty exact `component`, and `version` — so a Service left
 * pointing at another release or pool never reads as promoted. A read failure is `false`.
 */
export async function liveSelectorsMatchBuild(opts: {
  releaseName: string;
  namespace: string;
  buildId: string;
  pools: string[];
  originDefaultPool?: string | undefined;
}): Promise<boolean> {
  const { releaseName, namespace, buildId, pools, originDefaultPool } = opts;
  const safeBuildId = sanitizeK8sName(buildId);
  const destinations = [
    ...pools.map((pool) => ({ service: pool, component: pool })),
    ...(originDefaultPool ? [{ service: "origin", component: originDefaultPool }] : []),
  ];
  for (const { service, component } of destinations) {
    const svcName = sanitizeK8sName(`${releaseName}-${service}`);
    const read = await readLiveServiceSelector(svcName, namespace);
    if (read.status !== "ok") return false;
    if (
      describeSelectorMismatch(read.selector, {
        name: releaseName,
        component,
        version: safeBuildId,
      }) !== null
    ) {
      return false;
    }
  }
  return true;
}

/**
 * N64, re-hosted (see CutoverInputs.previousReplicasByPool): the LIVE replica count of
 * the build being replaced, per pool — read from the cluster before the gates run, with
 * deploy's exact fail-closed posture: an unreadable Deployment or a non-positive count
 * REFUSES the promotion (guessing the capacity target hands 100% of traffic to too few
 * pods). A genuinely ABSENT Deployment (`--ignore-not-found` exit 0 + empty stdout) is
 * skipped: keep-at-birth/migrate should have preserved it, but a pool the operator
 * hand-deleted must not brick every future promotion — the S18 one-ready-pod floor
 * covers that pool instead.
 */
export async function readPreviousReplicas(opts: {
  releaseName: string;
  namespace: string;
  previousBuildId: string;
  previousPools: string[];
}): Promise<Map<string, number>> {
  const { releaseName, namespace, previousBuildId, previousPools } = opts;
  const out = new Map<string, number>();
  for (const pool of previousPools) {
    const name = sanitizeK8sName(`${releaseName}-${pool}-${previousBuildId}`);
    const r = await execCapture(
      "kubectl",
      ["get", "deployment", name, "-n", namespace, "--ignore-not-found", "-o", "json"],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (r.exitCode !== 0) {
      throw new Error(
        `Could not read the currently-serving deployment ${name} (kubectl exited ` +
          `${r.exitCode}${r.stderr.trim() ? `: ${r.stderr.trim()}` : ""}). The capacity ` +
          `gate needs its live replica count (N64); refusing to guess. Nothing was cut over.`,
      );
    }
    if (!r.stdout.trim()) continue; // genuinely absent — S18 floor covers this pool
    let live: { spec?: { replicas?: unknown } };
    try {
      live = JSON.parse(r.stdout) as typeof live;
    } catch (err) {
      throw new Error(
        `Could not parse the live deployment ${name}: ` +
          `${err instanceof Error ? err.message : String(err)}. Nothing was cut over.`,
      );
    }
    const n = live.spec?.replicas;
    if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) {
      throw new Error(
        `Could not read the live replica count for ${name} ` +
          `(replicas=${JSON.stringify(n)}). Refusing to guess the capacity target. ` +
          `Nothing was cut over.`,
      );
    }
    out.set(pool, n);
  }
  return out;
}

/**
 * Assemble CutoverInputs from the Job's three sources. `state` is the cluster-CM-only
 * read the caller already performed (job-main reads it once for the short-circuit, the
 * poison pill, and this — one read, one view).
 */
export function buildCutoverInputsFromCluster(opts: {
  metadata: JobEmitMetadata;
  state: AdapterState | null;
  previousReplicasByPool: Map<string, number>;
  compositionSnapshot?: LoadedCompositionPlan | null;
}): CutoverInputs {
  const { metadata, state, previousReplicasByPool, compositionSnapshot = null } = opts;
  // The previous build the gates verify against is what the CLUSTER says is serving
  // (state CM), not what emit assumed when the bundle was cut — the two agree in the
  // normal flow, and when they do not (a promotion landed between emit and this sync)
  // the live truth wins: reverting the edge to a build that is not serving would be the
  // N25 failure re-created. The caller warns on disagreement.
  const previousBuildId = state?.buildId ?? metadata.previousBuildId;
  const previousPools =
    previousBuildId && state?.poolTopologies?.[previousBuildId]
      ? state.poolTopologies[previousBuildId]!
      : [];
  return {
    // No persistent checkout in the pod: state runs cluster-CM-only, and the only
    // filesystem read left (the cdn-invalidation.json sidecar) is a documented no-op
    // against this path (absent file ⇒ invalidation defaults ON).
    projectDir: "/tmp",
    stateStore: "cluster-only",
    releaseName: metadata.releaseName,
    namespace: metadata.namespace,
    buildId: metadata.buildId,
    previousBuildId: previousBuildId === metadata.buildId ? null : previousBuildId,
    pools: metadata.poolTopology,
    previousPools,
    // Council R2: scope E1's removed-pool Service redirects to the bundle's Role-authorized
    // previousPoolTopology so a live promotion between emit and sync (or `--previous-build`
    // without a prior bundle) never triggers a forbidden Service patch that reverts cutover.
    authorizedPreviousPools: metadata.previousPoolTopology ?? [],
    defaultPool: metadata.defaultPool,
    hasPortableOrigin: metadata.hasPortableOrigin,
    hasRoutingTier: metadata.hasRoutingTier,
    hasHealthCheckPolicy: metadata.hasHealthCheckPolicy,
    hasExternalSecrets: metadata.hasExternalSecrets,
    previousReplicasByPool,
    state,
    compositionSnapshot,
    imageDigests: metadata.digests,
    builtTargetPlatform: metadata.builtTargetPlatform,
    unretainedManifestBuild: null,
    projectId: metadata.projectId,
    outputDir: "/tmp",
    hasRouteExtJob: metadata.hasRouteExtJob,
    hasEnvoyExtensionPolicy: metadata.hasEnvoyExtensionPolicy,
    cdnEnabled: metadata.cdnEnabled,
  };
}
