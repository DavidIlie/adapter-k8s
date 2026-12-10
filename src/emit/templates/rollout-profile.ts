// src/emit/templates/rollout-profile.ts
//
// The pod-termination and rollout timings every adapter-rendered Deployment carries, as ONE
// resolved profile instead of three constants that only described Google's load balancer.
//
// Why this is a profile and not a constant: the right preStop sleep is "how long does the
// thing in front of the pod keep sending it new requests after the pod is marked
// Terminating", and that is a property of the data plane, not of the adapter.
//
//   - A GKE load balancer reaches pods through container-native NEGs. Google's guidance
//     (N63, quoted in deployment.ts) is a 120s preStop and a 3.5 minute grace period, because
//     NEG detach plus backend-service drain is that slow.
//   - An IN-CLUSTER proxy that follows EndpointSlices (Envoy Gateway, ingress-nginx, a mesh)
//     drops a Terminating pod within a few seconds of the API update. Sleeping 120s there
//     buys nothing and costs every scale-down, node drain and rollout two minutes per pod.
//     Until this existed the GKE numbers were stamped onto those clusters regardless.
//   - NOT covered by either default: a cloud load balancer that registers pod IPs itself
//     (AWS ALB/NLB in IP target mode, Azure AGIC). It deregisters as slowly as a NEG, but
//     nothing in the target says it is there, so it gets the short profile and the operator
//     has to set `rollout.preStopDrainSeconds` (docs/configuration.md says so).
//
// The profile is BAKED into the rendered pod spec (like user env and imagePullSecrets): it
// comes from committed `adapter.config.mjs`, is knowable at render time, and baking it adds
// no unescaped helm-values sink.
import type { K8sAdapterConfig } from "../../types.js";

/** The fully resolved timings a Deployment template renders. */
export interface RolloutProfile {
  /** `preStop` sleep: how long a Terminating pod keeps serving before SIGTERM. */
  preStopDrainSeconds: number;
  /** The kubelet's ceiling on the whole termination; SIGKILL lands here. */
  terminationGracePeriodSeconds: number;
  /** How long a new pod must stay Ready before a rollout counts it as available. */
  minReadySeconds: number;
}

/**
 * How the data plane in front of the pods learns that one is going away.
 *   - `gke-neg`: a Google load balancer with container-native NEGs (slow detach).
 *   - `endpoint-slice`: an in-cluster proxy following EndpointSlices (fast).
 */
export type EndpointDrain = "gke-neg" | "endpoint-slice";

/**
 * Seconds the containers get AFTER the preStop sleep when `terminationGracePeriodSeconds`
 * is not configured. The pool server spends up to 60s finishing in-flight responses
 * (DEFAULT_SHUTDOWN_GRACE_MS in pool-server/index.ts) and keeps 30s for close-frame
 * flushing, runtime cleanup and kubelet scheduling delay. GKE's 120 + 90 = 210 is exactly
 * Google's "3.5 minutes", so the default grace is one rule for every profile.
 */
export const DEFAULT_POST_PRESTOP_SECONDS = 90;

/**
 * The smallest post-preStop window accepted. Below this the kubelet SIGKILLs the pod while
 * it is still answering the requests the preStop sleep existed to let in.
 */
export const MIN_POST_PRESTOP_SECONDS = 30;

/** The routing service rejects `ROUTING_DRAIN_DELAY_MS` above 120000 at startup. */
export const MAX_PRESTOP_DRAIN_SECONDS = 120;
export const MAX_TERMINATION_GRACE_SECONDS = 900;
/**
 * Bounded so the cutover's fixed pool-rollout wait stays above what one pod can cost before
 * it is Available (startup budget + readiness window + this). Pinned by a test next to
 * ROLLOUT_TIMEOUT_FLOOR_SECONDS in tests/cutover/run.test.ts.
 */
export const MAX_MIN_READY_SECONDS = 300;

/** N63: Google's NEG drain guidance. `minReadySeconds` is the GFE health-check window. */
export const GKE_NEG_ROLLOUT_PROFILE: Readonly<RolloutProfile> = Object.freeze({
  preStopDrainSeconds: 120,
  terminationGracePeriodSeconds: 120 + DEFAULT_POST_PRESTOP_SECONDS,
  minReadySeconds: 30,
});

/**
 * Envoy Gateway and other EndpointSlice followers. 15s covers the API update reaching the
 * proxy (an xDS push, or a controller reload) with margin; the post-preStop window is the
 * same 90s the GKE profile gives the process, so in-flight responses drain identically.
 * `minReadySeconds` only has to ride out a pod that flaps right after its first Ready
 * probe: there is no external health checker to wait for.
 */
export const ENDPOINT_SLICE_ROLLOUT_PROFILE: Readonly<RolloutProfile> = Object.freeze({
  preStopDrainSeconds: 15,
  terminationGracePeriodSeconds: 15 + DEFAULT_POST_PRESTOP_SECONDS,
  minReadySeconds: 10,
});

export function defaultRolloutProfile(drain: EndpointDrain): Readonly<RolloutProfile> {
  return drain === "gke-neg" ? GKE_NEG_ROLLOUT_PROFILE : ENDPOINT_SLICE_ROLLOUT_PROFILE;
}

function assertBoundedInteger(value: unknown, field: string, min: number, max: number): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `Invalid ${field}: expected an integer between ${min} and ${max}, got ` +
        `${JSON.stringify(value)}. It is interpolated into the rendered pod spec as a bare ` +
        `YAML scalar.`,
    );
  }
}

/**
 * Validate a resolved profile at the point of consumption (AGENTS.md). Every number lands
 * in the pod spec as a bare YAML scalar or inside a shell `sleep`, so a non-integer is an
 * injection sink as well as a wrong value.
 */
export function assertSafeRolloutProfile(profile: RolloutProfile, where = "rollout"): void {
  assertBoundedInteger(
    profile.preStopDrainSeconds,
    `${where}.preStopDrainSeconds`,
    0,
    MAX_PRESTOP_DRAIN_SECONDS,
  );
  assertBoundedInteger(
    profile.terminationGracePeriodSeconds,
    `${where}.terminationGracePeriodSeconds`,
    MIN_POST_PRESTOP_SECONDS,
    MAX_TERMINATION_GRACE_SECONDS,
  );
  assertBoundedInteger(
    profile.minReadySeconds,
    `${where}.minReadySeconds`,
    0,
    MAX_MIN_READY_SECONDS,
  );
  const window = profile.terminationGracePeriodSeconds - profile.preStopDrainSeconds;
  if (window < MIN_POST_PRESTOP_SECONDS) {
    throw new Error(
      `Invalid ${where}: terminationGracePeriodSeconds ` +
        `(${profile.terminationGracePeriodSeconds}) leaves ${window}s after the ` +
        `${profile.preStopDrainSeconds}s preStop drain, but at least ` +
        `${MIN_POST_PRESTOP_SECONDS}s is required. The preStop sleep keeps the pod serving ` +
        `while the load balancer stops routing to it; the pod then needs time to finish ` +
        `those requests before the kubelet sends SIGKILL. Raise ` +
        `terminationGracePeriodSeconds to at least ` +
        `${profile.preStopDrainSeconds + MIN_POST_PRESTOP_SECONDS}, or lower ` +
        `preStopDrainSeconds.`,
    );
  }
}

/** Shape-check the user's partial `rollout` block (validateConfig). */
export function assertSafeRolloutConfig(rollout: unknown): void {
  if (rollout === undefined) return;
  if (typeof rollout !== "object" || rollout === null || Array.isArray(rollout)) {
    throw new Error(
      "rollout must be an object with preStopDrainSeconds, terminationGracePeriodSeconds " +
        "and/or minReadySeconds",
    );
  }
  const known = new Set([
    "preStopDrainSeconds",
    "terminationGracePeriodSeconds",
    "minReadySeconds",
  ]);
  for (const key of Object.keys(rollout)) {
    if (!known.has(key)) {
      throw new Error(
        `rollout.${key} is not a supported option. Supported: ${[...known].join(", ")}.`,
      );
    }
  }
  const value = rollout as NonNullable<K8sAdapterConfig["rollout"]>;
  if (value.preStopDrainSeconds !== undefined) {
    assertBoundedInteger(
      value.preStopDrainSeconds,
      "rollout.preStopDrainSeconds",
      0,
      MAX_PRESTOP_DRAIN_SECONDS,
    );
  }
  if (value.terminationGracePeriodSeconds !== undefined) {
    assertBoundedInteger(
      value.terminationGracePeriodSeconds,
      "rollout.terminationGracePeriodSeconds",
      MIN_POST_PRESTOP_SECONDS,
      MAX_TERMINATION_GRACE_SECONDS,
    );
  }
  if (value.minReadySeconds !== undefined) {
    assertBoundedInteger(
      value.minReadySeconds,
      "rollout.minReadySeconds",
      0,
      MAX_MIN_READY_SECONDS,
    );
  }
  // Both set: the relation is checkable without knowing the target. With only one set, the
  // other comes from the target's default and resolveRolloutProfile checks the pair.
  if (
    value.preStopDrainSeconds !== undefined &&
    value.terminationGracePeriodSeconds !== undefined
  ) {
    assertSafeRolloutProfile({
      preStopDrainSeconds: value.preStopDrainSeconds,
      terminationGracePeriodSeconds: value.terminationGracePeriodSeconds,
      minReadySeconds: value.minReadySeconds ?? 0,
    });
  }
}

/**
 * Merge the user's `rollout` block over the target's default.
 *
 * An unset `terminationGracePeriodSeconds` follows the preStop that is actually in effect
 * (`preStop + 90`), not the default profile's grace: someone who only raises the preStop
 * must not silently shrink the window the pod drains in.
 */
export function resolveRolloutProfile(
  configured: K8sAdapterConfig["rollout"],
  drain: EndpointDrain,
): RolloutProfile {
  assertSafeRolloutConfig(configured);
  const defaults = defaultRolloutProfile(drain);
  const preStopDrainSeconds = configured?.preStopDrainSeconds ?? defaults.preStopDrainSeconds;
  const profile: RolloutProfile = {
    preStopDrainSeconds,
    terminationGracePeriodSeconds:
      configured?.terminationGracePeriodSeconds ??
      preStopDrainSeconds + DEFAULT_POST_PRESTOP_SECONDS,
    minReadySeconds: configured?.minReadySeconds ?? defaults.minReadySeconds,
  };
  assertSafeRolloutProfile(profile);
  return profile;
}

/**
 * The env var the pool server reads its post-SIGTERM drain budget from. ADAPTER-OWNED: the
 * chart always sets it from the profile below, and a user value is rejected (validateConfig,
 * and renderDeployment at the point of consumption). It used to be a free operator knob, and
 * a value larger than the window after preStop meant the kubelet SIGKILLed the process
 * mid-response — exactly what deriving it from the profile prevents. The supported knob is
 * `rollout.terminationGracePeriodSeconds`: widen the window and the budget follows.
 */
export const SHUTDOWN_GRACE_ENV_NAME = "ADAPTER_K8S_SHUTDOWN_GRACE_MS";

/**
 * How long the proxies in front of the pool server (the compression Envoy's preStop tail, the
 * middle cache's shutdown timeout) outlast its drain budget. When the budget expires the pool
 * server only STARTS its terminal phase — ending SSE streams, sending WebSocket 1001, a 250ms
 * flush and a 1s hard-exit timer — so a proxy that stops at the same second races those last
 * frames. The 30s reserve in applicationDrainSeconds (15s at the shortest window) covers it.
 *
 * Do not trim it to 1: the pool server can live to budget + 1s (its hard-exit timer), so the
 * real margin is ~1s, and it assumes the containers' independent exec preStop hooks start
 * within that second of each other (true on a healthy node; integration review F6).
 */
export const TERMINAL_FLUSH_CUSHION_SECONDS = 2;

/**
 * Seconds of in-flight work a container may finish after the preStop sleep: the window
 * after preStop minus a 30s reserve (close-frame flushing, runtime cleanup, kubelet delay),
 * and never less than half the window.
 *
 * At the default 90s window that is 60s, the pool server's own default. A shorter window
 * scales it down so the process exits by itself before the kubelet's SIGKILL instead of
 * being cut mid-response (30s -> 15s). A longer one scales it UP: raising
 * `terminationGracePeriodSeconds` is how an operator gives long responses and streams more
 * time, so it must not be a knob that changes nothing.
 *
 * One number for the whole pod: the pool server's budget, the compression proxy's
 * `--drain-time-s`, the middle cache's shutdown timeout, and how long the compression proxy
 * stays up after it starts draining — the last two plus TERMINAL_FLUSH_CUSHION_SECONDS.
 */
export function applicationDrainSeconds(profile: RolloutProfile): number {
  const window = profile.terminationGracePeriodSeconds - profile.preStopDrainSeconds;
  return Math.max(window - 30, Math.floor(window / 2));
}
