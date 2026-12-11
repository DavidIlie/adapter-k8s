// src/cutover/gates.ts
// GitOps PR2: the Phase D gate battery, moved verbatim from src/cli/deploy.ts step 7
// (7a/7a-bis/route-ext wait/EnvoyExtensionPolicy wait/7a-ter warm-up/7b readiness), plus
// rollback's pre-flip serving gate. Each gate is a named, individually testable function;
// the incident comments travel with the code they were written for (12-char prefix, N64,
// stale-Accepted, N67, S18, N32).
import { execCapture, EXEC_TIMEOUTS } from "../cli/exec.js";
import { sanitizeForTerminal } from "../cli/terminal.js";
import { poolResourceNames } from "../emit/templates/utils.js";
import { routingServiceDeploymentName } from "../emit/templates/routing-manifest-configmap.js";
import {
  MIN_READY_SECONDS,
  POOL_READINESS_PATH,
  POOL_SERVER_CONTAINER_NAME,
  READINESS_PROBE_FAILURE_THRESHOLD,
  READINESS_PROBE_PERIOD_SECONDS,
  STARTUP_PROBE_BUDGET_SECONDS,
  TERMINATION_GRACE_SECONDS,
} from "../emit/templates/deployment.js";
import { MAX_MIN_READY_SECONDS } from "../emit/templates/rollout-profile.js";
import { CutoverExitError, type CutoverDeps } from "./inputs.js";

/**
 * The wait for a Deployment that is being CREATED, not rolled: D1's pool gate.
 *
 * 120s was arithmetically impossible against the chart's parameters and only ever passed by luck
 * — MEASURED on a 3-node arm64 cluster, where the routing tier reliably tripped it while
 * `kubectl rollout status` reported success moments later. 600s replaced it.
 *
 * A2-repair: this is a CONSTANT on purpose, and D1 is the gate it belongs to. A pool Deployment
 * is named `${releaseName}-${poolName}-${buildId}` and `assertBuildIdChangedSinceServing`
 * (src/pipeline/fingerprints.ts) hard-refuses a deploy whose build id equals the serving one, so
 * the objects this gate awaits are always BRAND NEW: the Deployment controller scales their
 * ReplicaSet straight from 0 to desired (allowed total is desired + maxSurge, current is 0), the
 * pods come up in PARALLEL, and no preStop or post-SIGTERM drain is on the critical path. The
 * serial-surge derivation below therefore does NOT describe this gate — the honest budget is
 * one pathological pod boot, and the chart bounds that: `STARTUP_PROBE_BUDGET_SECONDS` (150s,
 * N71) + the readiness window + `minReadySeconds` ≈ 195s. 600s is that with ~3x headroom, which
 * is what the case actually needs: the kubelet serializes image pulls per node by default, so a
 * pool landing many replicas on few nodes staggers its pulls even though the pods start in
 * parallel. Pinned against the per-pod arithmetic by a test, so a chart change that inflates
 * the boot budget past this number fails rather than silently over-running it.
 *
 * It doubles as the FLOOR of the serial derivation below, for the same reason: no rollout can
 * beat one pod boot, whatever its replica count.
 */
export const ROLLOUT_TIMEOUT_FLOOR_SECONDS = 600;

/**
 * A2 ceiling on the serial derivation below. Bounded because a CLI deploy must not hang for an
 * unattended hour, and because past some point "not finished yet" stops being distinguishable
 * from "stalled in a way `kubectl rollout status` will never resolve". 30 minutes covers ~6
 * serial replicas at the per-step cost below; a tier large enough to need more should be looked
 * at by a human rather than waited on by a gate.
 *
 * NOT justified by the HPA warm-up: `runCutover` runs D1 and D2 strictly BEFORE `warmUpHpas`
 * (D6), so no autoscaler bound is lifted while either rollout wait is outstanding. N67's window
 * is bounded by the gates that come after the warm-up, not by this number.
 */
export const ROLLOUT_TIMEOUT_CEILING_SECONDS = 1800;

/**
 * Wall clock ONE surge step of a `maxUnavailable: 0` / `maxSurge: 1` rollout of an EXISTING
 * Deployment costs: the new pod becoming Ready, `minReadySeconds` before it counts as available,
 * then the old pod it replaces vacating its surge slot.
 *
 * The ready term is the readiness probe's own `periodSeconds × failureThreshold` (15s — the
 * window in which the kubelet will notice a pod that needed one retry) plus 30s of
 * scheduling/image-pull slack, i.e. ~3x the ~10s measured on the arm64 cluster. The
 * startupProbe's 150s ceiling (N71) is deliberately NOT budgeted per replica: it bounds a
 * PATHOLOGICAL boot, and multiplying it by the replica count would triple every deploy's wait to
 * cover a case the floor already absorbs and `progressDeadlineSeconds` catches for large tiers.
 *
 * The occupancy term is the pod's `terminationGracePeriodSeconds`, not `preStop` + the server's
 * own drain. Under the GKE profile both tiers set `terminationGracePeriodSeconds: 210` and a
 * `preStop: sleep 120` inside it (N63), and that 210s is the KUBELET-ENFORCED ceiling on the whole termination — after it the
 * pod is SIGKILLed and the slot frees no matter what the process is still doing. Summing the
 * preStop and the pool server's 60s application drain instead gave 180s, which is (a) an
 * under-estimate of the real bound and (b) not even a bound: `ADAPTER_K8S_SHUTDOWN_GRACE_MS` was
 * an operator knob then, so an override to 150s would make each step cost more than the
 * derivation budgeted and abort a progressing rollout — the exact failure this derivation
 * exists to prevent. (The chart sets that variable itself now, from the same profile, and a
 * retained older build may still carry a hand-set one.) The kubelet's number cannot be
 * overridden from the app's env, and it is
 * tier-agnostic: the routing tier (which is the tier that consumes this derivation) has no
 * `ADAPTER_K8S_SHUTDOWN_GRACE_MS` at all.
 *
 * Both chart terms are parameters, not constants: `rollout` in the adapter config (and the
 * target's default profile, see emit/templates/rollout-profile.ts) decides what a chart
 * actually renders, so the gate reads them off the live objects — `waitRoutingRollout`.
 */
export interface RolloutStepTimings {
  /** `.spec.minReadySeconds` of the Deployment being rolled. */
  minReadySeconds: number;
  /** The longest `terminationGracePeriodSeconds` among the pods that have to vacate. */
  terminationGracePeriodSeconds: number;
}

export function rolloutSurgeStepSeconds(timings: RolloutStepTimings): number {
  return (
    READINESS_PROBE_PERIOD_SECONDS * READINESS_PROBE_FAILURE_THRESHOLD +
    30 +
    timings.minReadySeconds +
    timings.terminationGracePeriodSeconds
  );
}

/**
 * The GKE profile's timings: the largest default any chart renders, and therefore what an
 * unreadable live value degrades to. A missing read must never SHORTEN the wait.
 */
export const DEFAULT_ROLLOUT_STEP_TIMINGS: Readonly<RolloutStepTimings> = Object.freeze({
  minReadySeconds: MIN_READY_SECONDS,
  terminationGracePeriodSeconds: TERMINATION_GRACE_SECONDS,
});

/** One surge step at the GKE profile (285s). Kept for the tests that pin the arithmetic. */
export const ROLLOUT_SURGE_STEP_SECONDS = rolloutSurgeStepSeconds(DEFAULT_ROLLOUT_STEP_TIMINGS);

/**
 * What ONE pod of a freshly-created Deployment can cost before it is Available — the arithmetic
 * `ROLLOUT_TIMEOUT_FLOOR_SECONDS` has to stay above (pinned by a test). Exported for that test
 * rather than for a call site: D1 waits the constant, not this.
 */
export const POOL_POD_AVAILABLE_BUDGET_SECONDS =
  STARTUP_PROBE_BUDGET_SECONDS +
  READINESS_PROBE_PERIOD_SECONDS * READINESS_PROBE_FAILURE_THRESHOLD +
  MIN_READY_SECONDS;

/**
 * The same budget at the LARGEST `minReadySeconds` config `rollout` accepts. D1's wait is a
 * constant, so it is the configurable bound — not just the GKE default above — that has to
 * stay under it. Pinned by the same test.
 */
export const POOL_POD_AVAILABLE_BUDGET_CEILING_SECONDS =
  STARTUP_PROBE_BUDGET_SECONDS +
  READINESS_PROBE_PERIOD_SECONDS * READINESS_PROBE_FAILURE_THRESHOLD +
  MAX_MIN_READY_SECONDS;

/** The derived `kubectl rollout status` budget, plus the subprocess ceiling that must outlive it. */
export interface RolloutWaitBudget {
  /** `--timeout=<n>s`, passed to every `kubectl rollout status` in the battery. */
  arg: string;
  /** The same number, for the abort messages (which used to quote a stale "120s"). */
  seconds: number;
  /**
   * execCapture ceiling. exec.ts's `rollout` tier exists to "give the child headroom past the
   * flag so kubectl reports the failure, not us" — a derived budget above that tier would
   * invert it and kill kubectl mid-wait, so carry the headroom with the budget.
   */
  execTimeoutMs: number;
}

/**
 * A2. Derive an IN-PLACE rollout's wait from the replica count the outgoing pods surge out of.
 *
 * Exactly one Deployment in the release rolls in place on every build: the routing tier
 * (`${releaseName}-routing-service`, unversioned, whose image / `NEXT_BUILD_ID` /
 * internal-secret ref helm patches into the live object). It is therefore the only tier that
 * pays the serial `maxUnavailable: 0` + termination cost per replica, and `waitRoutingRollout`
 * is the only caller — `replicas` must be THAT tier's own count (read live from
 * `.spec.replicas`, which its HPA owns: `routingService.scaling`, min 2 / max 10 by default),
 * never a pool's. Pool Deployments are per-build objects this gate battery only ever CREATES;
 * see ROLLOUT_TIMEOUT_FLOOR_SECONDS for why their budget is a constant instead.
 *
 * A garbage or missing live read degrades to the floor rather than to zero: an unreadable
 * replica count must not shorten the wait.
 *
 * `timings` is the per-step cost as rendered on the cluster (see `waitRoutingRollout`). It
 * defaults to the GKE profile, the largest default, so a caller with nothing to read still
 * waits long enough.
 */
export function deriveRolloutWaitBudget(
  replicas: number,
  timings: RolloutStepTimings = DEFAULT_ROLLOUT_STEP_TIMINGS,
): RolloutWaitBudget {
  const safeReplicas = Number.isFinite(replicas) ? Math.max(1, Math.floor(replicas)) : 1;
  return rolloutWaitBudget(
    Math.min(
      ROLLOUT_TIMEOUT_CEILING_SECONDS,
      Math.max(ROLLOUT_TIMEOUT_FLOOR_SECONDS, safeReplicas * rolloutSurgeStepSeconds(timings)),
    ),
  );
}

/**
 * A live non-negative integer field, or undefined when it is absent or garbage. Deliberately
 * NOT capped at what config `rollout` accepts: a hand-edited Deployment with a longer grace
 * really does take that long, and ROLLOUT_TIMEOUT_CEILING_SECONDS bounds the result anyway.
 */
function parseLiveSeconds(field: string | undefined): number | undefined {
  if (field === undefined || !/^[0-9]+$/.test(field.trim())) return undefined;
  const value = Number(field.trim());
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * Per-step timings for an in-place rollout, from what is actually on the cluster.
 *
 * `minReadySeconds` is the rolled Deployment's own (the new render). The occupancy term is
 * about the pods that have to LEAVE, and those were created from the PREVIOUS render: on the
 * deploy that first shortens the profile they still carry the old, longer grace. So take
 * the longest grace across the new template and every live pod of the tier.
 *
 * Every unreadable piece falls back to the GKE default — the conservative direction. A
 * failed pod listing in particular cannot prove that no long-grace pod is still around.
 */
export function resolveRolloutStepTimings(live: {
  minReadySeconds?: string | undefined;
  templateGraceSeconds?: string | undefined;
  /** One `terminationGracePeriodSeconds` per live pod; undefined when the listing failed. */
  podGraceSeconds?: readonly string[] | undefined;
}): RolloutStepTimings {
  const minReadySeconds =
    parseLiveSeconds(live.minReadySeconds) ?? DEFAULT_ROLLOUT_STEP_TIMINGS.minReadySeconds;
  const templateGrace = parseLiveSeconds(live.templateGraceSeconds);
  const podGraces = live.podGraceSeconds?.map((field) => parseLiveSeconds(field));
  const unreadable =
    templateGrace === undefined ||
    podGraces === undefined ||
    podGraces.some((grace) => grace === undefined);
  const terminationGracePeriodSeconds = Math.max(
    templateGrace ?? 0,
    ...(podGraces ?? []).map((grace) => grace ?? 0),
    unreadable ? DEFAULT_ROLLOUT_STEP_TIMINGS.terminationGracePeriodSeconds : 0,
  );
  return { minReadySeconds, terminationGracePeriodSeconds };
}

/**
 * A2-repair. D1's budget: the pool gate awaits Deployments that are being created from nothing,
 * whose pods therefore come up in parallel, so there is no per-replica term to derive — see
 * ROLLOUT_TIMEOUT_FLOOR_SECONDS. A named function rather than an inline constant at the call
 * site so the two gates' budgets stay visibly different things, and so the reason D1 is NOT
 * derived has one place to live.
 */
export function poolRolloutWaitBudget(): RolloutWaitBudget {
  return rolloutWaitBudget(ROLLOUT_TIMEOUT_FLOOR_SECONDS);
}

function rolloutWaitBudget(seconds: number): RolloutWaitBudget {
  return {
    arg: `--timeout=${seconds}s`,
    seconds,
    execTimeoutMs: Math.max(EXEC_TIMEOUTS.rollout, seconds * 1000 + 60_000),
  };
}

/** Shared identifiers every gate needs — one object so the call sites stay short. */
export interface GateContext {
  releaseName: string;
  namespace: string;
  buildId: string;
  /**
   * `sanitizeK8sName(buildId)` — the EXACT version label the cutover patches Services to.
   * Computed once by the orchestrator and reused everywhere (see runCutover).
   */
  safeBuildId: string;
  previousBuildId: string | null;
  /**
   * A2: the POOL rollout wait (D1), computed ONCE by the orchestrator (runCutover) so both
   * entrypoints — CLI and in-cluster Job — wait the same budget.
   *
   * Deliberately NOT named `rolloutWait`: D2's budget is a different number derived from the
   * routing tier's own replica count, and the first version of A2 handed this one to both
   * gates. The routing tier is HPA-scaled independently of the pools, so a pool count says
   * nothing about how long its rollout takes; `waitRoutingRollout` reads its own.
   */
  poolRolloutWait: RolloutWaitBudget;
  deps: CutoverDeps;
  allowExecDiagnostics?: boolean;
}

/**
 * The routing tier's per-step rollout timings, completed with its live pods' grace periods.
 *
 * The outgoing pods predate the current render and may carry a longer grace than the
 * Deployment's template (the deploy that first shortens the profile), hence the pod listing.
 * A failed listing is not fatal: the timings then fall back to the GKE default, which only
 * lengthens the wait. Shared by deploy's D2 gate and the routing revert (edge.ts), so a
 * rollback waits by the same arithmetic as the deploy it is undoing.
 */
export async function readRoutingRolloutStepTimings(
  releaseName: string,
  namespace: string,
  deployment: { minReadySeconds?: string | undefined; templateGraceSeconds?: string | undefined },
): Promise<RolloutStepTimings> {
  const tierPods = await execCapture(
    "kubectl",
    [
      "get",
      "pods",
      "-n",
      namespace,
      "-l",
      `app.kubernetes.io/name=${releaseName},app.kubernetes.io/component=routing-service`,
      "-o",
      'jsonpath={range .items[*]}{.spec.terminationGracePeriodSeconds}{"\\n"}{end}',
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  ).catch(() => null);
  return resolveRolloutStepTimings({
    ...deployment,
    podGraceSeconds:
      tierPods && tierPods.exitCode === 0
        ? tierPods.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
        : undefined,
  });
}

/**
 * The wait for an IN-PLACE roll of the routing Deployment that is not deploy's D2 gate: the
 * revert a rollback or an aborted deploy performs (edge.ts).
 *
 * It was a hardcoded 300s there, unrelated to the tier's replica count or its rendered
 * timings, while D2 budgeted the same rollout at 600s and up. The asymmetry mattered more
 * than the number: when THAT wait expires the revert is undone, putting the edge back on the
 * build the operator was rolling away from. One derivation for both directions.
 *
 * Never throws and never returns less than the floor: every unreadable field degrades to the
 * conservative default.
 */
export async function deriveRoutingRolloutWaitBudget(
  releaseName: string,
  namespace: string,
): Promise<RolloutWaitBudget> {
  const read = await execCapture(
    "kubectl",
    [
      "get",
      "deployment",
      routingServiceDeploymentName(releaseName),
      "-n",
      namespace,
      "--ignore-not-found",
      "-o",
      "jsonpath={.spec.replicas}|{.spec.minReadySeconds}|{.spec.template.spec.terminationGracePeriodSeconds}",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  ).catch(() => null);
  const [replicasField, minReadyField, templateGraceField] =
    read && read.exitCode === 0 ? read.stdout.trim().split("|") : [];
  const timings = await readRoutingRolloutStepTimings(releaseName, namespace, {
    minReadySeconds: minReadyField,
    templateGraceSeconds: templateGraceField,
  });
  return deriveRolloutWaitBudget(parseInt(replicasField ?? "", 10), timings);
}

/**
 * Attempts (at 5s) D7's capacity poll gets before giving up.
 *
 * D7 follows `warmUpHpas`, which scales the new build up to the outgoing build's replica
 * count with NO rollout wait of its own — so the pods D7 is waiting for can be brand new, and
 * one new pod is allowed `STARTUP_PROBE_BUDGET_SECONDS` (150s) plus a readiness window before
 * it is Ready by the chart's own probes. The poll used to stop at 24 attempts (120s), shorter
 * than a single pod's startup budget, so a slow but healthy scale-up (a node scale-up, an
 * image pull on a fresh node) aborted the cutover. The pool rollout floor is the same "one
 * pathological pod boot, with headroom for staggered image pulls" bound D1 already waits, so
 * reuse it. The loop exits as soon as the capacity is there; only the failure path is longer.
 *
 * Rollback's `waitPreviousBuildServing` is deliberately NOT on this budget: it runs after a
 * `kubectl rollout status` on the same Deployments, so its pods are already Available.
 */
export const READY_POLL_INTERVAL_SECONDS = 5;
export const READY_POLL_ATTEMPTS = Math.ceil(
  ROLLOUT_TIMEOUT_FLOOR_SECONDS / READY_POLL_INTERVAL_SECONDS,
);

// 7a (D1). Wait for the new build's pool Deployments to be ready.
// Match the new build's pods/deployments by their EXACT version label — the same value the
// cutover patches Services to (`sanitizeK8sName(buildId)`, which stamps `app.kubernetes.io/
// version` on every pod). The prior match used a 12-char normalized-prefix substring, so an OLD
// build whose id shared that prefix could satisfy this readiness check; the cutover would then
// patch Services to the full new label, match zero pods, drain the NEG, and 503 the origin.
export async function waitPoolRollouts(
  ctx: GateContext,
  pools: string[],
  waitForSync: boolean,
): Promise<void> {
  const { releaseName, namespace, buildId, safeBuildId, poolRolloutWait, deps } = ctx;
  console.log(`\n  → Waiting for new pods to be ready...`);
  const expected = pools.map((pool) => poolResourceNames(releaseName, pool, buildId).deployment);
  const deadline = Date.now() + poolRolloutWait.seconds * 1000;
  const routingDeploy = routingServiceDeploymentName(releaseName);
  let newDeploys: string[];
  for (;;) {
    const result = await execCapture(
      "kubectl",
      [
        "get",
        "deployments",
        "-n",
        namespace,
        "-l",
        `app.kubernetes.io/name=${releaseName},app.kubernetes.io/version=${safeBuildId}`,
        "-o",
        // `{"\\n"}` must reach kubectl as backslash-n: a literal newline byte inside the quoted
        // jsonpath string is "unterminated quoted string" to kubectl, which failed every live
        // deploy in waitForNewPools (caught on k3d; unit tests mock exec and never parse it).
        'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}',
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    newDeploys = (result.stdout?.trim().split("\n") ?? []).filter(
      (name) => name && name !== routingDeploy,
    );
    const missing = expected.filter((name) => !newDeploys.includes(name));
    if (result.exitCode === 0 && (waitForSync ? missing.length === 0 : newDeploys.length > 0))
      break;
    if (!waitForSync || Date.now() >= deadline) {
      const edge = await deps.restoreEdgeToPreviousBuild();
      const reason =
        result.exitCode === 0
          ? `missing ${missing.join(", ")}`
          : sanitizeForTerminal(result.stderr.trim()) || `kubectl exited ${result.exitCode}`;
      throw new Error(
        [
          `Could not discover all pool Deployments for ${buildId}: ${reason}.`,
          ...deps.edgeStatusLines(edge),
        ].join("\n"),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  for (const deployName of waitForSync ? expected : newDeploys) {
    console.log(`    Waiting for ${deployName}...`);
    const rollout = await execCapture(
      "kubectl",
      ["rollout", "status", `deployment/${deployName}`, "-n", namespace, poolRolloutWait.arg],
      { timeoutMs: poolRolloutWait.execTimeoutMs },
    );
    // The pod-health gate below is the real readiness gate, but don't walk into it on
    // an already-failed rollout — the exit code was previously discarded, so a stuck
    // deployment burned the whole 2-minute health budget before failing.
    if (rollout.exitCode !== 0) {
      // N25: the edge already runs the new build (helm overwrote the stable manifest
      // ConfigMap) — put it back before claiming the previous build is still serving.
      const edge = await deps.restoreEdgeToPreviousBuild();
      throw new Error(
        [
          `Deployment ${deployName} did not finish rolling out within ` +
            `${poolRolloutWait.seconds}s. Traffic was NOT switched — the previous build's pools ` +
            `are still serving.`,
          // L14: kubectl rollout output carries controller/admission messages.
          `${sanitizeForTerminal((rollout.stderr || rollout.stdout).trim())}`,
          `Inspect: kubectl logs deployment/${deployName} -n ${namespace} --tail=40`,
          ...deps.edgeStatusLines(edge),
        ].join("\n"),
      );
    }
  }
}

// 7a-bis (D2). The routing service (ext_proc edge) is a stable Deployment updated in place
// per build, and was historically excluded from readiness. That let a broken image
// (e.g. a missing @next/routing) crashloop undetected for months while Kubernetes kept
// the old ReplicaSet serving stale edge code and the deploy reported success. Verify it
// actually rolls out; a stuck rollout is fatal.
export async function waitRoutingRollout(ctx: GateContext): Promise<void> {
  const { releaseName, namespace, deps } = ctx;
  const routingDeploy = routingServiceDeploymentName(releaseName);
  // A2-repair: the existence probe also carries THIS tier's replica count, because this is the
  // gate whose budget depends on it. The routing Deployment is the one object helm patches in
  // place every build, so its rollout is the serial `maxUnavailable: 0` + termination walk
  // deriveRolloutWaitBudget models — but its replica count is its HPA's
  // (`routingService.scaling`, min 2 / max 10 by default, operator-settable), not any pool's.
  // A2 shipped handing this gate a budget derived from `max(previousReplicasByPool)`, which is
  // a number about a different tier: pools at 2 replicas with the routing HPA at 4 under load
  // budgeted 600s against ~1140s of real serial cost, and this gate then aborted a cutover
  // whose rollout was still progressing — the exact failure A2 was written to remove, on the
  // exact tier that had it.
  //
  // Read live rather than from `routingService.scaling.max`: max is knowable without a cluster
  // call but budgets the 1800s ceiling for every default deploy, and the tier is HPA-scaled, so
  // its live count is what the rollout will actually walk. No extra round trip — the gate
  // already had to ask whether the Deployment exists. The template omits `.spec.replicas`
  // (the HPA owns it), so the field reads back as the HPA's current decision.
  const rsExists = await execCapture(
    "kubectl",
    [
      "get",
      "deployment",
      routingDeploy,
      "-n",
      namespace,
      "--ignore-not-found",
      "-o",
      "jsonpath={.metadata.name}|{.spec.replicas}|{.spec.minReadySeconds}|{.spec.template.spec.terminationGracePeriodSeconds}",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  const [foundName, replicasField, minReadyField, templateGraceField] = rsExists.stdout
    .trim()
    .split("|");
  if (rsExists.exitCode !== 0) {
    const edge = await deps.restoreEdgeToPreviousBuild();
    throw new Error(
      [
        `Could not read expected routing service (${routingDeploy}); refusing traffic cutover.`,
        sanitizeForTerminal(rsExists.stderr.trim()) || `kubectl exited ${rsExists.exitCode}`,
        ...deps.edgeStatusLines(edge),
      ].join("\n"),
    );
  }
  if (!foundName) {
    const edge = await deps.restoreEdgeToPreviousBuild();
    throw new Error(
      [
        `The build expected routing service (${routingDeploy}), but its Deployment is absent. ` +
          `Refusing traffic cutover because middleware routing would silently fall back to pools.`,
        ...deps.edgeStatusLines(edge),
      ].join("\n"),
    );
  }
  // The per-step cost is the chart's rollout profile, which config `rollout` and the target
  // decide — so it is read off the live objects rather than restated here.
  const timings = await readRoutingRolloutStepTimings(releaseName, namespace, {
    minReadySeconds: minReadyField,
    templateGraceSeconds: templateGraceField,
  });
  // An unreadable count degrades to the floor (deriveRolloutWaitBudget), never to zero: the
  // rollout still has to be waited on, and a short wait is the dangerous direction.
  const rolloutWait = deriveRolloutWaitBudget(parseInt(replicasField ?? "", 10), timings);
  console.log(`    Waiting for ${routingDeploy}...`);
  const rsRollout = await execCapture(
    "kubectl",
    ["rollout", "status", `deployment/${routingDeploy}`, "-n", namespace, rolloutWait.arg],
    { timeoutMs: rolloutWait.execTimeoutMs },
  );
  if (rsRollout.exitCode !== 0) {
    // The new routing pods can't roll — but the OLD routing pods already picked up the
    // new build's manifest from the (helm-overwritten) stable ConfigMap via kubelet
    // volume sync, so the edge is on the new build regardless. Revert it (N25).
    const edge = await deps.restoreEdgeToPreviousBuild();
    throw new Error(
      [
        `Routing service (${routingDeploy}) did not become healthy within ` +
          `${rolloutWait.seconds}s. Traffic was NOT switched — the previous build's pools ` +
          `are still serving.`,
        `${sanitizeForTerminal((rsRollout.stderr || rsRollout.stdout).trim())}`,
        `Inspect: kubectl logs -l app.kubernetes.io/component=routing-service -n ${namespace} --tail=40`,
        ...deps.edgeStatusLines(edge),
      ].join("\n"),
    );
  }
}

// D3. The traffic extension is part of the middleware security boundary. Reconcile and verify
// it while the active Services still select the previous build; never cut traffic and call
// the deploy successful with a missing/incomplete ext_proc backend.
export async function waitRouteExtJob(ctx: GateContext, currentRouteExtJob: string): Promise<void> {
  const { namespace, deps } = ctx;
  const wait = await execCapture(
    "kubectl",
    [
      "wait",
      "--for=condition=complete",
      `job/${currentRouteExtJob}`,
      "-n",
      namespace,
      "--timeout=600s",
    ],
    { timeoutMs: EXEC_TIMEOUTS.rollout },
  );
  if (wait.exitCode !== 0) {
    const edge = await deps.restoreEdgeToPreviousBuild();
    throw new Error(
      [
        `ext_proc registration job (${currentRouteExtJob}) did not complete; refusing ` +
          `traffic cutover because middleware may not be wired.`,
        // L14: kubectl wait output carries controller/admission messages.
        `${sanitizeForTerminal((wait.stderr || wait.stdout).trim())}`,
        `Inspect: kubectl logs job/${currentRouteExtJob} -n ${namespace}`,
        ...deps.edgeStatusLines(edge),
      ].join("\n"),
    );
  }
  console.log("  → ext_proc traffic extension registration job completed ✓");
}

// D4-D5. The SAME boundary, for providers that register ext_proc in-cluster. There is no Job to
// wait on, so before this the generic path verified NOTHING: an EnvoyExtensionPolicy with
// Accepted=False, a GatewayClass whose controller is not Envoy, or label drift on the proxy
// selector would all leave traffic 500ing (fail-closed) or silently routed without the edge
// tier — while the deploy printed success. Middleware not running is the exact class of
// failure this gate exists for, so it must cover both registration mechanisms.
export async function waitPolicyAccepted(ctx: GateContext): Promise<void> {
  const { releaseName, namespace, deps } = ctx;
  const policyName = `${releaseName}-routing-extproc`;
  // POLL, and require the condition to be CURRENT for the object's generation.
  //
  // A single immediate read was wrong twice over: a freshly reconciled policy may have no
  // status yet (false abort), and an UPDATED policy retains the previous
  // `Accepted=True` until the controller catches up (false pass — the dangerous direction,
  // since it green-lights a cutover whose edge may not be wired). `observedGeneration`
  // vs `metadata.generation` is what distinguishes "accepted" from "accepted, previously".
  //
  // Ancestors are a map-like list, not an ordered one, so `[0]` is not necessarily this
  // release's Gateway/route — select by the Envoy Gateway controller instead.
  let status = "";
  let detail = "";
  for (let attempt = 0; attempt < 30; attempt++) {
    const read = await execCapture(
      "kubectl",
      ["get", "envoyextensionpolicy", policyName, "-n", namespace, "-o", "json"],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    // L14: kubectl stderr can carry controller/admission messages — sanitize at capture.
    detail = sanitizeForTerminal((read.stderr || "").trim());
    if (read.exitCode === 0) {
      try {
        const obj = JSON.parse(read.stdout) as {
          metadata?: { generation?: number };
          status?: {
            ancestors?: Array<{
              controllerName?: string;
              conditions?: Array<{
                type?: string;
                status?: string;
                observedGeneration?: number;
              }>;
            }>;
          };
        };
        const generation = obj.metadata?.generation;
        const ancestors = obj.status?.ancestors ?? [];
        const mine =
          ancestors.find((a) => a.controllerName?.includes("gateway.envoyproxy.io")) ??
          ancestors[0];
        const cond = mine?.conditions?.find((c) => c.type === "Accepted");
        const current =
          cond !== undefined &&
          (generation === undefined ||
            cond.observedGeneration === undefined ||
            cond.observedGeneration >= generation);
        if (cond && current) {
          status = cond.status ?? "";
          if (status === "True") break;
          // A definitive False is final — waiting will not fix a rejected policy.
          if (status === "False") break;
        }
      } catch {
        // Unparseable status: keep polling rather than treating it as a verdict.
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (status !== "True") {
    const edge = await deps.restoreEdgeToPreviousBuild();
    throw new Error(
      [
        `ext_proc EnvoyExtensionPolicy (${policyName}) is not Accepted (status ` +
          `${status || "unknown"}); refusing traffic cutover because middleware would not ` +
          `run at the edge.`,
        sanitizeForTerminal(detail),
        `Inspect: kubectl describe envoyextensionpolicy ${policyName} -n ${namespace}`,
        `Common causes: the GatewayClass controller is not Envoy Gateway (an ` +
          `EnvoyExtensionPolicy only applies to one), or the Gateway it targets does not exist.`,
        ...deps.edgeStatusLines(edge),
      ].join("\n"),
    );
  }
  console.log("  → ext_proc EnvoyExtensionPolicy accepted ✓");
}

/**
 * S18 (D6 seeding), pure: capacity targets seeded from EVERY configured pool at a floor of
 * one, not only from pools with a live predecessor. previousReplicasByPool has no entry for
 * a pool that is new in this build, nor for any pool on a first deploy, so those pools used
 * to contribute no expectation at all: a sibling's ready pods satisfied `checkedCount > 0`,
 * the gate passed, and cutover then patched EVERY active Service to the new build — leaving
 * the new pool's Service with zero endpoints and serving 503s. One ready pod is the weakest
 * claim worth making ("something in this pool is actually serving"), and for pools that DO
 * have a predecessor the real count overwrites it immediately.
 */
export function computeCapacityTargets(
  pools: string[],
  previousReplicasByPool: Map<string, number>,
): Map<string, number> {
  const capacityTargets = new Map<string, number>(pools.map((poolName) => [poolName, 1]));
  for (const [poolName, replicas] of previousReplicasByPool) {
    // A removed/renamed pool has no incoming Deployment to warm. It remains in
    // previousReplicasByPool because deploy must preserve and later park it, but adding it
    // here creates an impossible health target and makes every topology-changing deploy time
    // out before cutover. Only common pools inherit outgoing capacity; newly-added pools keep
    // the one-ready-pod floor above.
    if (capacityTargets.has(poolName)) capacityTargets.set(poolName, replicas);
  }
  return capacityTargets;
}

export interface HpaWarmup {
  capacityTargets: Map<string, number>;
  /**
   * N67: put both temporary warm-up bounds back on EVERY exit path (success AND abort) —
   * the chart's own bounds are the right ones to autoscale under.
   */
  restoreWarmedHpas: () => Promise<void>;
}

// 7a-ter (D6). N64: match the outgoing build's CAPACITY before the readiness gate can pass.
// The chart renders a new build at its HPA floor (`replicas.min`), while the build
// being replaced may be sitting far above that after autoscaling under load. Cutting
// over then hands 100% of traffic to `min` pods with the HPA climbing from behind —
// and the gate cannot simply WAIT for the higher count, because with no traffic yet
// nothing would ever scale the new build up. So ask for the capacity explicitly here;
// the HPA takes over from real load once traffic arrives, and the next helm upgrade
// re-renders the floor.
//
// N67: `helm upgrade` ALSO installed the new build's own HPA
// (`<release>-<pool>-<build>-hpa`) with the chart's `replicas.min`/`replicas.max`. When
// the outgoing build sits ABOVE the new chart's `max` — it autoscaled under load, or a
// rollback widened it (N26), or the operator lowered the ceiling — the autoscaler
// reconciles the manual scale below straight back down within one control loop, and the
// gate at 7b then waits for a count that can NEVER be reached: the deploy burned the
// whole health budget and aborted BEFORE cutover, i.e. the capacity gate blocked every
// such deploy. Raising only maxReplicas is not enough: an idle new build has no load,
// so the HPA's desired count remains its configured minReplicas and it can reconcile a
// manual `kubectl scale` straight back to that floor. Do not assume a scale-down
// stabilization window protects the warm-up — that behavior is configurable and is not
// part of the generated HPA. Temporarily lift BOTH bounds around the capacity gate,
// remember their exact chart-rendered values, and put both back on EVERY exit path
// (success AND abort). After cutover, real load under the chart's own bounds decides the
// count again.
export async function warmUpHpas(
  ctx: GateContext,
  pools: string[],
  previousReplicasByPool: Map<string, number>,
): Promise<HpaWarmup> {
  const { releaseName, namespace, buildId, deps } = ctx;
  const warmedHpas: { name: string; min: number; max: number }[] = [];
  const restoredWarmedHpas = new Set<string>();
  const restoreWarmedHpas = async (): Promise<void> => {
    for (const { name, min, max } of warmedHpas) {
      if (restoredWarmedHpas.has(name)) continue;
      let lastFailure = "";
      for (let attempt = 1; attempt <= 3; attempt++) {
        const restore = await execCapture(
          "kubectl",
          [
            "patch",
            "hpa",
            name,
            "-n",
            namespace,
            "--type=merge",
            // Same field-manager rationale as the Service/Deployment patches: helm owns the
            // chart-rendered HPA, so the next `helm upgrade` must not conflict here.
            "--field-manager=helm",
            "-p",
            JSON.stringify({ spec: { minReplicas: min, maxReplicas: max } }),
          ],
          { timeoutMs: EXEC_TIMEOUTS.kubectl },
        );
        if (restore.exitCode === 0) {
          restoredWarmedHpas.add(name);
          console.log(`  → Restored ${name} to the chart's minReplicas=${min}, maxReplicas=${max}`);
          break;
        }
        lastFailure = sanitizeForTerminal(restore.stderr.trim()) || `exit ${restore.exitCode}`;
      }
      if (!restoredWarmedHpas.has(name)) {
        console.warn(
          `  ! Could not restore ${name} to the chart's minReplicas=${min}, ` +
            `maxReplicas=${max} after 3 attempts (${lastFailure}) — ` +
            `it still has the temporary pre-cutover bounds, so this pool may retain warm-up ` +
            `capacity until the next \`helm upgrade\` re-renders it. Fix it with: kubectl -n ` +
            `${namespace} patch hpa ${name} --type=merge -p ` +
            `'{"spec":{"minReplicas":${min},"maxReplicas":${max}}}'`,
        );
      }
    }
  };

  // A partial warm-up setup cannot safely continue. If the HPA cannot be read, its
  // original bounds cannot be restored; if the temporary patch is rejected, it may
  // immediately lower the idle Deployment again. Restore every pool already prepared and
  // put ext_proc back on the serving build before failing, without waiting out the health
  // budget for a capacity target that is not stable.
  const abortWarmupSetup = async (message: string): Promise<never> => {
    const edge = await deps.restoreEdgeToPreviousBuild();
    await restoreWarmedHpas();
    throw new Error([message, ...deps.edgeStatusLines(edge)].join("\n"));
  };

  const capacityTargets = computeCapacityTargets(pools, previousReplicasByPool);

  const shortfalls: string[] = [];
  for (const poolName of pools) {
    const outgoing = previousReplicasByPool.get(poolName);
    const { hpa: newHpaName } = poolResourceNames(releaseName, poolName, buildId);

    // The chart always renders one HPA per pool. A missing HPA after Helm means the release
    // was only partially applied; accepting it would cut traffic to an unautoscaled pool.
    // Probe every pool, including first-deploy and newly added pools, before scaling any of
    // them. `--ignore-not-found` keeps absence machine-readable without hiding read errors.
    const hpaRead = await execCapture(
      "kubectl",
      [
        "get",
        "hpa",
        newHpaName,
        "-n",
        namespace,
        "--ignore-not-found",
        "-o",
        "jsonpath={.metadata.name}|{.spec.minReplicas}|{.spec.maxReplicas}",
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (hpaRead.exitCode !== 0) {
      await abortWarmupSetup(
        `Could not read the new build's HPA ${newHpaName} (kubectl exited ` +
          `${hpaRead.exitCode}${hpaRead.stderr.trim() ? `: ${sanitizeForTerminal(hpaRead.stderr.trim())}` : ""}). ` +
          `Refusing to warm pool "${poolName}" because its original bounds cannot be ` +
          `preserved or its capacity kept stable. Nothing was cut over.`,
      );
    }

    const [hpaFound, hpaMinField, hpaMaxField] = hpaRead.stdout.trim().split("|");
    if (!hpaFound) {
      await abortWarmupSetup(
        `The new build's expected HPA ${newHpaName} was not found after Helm applied the ` +
          `release. Refusing to cut over pool "${poolName}" to a partially applied build. ` +
          `Nothing was cut over.`,
      );
    }
    const hpaMin = Number(hpaMinField);
    const hpaMax = Number(hpaMaxField);
    if (!Number.isInteger(hpaMin) || hpaMin < 1 || !Number.isInteger(hpaMax) || hpaMax < hpaMin) {
      await abortWarmupSetup(
        `Could not parse the new build's HPA ${newHpaName} bounds ` +
          `(minReplicas=${JSON.stringify(hpaMinField ?? "")}, ` +
          `maxReplicas=${JSON.stringify(hpaMaxField ?? "")}). Refusing to warm pool ` +
          `"${poolName}" because its original bounds cannot be restored safely. ` +
          `Nothing was cut over.`,
      );
    }

    // Never cut over below the new build's own autoscaling floor. The pool Deployment's
    // `replicas` is not always rendered (GitOps bundles omit it so a reconciler cannot fight
    // the HPA), in which case a fresh Deployment starts at the API default of 1 and the HPA
    // lifts it to minReplicas a moment later. D1's rollout wait can return in that gap, and
    // for a first deploy or a new pool the target above is only the one-ready-pod floor —
    // so without this a first GitOps promotion could cut over to a single pod. Waiting for
    // the floor costs nothing when `replicas` was rendered: D1 already waited for it.
    capacityTargets.set(poolName, Math.max(capacityTargets.get(poolName) ?? 1, hpaMin));

    if (outgoing !== undefined && hpaMin < outgoing) {
      const warmMin = outgoing;
      const warmMax = Math.max(hpaMax, warmMin);
      console.log(
        `  → Warming ${newHpaName} at minReplicas=${warmMin}, ` +
          `maxReplicas=${warmMax} so the idle new pool keeps the outgoing build's ` +
          `${outgoing} replicas (restored to minReplicas=${hpaMin}, ` +
          `maxReplicas=${hpaMax} after cutover)`,
      );
      const warm = await execCapture(
        "kubectl",
        [
          "patch",
          "hpa",
          newHpaName,
          "-n",
          namespace,
          "--type=merge",
          "--field-manager=helm",
          "-p",
          JSON.stringify({ spec: { minReplicas: warmMin, maxReplicas: warmMax } }),
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (warm.exitCode !== 0) {
        await abortWarmupSetup(
          `Could not set temporary warm-up bounds on ${newHpaName} ` +
            `(minReplicas=${warmMin}, maxReplicas=${warmMax}; ` +
            `${sanitizeForTerminal(warm.stderr.trim()) || `kubectl exited ${warm.exitCode}`}). Refusing to ` +
            `scale or cut over pool "${poolName}" because its HPA could immediately ` +
            `remove the required capacity. Nothing was cut over.`,
        );
      }
      warmedHpas.push({ name: newHpaName, min: hpaMin, max: hpaMax });
    }
  }

  // Prepare every autoscaler before scaling any Deployment. A read or admission failure
  // on a later pool then restores the earlier HPA patches without leaving part of the new
  // build manually scaled above its chart state.
  for (const [poolName, outgoing] of previousReplicasByPool) {
    const { deployment: newDeployName } = poolResourceNames(releaseName, poolName, buildId);
    const expected = capacityTargets.get(poolName) ?? outgoing;
    const cur = await execCapture(
      "kubectl",
      [
        "get",
        "deployment",
        newDeployName,
        "-n",
        namespace,
        "--ignore-not-found",
        "-o",
        "jsonpath={.metadata.name}|{.spec.replicas}",
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    const [foundName, replicasField] = cur.stdout.trim().split("|");
    const current = parseInt(replicasField ?? "", 10);
    if (cur.exitCode !== 0 || !foundName || !Number.isFinite(current)) {
      // Don't abort here — the readiness gate below is the authority and will fail
      // closed if the capacity never materializes. Say why we could not pre-scale.
      console.warn(
        `  ! Could not read the new build's replica count for ${newDeployName} ` +
          `(kubectl exited ${cur.exitCode}${cur.stderr.trim() ? `: ${sanitizeForTerminal(cur.stderr.trim())}` : ""}) ` +
          `— skipping the pre-cutover scale-up to the outgoing build's ${expected} replicas.`,
      );
      continue;
    }
    if (current >= expected) continue;
    console.log(
      `  → Matching outgoing capacity for pool "${poolName}": scaling ${newDeployName} ` +
        `${current} → ${expected} replicas before cutover`,
    );
    const scaleUp = await execCapture(
      "kubectl",
      ["scale", `deployment/${newDeployName}`, "-n", namespace, `--replicas=${expected}`],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (scaleUp.exitCode !== 0) {
      shortfalls.push(
        `${newDeployName}: could not scale to ${expected} ` +
          `(${sanitizeForTerminal(scaleUp.stderr.trim()) || `exit ${scaleUp.exitCode}`})`,
      );
    }
  }
  if (shortfalls.length > 0) {
    // Not fatal on its own: the gate below requires readyReplicas >= the outgoing count
    // per pool, so an unfulfilled scale-up aborts the cutover there with full context.
    for (const s of shortfalls) console.warn(`  ! ${s}`);
  }

  return { capacityTargets, restoreWarmedHpas };
}

// 7b (D7). Wait for the new build's pods to be READY from inside the cluster.
// This reads each pod's `Ready` condition — which the kubelet drives from the
// readinessProbe, and that probe now targets `/readyz` (N32), a 503-until-serving
// endpoint (instrumentation registered, at least one route module loaded) rather than
// the hardcoded-200 `/healthz` that could not fail. GCP LB backend health is
// deliberately NOT waited on here: backend propagation can take 5+ minutes for a new
// backend, and the NEG health checks gate the endpoints independently after the flip.
//
// N64: readiness of SOME pods is not enough — the gate requires at least as many ready
// pods per pool as the build being replaced is running (previousReplicasByPool). It
// used to pass on `checkedCount > 0`, i.e. ONE ready pod, so a previous build serving 6
// cut over to a single pod.
export async function waitReadyCapacity(
  ctx: GateContext,
  capacityTargets: Map<string, number>,
  restoreWarmedHpas: () => Promise<void>,
): Promise<void> {
  const { releaseName, namespace, safeBuildId, deps } = ctx;
  console.log(`  → Verifying new pods are serving...`);
  let newBuildHealthy = false;
  let lastShortfall = "";
  // Derived, not 24: see READY_POLL_ATTEMPTS. The loop still exits the moment the capacity
  // is there, so a healthy cutover is no slower.
  const maxHealthAttempts = READY_POLL_ATTEMPTS;
  for (let attempt = 0; attempt < maxHealthAttempts; attempt++) {
    let allHealthy = true;
    let checkedCount = 0;
    const readyByPool = new Map<string, number>();
    const podsResult = await execCapture(
      "kubectl",
      [
        "get",
        "pods",
        "-n",
        namespace,
        "-l",
        // The routing service shares the version label; exclude it by its component label
        // (exact — a name substring match would also drop pool pods named similarly).
        `app.kubernetes.io/name=${releaseName},app.kubernetes.io/version=${safeBuildId},app.kubernetes.io/component!=routing-service`,
        "-o",
        // The component label IS the pool name (deployment.ts stamps it), which is what
        // makes the per-pool count below exact without parsing pod names.
        'jsonpath={range .items[*]}{.metadata.name}|{.status.conditions[?(@.type=="Ready")].status}|{.metadata.labels.app\\.kubernetes\\.io/component}{"\\n"}{end}',
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (podsResult.exitCode === 0) {
      for (const line of podsResult.stdout.trim().split("\n")) {
        const [podName, ready, component] = line.split("|");
        if (!podName) continue; // selector already scoped to this build's pool pods
        checkedCount++;
        if (ready !== "True") {
          allHealthy = false;
          continue;
        }
        if (component) readyByPool.set(component, (readyByPool.get(component) ?? 0) + 1);
      }
    }
    // Per-pool capacity check against the build being replaced.
    const missing: string[] = [];
    for (const [poolName, expected] of capacityTargets) {
      const ready = readyByPool.get(poolName) ?? 0;
      if (ready < expected) missing.push(`${poolName}: ${ready}/${expected} ready`);
    }
    lastShortfall = missing.join(", ");
    if (allHealthy && checkedCount > 0 && missing.length === 0) {
      console.log(`    All ${checkedCount} new pods ready and serving`);
      newBuildHealthy = true;
      break;
    }
    if (attempt < maxHealthAttempts - 1) {
      await new Promise((r) => setTimeout(r, READY_POLL_INTERVAL_SECONDS * 1000));
    }
  }

  if (!newBuildHealthy) {
    // N25 before anything else: the ext_proc edge has been on the new build since
    // `helm upgrade` (stable manifest ConfigMap + in-place routing Deployment), so
    // "no cutover performed" was only ever true of the POOLS.
    const edge = await deps.restoreEdgeToPreviousBuild();
    // N67: and both temporary warm-up bounds go back before we leave — this build is
    // being abandoned, so it must not keep the raised replica floor.
    await restoreWarmedHpas();
    console.error(
      `\n  DEPLOY FAILED: New build did not become healthy within ` +
        `${(READY_POLL_ATTEMPTS * READY_POLL_INTERVAL_SECONDS) / 60} minutes.`,
    );
    console.error(
      `  The previous build's pools are still serving traffic. No pool cutover was performed.`,
    );
    for (const line of deps.edgeStatusLines(edge)) console.error(line);
    if (lastShortfall) {
      // N64: distinguish "pods aren't ready" from "not ENOUGH pods are ready" — the
      // latter is a capacity gate, and the numbers say which pool fell short of the
      // outgoing build's live count.
      console.error(
        `  Capacity gate: the new build must match the outgoing build's live replica ` +
          `count per pool before cutover — ${lastShortfall}.`,
      );
    }
    console.error("");

    // Try to get more diagnostic info
    const newPods = await execCapture(
      "kubectl",
      [
        "get",
        "pods",
        "-n",
        namespace,
        "-l",
        `app.kubernetes.io/name=${releaseName},app.kubernetes.io/version=${safeBuildId},app.kubernetes.io/component!=routing-service`,
        "-o",
        'jsonpath={range .items[*]}{.metadata.name}|{.status.phase}|{.metadata.labels.app\\.kubernetes\\.io/runtime}{"\\n"}{end}',
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (newPods.exitCode === 0 && newPods.stdout.trim()) {
      const podLines = newPods.stdout.trim().split("\n");
      for (const line of podLines) {
        const [podName, phase, runtime] = line.split("|");
        if (!podName) continue; // selector already scoped to this build's pool pods
        console.error(`  Pod ${podName}: ${phase}`);
        if (runtime === "go") {
          console.error(
            `  Readiness (${POOL_READINESS_PATH}): skipped for distroless Go-only pod (no node binary); see pod logs below.`,
          );
        } else if (ctx.allowExecDiagnostics !== false) {
          // N32: probe the READINESS endpoint, not `/healthz`. `/healthz` returns a
          // hardcoded 200 before any routing or handler load — it cannot fail, so asking it
          // here told the operator nothing at exactly the moment they need something.
          // `/readyz` 503s until the pod can actually serve and its body carries a `reason`
          // ("instrumentation register() failed", "route module /x failed to load"), which
          // is the answer to "why is this pod not Ready?" — so print the body too.
          const readyzResult = await execCapture(
            "kubectl",
            [
              "exec",
              podName,
              "-n",
              namespace,
              // Explicit: a pool pod also runs the compression proxy and, optionally, the
              // middle cache, neither of which has `node`.
              "-c",
              POOL_SERVER_CONTAINER_NAME,
              "--",
              "node",
              "-e",
              `const http=require("http");http.get("http://localhost:3000${POOL_READINESS_PATH}",r=>{let d="";r.on("data",c=>d+=c);r.on("end",()=>console.log(r.statusCode,d))}).on("error",e=>console.log("ERR",e.message))`,
            ],
            { timeoutMs: EXEC_TIMEOUTS.kubectl },
          );
          if (readyzResult.exitCode === 0 && readyzResult.stdout.trim()) {
            // L14: the body is pod-sourced text — strip terminal control characters.
            console.error(
              `  Readiness (${POOL_READINESS_PATH}): ` +
                `${sanitizeForTerminal(readyzResult.stdout.trim()).slice(0, 300)}`,
            );
          } else if (readyzResult.exitCode !== 0) {
            console.error(
              `  Readiness (${POOL_READINESS_PATH}): probe could not run ` +
                `(kubectl exec exited ${readyzResult.exitCode}) — the container may not be ` +
                `running yet; see the pod logs below.`,
            );
          }
        }
        // Get last error from logs
        const logsResult = await execCapture(
          "kubectl",
          ["logs", podName, "-n", namespace, "-c", POOL_SERVER_CONTAINER_NAME, "--tail=20"],
          { timeoutMs: EXEC_TIMEOUTS.kubectl },
        );
        if (logsResult.exitCode === 0) {
          const errorLines = logsResult.stdout
            .split("\n")
            .filter(
              (l) =>
                l.includes("Error") ||
                l.includes("error") ||
                l.includes("FATAL") ||
                l.includes("Cannot find"),
            );
          if (errorLines.length > 0) {
            console.error(`  Errors:`);
            for (const err of errorLines.slice(0, 5)) {
              // L14: pod log lines are cluster-sourced — strip terminal control
              // characters before printing.
              console.error(`    ${sanitizeForTerminal(err.trim()).slice(0, 150)}`);
            }
          } else {
            console.error(
              `  No errors in pod logs. The issue may be GCP health check configuration.`,
            );
          }
        }
      }
    }

    console.error(`\n  Diagnose:  npx adapter-k8s doctor`);
    console.error(`  Tail logs: npx adapter-k8s tail`);
    throw new CutoverExitError(1);
  }
}

// Rollback's pre-flip serving gate (runRevert step 3). Prove every expected pod of the
// target build is actually SERVING before cutting traffic (Invariant 3: selectors flip only
// after every new pod is verified serving).
//
// Historical guarantee (what the old `kubectl exec ... /healthz` check proved) and how this
// EndpointSlice replacement preserves and strengthens it without `pods/exec`:
//   - The old gate ran `kubectl exec` into `pool-server` to GET `localhost:3000/healthz` and
//     stopped on the first passing pod per pool. That only proved one `pool-server` container
//     answered `/healthz` while requiring unscoped `pods/exec` (arbitrary command execution in
//     any pod in the namespace).
//   - Every pool Deployment rendered by `deployment.ts` probes port 3000 via kubelet from the
//     node IP (`nodeCidrs`, permitted by strict NetworkPolicy — unlike `services/proxy`, whose
//     apiserver/Konnectivity source is blocked by strict pool ingress policies): `startupProbe`
//     and `livenessProbe` hit `/healthz`, and `readinessProbe` hits `/readyz` (or `/healthz` on
//     legacy builds) across `pool-server` AND any `middle-cache`/`compression` sidecars.
//   - Kubernetes marks a Pod `Ready=True` and publishes it in the target build's versioned
//     Service (`<release>-<pool>-<buildId>`) EndpointSlice as `ready` + `serving` + not
//     `terminating` ONLY once every container passes those HTTP probes on port 3000.
//   - Requiring EVERY non-terminating pool pod (at least the planned replica count per pool)
//     to be `Ready=True` AND published as a ready, serving, non-terminating endpoint on port
//     3000 in its versioned Service EndpointSlice keeps the serving proof for every expected
//     replica — strictly stronger than single-pod `/healthz` exec — with read-only
//     `discovery.k8s.io/endpointslices` `list` and zero `pods/exec`.
//
// Bounded at ~2 minutes; an exhausted budget aborts BEFORE any selector patch — the current
// build keeps serving and state is untouched. GCP's NEG health checks gate the endpoints
// independently and asynchronously after the selector flip.
export async function waitPreviousBuildServing(opts: {
  releaseName: string;
  namespace: string;
  previousBuildId: string;
  safePreviousBuild: string;
  /** `pool` is the Deployment's `app.kubernetes.io/component` label — what pods are matched by. */
  previousDeploys: { name: string; pool: string }[];
  /**
   * Minimum expected ready/serving replicas per pool (from `planRollbackCapacity`).
   * Defaults to 1 per pool when omitted; in all cases EVERY non-terminating pod in the pool
   * must be Ready and published in the versioned Service's EndpointSlice.
   */
  expectedReplicasByPool?: ReadonlyMap<string, number>;
}): Promise<void> {
  const {
    releaseName,
    namespace,
    previousBuildId,
    safePreviousBuild,
    previousDeploys,
    expectedReplicasByPool,
  } = opts;
  console.log(`  → Verifying previous build pods are serving...`);
  let serving = false;
  let lastShortfall = "";
  const maxServeAttempts = 24; // ~2 minutes at 5s intervals
  for (let attempt = 0; attempt < maxServeAttempts && !serving; attempt++) {
    const podsResult = await execCapture(
      "kubectl",
      [
        "get",
        "pods",
        "-n",
        namespace,
        "-l",
        `app.kubernetes.io/name=${releaseName},app.kubernetes.io/version=${safePreviousBuild},app.kubernetes.io/component!=routing-service`,
        "-o",
        "json",
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );

    type PodInfo = {
      name: string;
      uid?: string;
      component: string;
      ready: boolean;
      ips: Set<string>;
    };
    const pods: PodInfo[] = [];
    let podsReadable = false;
    if (podsResult.exitCode === 0 && podsResult.stdout.trim()) {
      try {
        const parsed = JSON.parse(podsResult.stdout) as {
          items?: Array<{
            metadata?: {
              name?: string;
              uid?: string;
              deletionTimestamp?: string;
              labels?: Record<string, string>;
            };
            status?: {
              phase?: string;
              podIP?: string;
              podIPs?: Array<{ ip?: string }>;
              conditions?: Array<{ type?: string; status?: string }>;
            };
          }>;
        };
        if (Array.isArray(parsed.items)) {
          podsReadable = true;
          for (const item of parsed.items) {
            const name = item?.metadata?.name;
            if (typeof name !== "string" || !name || item?.metadata?.deletionTimestamp) continue;
            // Pods that already ran to completion (phase Failed/Succeeded: evictions, node
            // admission rejections, GKE spot/graceful node shutdown) keep the build's labels and
            // are never garbage-collected by the ReplicaSet while it exists — even at 0
            // replicas. They are not capacity and will never become Ready; counting them made
            // one stale evicted pod block every rollback of a long-lived build (review P1).
            const phase = item.status?.phase;
            if (phase === "Failed" || phase === "Succeeded") continue;
            const ips = new Set<string>();
            if (typeof item.status?.podIP === "string" && item.status.podIP) {
              ips.add(item.status.podIP);
            }
            for (const entry of item.status?.podIPs ?? []) {
              if (typeof entry?.ip === "string" && entry.ip) ips.add(entry.ip);
            }
            const ready =
              Array.isArray(item.status?.conditions) &&
              item.status.conditions.some((c) => c?.type === "Ready" && c?.status === "True");
            pods.push({
              name,
              ...(typeof item.metadata?.uid === "string" && item.metadata.uid
                ? { uid: item.metadata.uid }
                : {}),
              component: item.metadata?.labels?.["app.kubernetes.io/component"] ?? "",
              ready,
              ips,
            });
          }
        }
      } catch {
        podsReadable = false;
      }
    }

    const shortfalls: string[] = [];
    let allServing = podsReadable && previousDeploys.length > 0;
    if (!podsReadable) {
      shortfalls.push("could not read target build pods");
    }

    for (const previousDeploy of previousDeploys) {
      if (!podsReadable) break;
      const expected = Math.max(1, expectedReplicasByPool?.get(previousDeploy.pool) ?? 1);
      // Matched by LABEL, never by pod-name prefix. A pod is named from its ReplicaSet's
      // generateName (`<deployment>-<hash>-`), which the API server truncates to 58
      // characters before appending its 5-character suffix. A Deployment name of 58..63
      // characters — valid under validateConfig — therefore yields pods whose names do NOT
      // start with `<deployment>-`: the old prefix filter matched nothing and every rollback
      // of such a release timed out here with its target healthy.
      const depPods = pods.filter((pod) => pod.component === previousDeploy.pool);
      if (depPods.length < expected) {
        shortfalls.push(`${previousDeploy.pool}: ${depPods.length}/${expected} pods scheduled`);
        allServing = false;
        continue;
      }
      const unready = depPods.filter((pod) => !pod.ready);
      if (unready.length > 0) {
        const named = unready
          .slice(0, 3)
          .map((pod) => pod.name)
          .join(", ");
        shortfalls.push(
          `${previousDeploy.pool}: ${depPods.length - unready.length}/${depPods.length} pods Ready ` +
            `(not Ready: ${named}${unready.length > 3 ? ", …" : ""})`,
        );
        allServing = false;
        continue;
      }

      // Verify the target build's versioned Service EndpointSlices publish every one of
      // those Ready pods as ready, serving, and non-terminating on port 3000.
      const slicesResult = await execCapture(
        "kubectl",
        [
          "get",
          "endpointslices",
          "-n",
          namespace,
          "-l",
          `kubernetes.io/service-name=${previousDeploy.name}`,
          "-o",
          "json",
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (slicesResult.exitCode !== 0 || !slicesResult.stdout.trim()) {
        shortfalls.push(
          `${previousDeploy.pool}: could not read EndpointSlices for ${previousDeploy.name}`,
        );
        allServing = false;
        continue;
      }
      let sliceItems: Array<{
        metadata?: { labels?: Record<string, string> };
        ports?: Array<{ port?: number; protocol?: string }>;
        endpoints?: Array<{
          addresses?: unknown[];
          conditions?: { ready?: unknown; serving?: unknown; terminating?: unknown };
          targetRef?: { kind?: string; name?: string; uid?: string };
        }>;
      }>;
      try {
        const parsedSlices = JSON.parse(slicesResult.stdout) as { items?: unknown };
        sliceItems = Array.isArray(parsedSlices.items) ? parsedSlices.items : [];
      } catch {
        shortfalls.push(
          `${previousDeploy.pool}: invalid EndpointSlices JSON for ${previousDeploy.name}`,
        );
        allServing = false;
        continue;
      }

      const podByName = new Map(depPods.map((pod) => [pod.name, pod]));
      const readyEndpointPods = new Set<string>();
      for (const slice of sliceItems) {
        const svcLabel = slice?.metadata?.labels?.["kubernetes.io/service-name"];
        if (svcLabel !== undefined && svcLabel !== previousDeploy.name) continue;
        if (
          Array.isArray(slice.ports) &&
          slice.ports.length > 0 &&
          !slice.ports.some(
            (port) =>
              port?.port === 3000 && (port.protocol === undefined || port.protocol === "TCP"),
          )
        ) {
          continue;
        }
        // Skip slices another manager labelled as its own (mirroring, multi-cluster sync): they
        // can name endpoints the Service selector never selected. Unlabelled slices still count
        // so older clusters and test fixtures pass, which means this does NOT stop a principal
        // with EndpointSlice write access from forging one — pod Ready=True, required above, is
        // the real protection (review P3-3).
        const managedBy = slice?.metadata?.labels?.["endpointslice.kubernetes.io/managed-by"];
        if (managedBy !== undefined && managedBy !== "endpointslice-controller.k8s.io") continue;
        for (const endpoint of slice.endpoints ?? []) {
          // EndpointSlice v1 defines nil `ready` as true and nil `serving` as `ready`.
          // Terminating endpoints may still drain in-flight traffic but are not durable capacity.
          if (
            endpoint?.conditions?.ready === false ||
            endpoint?.conditions?.serving === false ||
            endpoint?.conditions?.terminating === true
          ) {
            continue;
          }
          if (!Array.isArray(endpoint.addresses) || endpoint.addresses.length === 0) continue;
          if (endpoint.targetRef?.kind !== "Pod" || typeof endpoint.targetRef.name !== "string") {
            continue;
          }
          const pod = podByName.get(endpoint.targetRef.name);
          if (!pod) continue;
          if (
            pod.uid &&
            typeof endpoint.targetRef.uid === "string" &&
            endpoint.targetRef.uid !== pod.uid
          ) {
            continue;
          }
          if (
            pod.ips.size > 0 &&
            endpoint.addresses.some((addr) => typeof addr !== "string" || !pod.ips.has(addr))
          ) {
            continue;
          }
          readyEndpointPods.add(pod.name);
        }
      }

      if (sliceItems.length === 0) {
        // No slices at all: usually the versioned Service itself is gone (every supported path
        // keeps it for the retained build, so this is operator drift). Say so instead of
        // reporting "0/N pods ready in EndpointSlices" while every pod is Ready (review P3-1).
        const svc = await execCapture(
          "kubectl",
          [
            "get",
            "service",
            previousDeploy.name,
            "-n",
            namespace,
            "--ignore-not-found",
            "-o",
            "name",
          ],
          { timeoutMs: EXEC_TIMEOUTS.kubectl },
        );
        if (svc.exitCode === 0 && !svc.stdout.trim()) {
          throw new Error(
            `Previous build ${previousBuildId}: versioned Service "${previousDeploy.name}" is ` +
              `missing in namespace "${namespace}", so its pods cannot be proven serving. ` +
              `Traffic was NOT switched — the current build is still serving, and the target ` +
              `build was left scaled up. Recreate the Service (or redeploy the target build) ` +
              `and re-run the rollback.`,
          );
        }
      }
      if (readyEndpointPods.size < depPods.length) {
        shortfalls.push(
          `${previousDeploy.pool}: ${readyEndpointPods.size}/${depPods.length} pods ready in EndpointSlices for ${previousDeploy.name}`,
        );
        allServing = false;
      }
    }

    lastShortfall = shortfalls.join("; ");
    if (allServing) {
      serving = true;
      console.log(`    Previous build is serving ✓`);
    } else if (attempt < maxServeAttempts - 1) {
      await new Promise((r) => setTimeout(r, READY_POLL_INTERVAL_SECONDS * 1000));
    }
  }
  if (!serving) {
    throw new Error(
      `Previous build ${previousBuildId} did not become ready and serving on its versioned ` +
        `Service EndpointSlices within 2 minutes` +
        (lastShortfall ? ` (${lastShortfall})` : "") +
        `. Traffic was NOT switched — the current build is still serving. Both builds were left ` +
        `scaled up; investigate (kubectl logs -n ${namespace} -l ` +
        `app.kubernetes.io/version=${safePreviousBuild}) and re-run the rollback.`,
    );
  }
}
