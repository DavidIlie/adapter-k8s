import { retentionEnv, retentionMount, retentionVolume } from "./retention.js";
// src/emit/templates/deployment.ts
import path from "node:path";
import {
  ADAPTER_RELEASE_LABEL,
  sanitizeK8sName,
  assertSafeBuildId,
  assertSafeImageReference,
  assertSafePoolName,
  assertSafeProbePath,
  assertSafeQuantity,
  assertSafeReleaseName,
  assertSafeSecretName,
  assertSafeTelemetryProviderName,
  assertSafeReplicaCount,
  assertSafeTrustForwardedHost,
  escapeHelmActions,
  MEMORY_UNIT_MULTIPLIERS,
  parseCpuQuantityMillicores,
  parseMemoryQuantityBytes,
  renderImagePullSecrets,
  renderKeepAtBirthAnnotations,
  renderUserEnvBlocks,
} from "./utils.js";
import type { EnvValue, EnvFromSource, InitContainerConfig, ResourceConfig } from "../../types.js";
import { renderInternalSecretEnv } from "./internal-secret.js";
import { renderValkeyEnv } from "./valkey-secret.js";
import type { TargetArchitecture } from "../../target-platform.js";
import { normalizeNextDistDir } from "../../next-runtime/dist-dir.js";
import { COMPRESSION_ENVOY_IMAGE, compressionProxyConfig } from "../envoy-compression.js";
import {
  DEFAULT_CONTAINER_ANNOTATION,
  renderInitContainers,
  renderPodAnnotations,
  renderPodLabelEntries,
  renderRuntimeClassName,
} from "./pod-customization.js";
import {
  applicationDrainSeconds,
  assertSafeRolloutProfile,
  SHUTDOWN_GRACE_ENV_NAME,
  TERMINAL_FLUSH_CUSHION_SECONDS,
  GKE_NEG_ROLLOUT_PROFILE,
  type RolloutProfile,
} from "./rollout-profile.js";

/**
 * N63. Pod-termination timings for a NEG-backed pod, from Google's own guidance —
 * "Troubleshoot load balancing in GKE"
 * (https://docs.cloud.google.com/kubernetes-engine/docs/troubleshooting/load-balancing):
 * "502 errors occur when Pods are terminated before existing connections close, while the
 * 503 errors occur when traffic is directed to deleted Pods… Apply a `preStop` hook that
 * will ensure the Pod is alive for 120 seconds longer while the Pod's endpoint is drained
 * in the load balancer… Set the `terminationGracePeriodSeconds` on the Pod to 3.5
 * minutes." Same page: "ensure your `preStop` hook execution time is greater than or equal
 * to the sum of the Backend Service Drain Timeout and drain latency", and the hook must be
 * on EVERY container because "Containers without the hook will exit as soon as the Pod is
 * deleted".
 *
 * Before this, pool pods had NEITHER: the pool server closes its listener the instant
 * SIGTERM arrives (pool-server/index.ts shutdown), so every HPA scale-down, every node
 * auto-upgrade, and deploy's own `kubectl scale --replicas=0` dropped in-flight requests
 * while the GFE was still sending them to the endpoint. The routing tier had the shape but
 * slept 25 s against its own comment measuring a ~90 s NEG drain.
 *
 * These are the GKE profile, and the default a direct render gets. They are no longer what
 * every chart carries: a target whose data plane follows EndpointSlices (Envoy Gateway, an
 * Ingress controller) resolves a much shorter profile, and config `rollout` overrides
 * either — see rollout-profile.ts. Templates must interpolate the resolved profile, never
 * these constants.
 */
export const PRESTOP_DRAIN_SECONDS = GKE_NEG_ROLLOUT_PROFILE.preStopDrainSeconds;
export const TERMINATION_GRACE_SECONDS = GKE_NEG_ROLLOUT_PROFILE.terminationGracePeriodSeconds;

/**
 * A2. The rest of the rollout arithmetic, exported (and interpolated into the manifest
 * below) so the cutover's `kubectl rollout status` waits can be DERIVED from the chart's own
 * parameters instead of restating them as hardcoded numbers that drift every time one of
 * them moves — see `deriveRolloutWaitBudget` (D2, an in-place rollout) and
 * `ROLLOUT_TIMEOUT_FLOOR_SECONDS` (D1, a fresh create) in src/cutover/gates.ts.
 *
 * `MIN_READY_SECONDS` is the GFE health-check window (N63); the probe values are N71's
 * explicit timings, and `STARTUP_PROBE_BUDGET_SECONDS` is its `periodSeconds ×
 * failureThreshold` — the boot budget a pool pod gets before liveness can restart it, and
 * therefore the bound on ONE pod becoming Ready.
 *
 * A2-repair: the old-pod occupancy term of a surge step is `TERMINATION_GRACE_SECONDS`
 * above, not `PRESTOP_DRAIN_SECONDS` plus a mirror of the pool server's application drain.
 * That mirror (`POOL_SHUTDOWN_GRACE_SECONDS`, 60 s) was described as "real wall-clock time"
 * while being env-overridable via `ADAPTER_K8S_SHUTDOWN_GRACE_MS` in the same breath (the
 * chart now sets that variable itself from the rollout profile and refuses a user value) — both
 * cannot be true of a constant, and an operator raising the knob would have made each surge
 * step outlast what the cutover budgeted for it. The kubelet's grace period is the actual
 * ceiling on slot occupancy (SIGKILL lands there regardless), cannot be moved from the pod's
 * env, and covers the routing tier too — which has no such knob at all.
 */
export const MIN_READY_SECONDS = GKE_NEG_ROLLOUT_PROFILE.minReadySeconds;
export const READINESS_PROBE_PERIOD_SECONDS = 5;
export const READINESS_PROBE_FAILURE_THRESHOLD = 3;
export const STARTUP_PROBE_PERIOD_SECONDS = 5;
export const STARTUP_PROBE_FAILURE_THRESHOLD = 30;
export const STARTUP_PROBE_BUDGET_SECONDS =
  STARTUP_PROBE_PERIOD_SECONDS * STARTUP_PROBE_FAILURE_THRESHOLD;

/**
 * Ephemeral-storage sizing. `/app/<distDir>/cache` is Next's FILESYSTEM incremental cache —
 * the fallback whenever the shared Valkey handler isn't wired — and it grows without
 * bound. An `emptyDir` with no `sizeLimit` is charged against the pod's ephemeral-storage
 * allowance, so on Autopilot the pod is evicted once the (defaulted) request is exceeded,
 * with nothing in the container log to explain it. Bound both volumes and request the
 * storage explicitly so the limit is the operator's number, not a platform default.
 * `TMP_SIZE_LIMIT + NEXT_CACHE_SIZE_LIMIT` must stay under `EPHEMERAL_STORAGE_REQUEST`.
 */
export const TMP_SIZE_LIMIT = "256Mi";
export const NEXT_CACHE_SIZE_LIMIT = "1Gi";
export const EPHEMERAL_STORAGE_REQUEST = "2Gi";

/**
 * N71. The pool server's readiness endpoint. Must stay byte-identical to
 * `READINESS_PATH` in `src/pool-server/server.ts` — pinned by a test that imports both.
 * Duplicated rather than imported so this template module stays dependency-free of the
 * pool-server runtime (the emit layer never pulls in the server bundle).
 *
 * `/healthz` returns a hardcoded 200 before any routing, handler load, or manifest check,
 * so it proves only that a socket is listening; `/readyz` answers 503 until instrumentation
 * registration has not failed AND at least one route module imported. LIVENESS stays on
 * `/healthz`: an endpoint that can legitimately 503 must never restart a pod.
 */
export const POOL_READINESS_PATH = "/readyz";

/**
 * The app container's name in every pool pod, unchanged since the first chart. The cutover
 * gates pass it to `kubectl logs|exec -c`, so a retained build's pods resolve it too.
 */
export const POOL_SERVER_CONTAINER_NAME = "pool-server";

/**
 * Default requests and limits for the per-pool Envoy compression sidecar.
 *
 * Kept at the historical defaults (`100m`/`64Mi` requests, `1`/`128Mi` limits) so existing
 * deployments do not silently lose sidecar headroom. Override via `compression.resources`
 * (including `cpuLimit: false` or smaller budgets like `50m`/`200m` on tight nodes — measured
 * at 0% CFS throttling at `100m` CPU and ~15 MiB RSS on uk-cluster).
 */
export const DEFAULT_COMPRESSION_RESOURCES = {
  cpu: "100m",
  memory: "64Mi",
  cpuLimit: "1",
  memoryLimit: "128Mi",
} as const;

/**
 * Resolve and validate the compression sidecar's effective requests/limits after merging
 * partial overrides with `DEFAULT_COMPRESSION_RESOURCES`. Rejects malformed quantities and
 * any configuration where an effective request exceeds its limit (which Kubernetes rejects
 * at pod admission).
 */
export function resolveCompressionResources(resources?: ResourceConfig): {
  cpu: string;
  memory: string;
  cpuLimit: string | undefined;
  memoryLimit: string;
} {
  const cpu = resources?.cpu ?? DEFAULT_COMPRESSION_RESOURCES.cpu;
  const memory = resources?.memory ?? DEFAULT_COMPRESSION_RESOURCES.memory;
  const cpuLimit =
    resources?.cpuLimit === false
      ? undefined
      : (resources?.cpuLimit ?? DEFAULT_COMPRESSION_RESOURCES.cpuLimit);
  const memoryLimit = resources?.memoryLimit ?? DEFAULT_COMPRESSION_RESOURCES.memoryLimit;

  assertSafeQuantity(cpu, "compression.resources.cpu");
  assertSafeQuantity(memory, "compression.resources.memory");
  if (cpuLimit !== undefined) {
    assertSafeQuantity(cpuLimit, "compression.resources.cpuLimit");
  }
  assertSafeQuantity(memoryLimit, "compression.resources.memoryLimit");

  if (cpuLimit !== undefined) {
    const reqM = parseCpuQuantityMillicores(cpu);
    const limM = parseCpuQuantityMillicores(cpuLimit);
    if (reqM !== undefined && limM !== undefined && reqM > limM) {
      throw new Error(
        `compression.resources.cpu (${JSON.stringify(cpu)}) exceeds ` +
          `compression.resources.cpuLimit (${JSON.stringify(cpuLimit)}): Kubernetes rejects pods ` +
          `whose request is greater than their limit. Raise cpuLimit (or set cpuLimit: false) or lower cpu.`,
      );
    }
  }
  const reqBytes = parseMemoryQuantityBytes(memory);
  const limBytes = parseMemoryQuantityBytes(memoryLimit);
  if (reqBytes !== undefined && limBytes !== undefined && reqBytes > limBytes) {
    throw new Error(
      `compression.resources.memory (${JSON.stringify(memory)}) exceeds ` +
        `compression.resources.memoryLimit (${JSON.stringify(memoryLimit)}): Kubernetes rejects pods ` +
        `whose request is greater than their limit. Raise memoryLimit or lower memory.`,
    );
  }

  return { cpu, memory, cpuLimit, memoryLimit };
}

export interface DeploymentResourceLiterals {
  cpu?: string;
  memory?: string;
  /** A quantity, or `false` to render no CPU limit (see PoolConfig.resources). */
  cpuLimit?: string | false;
  memoryLimit?: string;
  ephemeralStorage?: string;
}

function renderGoMemoryLimitEnv(memoryLimitValue: string, literal: string | undefined): string {
  const entry = "\n            - name: GOMEMLIMIT\n              value: ";
  const mib = 1024 ** 2;
  const limitFraction = 0.8;
  if (literal !== undefined) {
    const bytes = parseMemoryQuantityBytes(literal) ?? 0;
    const limitMiB = Math.floor((bytes * limitFraction) / mib);
    return Number.isFinite(limitMiB) && limitMiB > 0 ? `${entry}"${limitMiB}MiB"` : "";
  }

  // Use Helm's effective memory limit so values overrides also change the Go ceiling.
  const multipliers = Object.entries(MEMORY_UNIT_MULTIPLIERS)
    .map(([unit, bytes]) => `"${unit}" "${bytes}"`)
    .join(" ");
  return `
{{- $memory := toString ${memoryLimitValue} }}
{{- if regexMatch "^[0-9]+([.][0-9]+)?([KMGTPE]i?)?$" $memory }}
{{- $unit := regexFind "[KMGTPE]i?$" $memory }}
{{- $amount := float64 (trimSuffix $unit $memory) }}
{{- $bytes := mulf $amount (float64 (get (dict ${multipliers}) $unit)) }}
{{- $limitMiB := int64 (floor (divf (mulf $bytes ${limitFraction}) ${mib})) }}
{{- if gt $limitMiB 0 }}${entry}{{ printf "%dMiB" $limitMiB | quote }}
{{- end }}
{{- end }}`;
}

export function renderDeployment({
  poolName,
  buildId,
  releaseName,
  imageTag = "{{ .Values.global.image.tag }}",
  imageDigest,
  image,
  resources,
  replicas,
  readinessPath = POOL_READINESS_PATH,
  internalSecretRef,
  valkeySecretName,
  env,
  envFrom,
  cacheEnabled = true,
  deploymentId,
  retention = false,
  providerName,
  nodeArchitecture = "amd64",
  pullSecrets,
  distDir = ".next",
  middleCache = false,
  compression = true,
  trustForwardedHost = false,
  compressionResources,
  rollout = GKE_NEG_ROLLOUT_PROFILE,
  podAnnotations,
  podLabels: userPodLabels,
  runtimeClassName,
  initContainers,
  zoneSpread = false,
  isGoOnlyPool = false,
}: {
  poolName: string;
  buildId: string;
  releaseName: string;
  imageTag?: string;
  /**
   * N72. Immutable image digest (`sha256:…`). App images are otherwise pinned by a
   * MUTABLE tag while the deploy SA holds `artifactregistry.repoAdmin`, so a retag
   * changes what a pool runs on its next scale-up while existing nodes keep the cached
   * layer — a rollout and a scale-up can then run different code under one build id (the
   * cloud-sdk image in route-ext-update-job.ts got digest-pinned for exactly this
   * reason). When supplied the digest replaces the tag and `imagePullPolicy` becomes
   * IfNotPresent (the reference is already immutable); without it the policy is Always,
   * so a cached layer can never silently outlive a retag.
   */
  imageDigest?: string;
  /** A COMPLETE literal image reference, overriding registry/repository/tag. */
  image?: string;
  /**
   * Literal resource quantities, overriding the `.Values`-derived defaults per field.
   * Outgoing live Deployments are deliberately never reconstructed with these overrides:
   * deploy transfers the complete object to Helm's keep lifecycle instead.
   */
  resources?: DeploymentResourceLiterals;
  replicas?: number | undefined;
  /**
   * Readiness endpoint. `/healthz` returns a hardcoded 200 before any routing or handler
   * load, so it proves only that a socket is listening; the pool server's `/readyz`
   * (503 until it can actually serve) is the correct readiness target. Liveness stays on
   * `/healthz` — a readiness endpoint that can legitimately 503 must never restart a pod.
   */
  readinessPath?: string;
  /** Literal Secret name override. Omitted means the name derived from this build id. */
  internalSecretRef?: string;
  /** Operator-managed Valkey Secret name (`cache.existingSecret`). Defaults to `<release>-valkey`. */
  valkeySecretName?: string;
  /** User-supplied runtime environment, already merged (top-level config + this pool). */
  env?: Record<string, EnvValue>;
  envFrom?: EnvFromSource[];
  cacheEnabled?: boolean;
  /**
   * next.config `deploymentId` — Next's runtime reads process.env.NEXT_DEPLOYMENT_ID for
   * `?dpl=` asset/image URLs and skew headers, and config load REFUSES a mismatch, so the
   * pod must carry the exact build-time value.
   */
  deploymentId?: string;
  retention?: boolean;
  /** Routing target component stamped onto adapter-owned OTEL signals. */
  providerName?: string;
  /** Literal architecture for this newly emitted build. */
  nodeArchitecture?: TargetArchitecture;
  /**
   * `imagePullSecrets` names (config `imagePullSecrets`) — required for private registries
   * on nodes with no machine-level credentials. Baked like user env (committed config,
   * knowable at render time), not values-driven like the digest (which is not).
   */
  pullSecrets?: string[];
  /** Project-relative Next build directory carried by the routing manifest. */
  distDir?: string;
  /** Go file-byte cache in this build's pod; all Services keep their existing port. */
  middleCache?: boolean;
  compression?: boolean;
  /** Opt in to trusting an upstream proxy/CDN's `x-forwarded-host` header. Defaults to false. */
  trustForwardedHost?: boolean;
  /** Requests/limits override for the Envoy compression sidecar (`DEFAULT_COMPRESSION_RESOURCES`). */
  compressionResources?: ResourceConfig;
  /**
   * Resolved drain/rollout timings (rollout-profile.ts). Defaults to the GKE profile so a
   * direct render keeps the conservative numbers; generateHelmChart passes the target's.
   */
  rollout?: RolloutProfile;
  /**
   * Operator pod-template additions (config `podAnnotations` / `podLabels` /
   * `runtimeClassName` / `initContainers`). Validated and escaped where they are rendered
   * (pod-customization.ts). Labels reach the pod template only, never the selector.
   */
  podAnnotations?: Record<string, string>;
  podLabels?: Record<string, string>;
  runtimeClassName?: string;
  initContainers?: InitContainerConfig[];
  /**
   * Add a soft `topology.kubernetes.io/zone` spread constraint ahead of hostname spread.
   * Defaults to false so direct/generic renders preserve hostname spread (N65) on clusters
   * whose nodes lack zone labels (kube-scheduler ignores nodes missing ANY constraint key).
   */
  zoneSpread?: boolean;
  /**
   * True when this pool runs the zero-Node distroless Go-only image (`go-front` + Next's
   * compiled Go routes binary). Distroless has no `/bin/sh`, so `preStop` invokes
   * `/usr/local/bin/go-front --sleep <seconds>`, Node/Next-only env vars and the unused
   * `next-cache` emptyDir are omitted, and the pod carries `app.kubernetes.io/runtime: "go"`.
   */
  isGoOnlyPool?: boolean;
}): string {
  // Sanitize at the point of consumption (AGENTS.md). These three land in resource names,
  // label values, label SELECTORS, and `value: "…"` env scalars; none of them was checked
  // here before — `buildId` went raw into `value: "${buildId}"`.
  assertSafeReleaseName(releaseName);
  assertSafePoolName(poolName);
  assertSafeBuildId(buildId);
  if (typeof zoneSpread !== "boolean") {
    throw new Error(`Invalid topology.zoneSpread: expected boolean, got ${typeof zoneSpread}`);
  }
  if (typeof isGoOnlyPool !== "boolean") {
    throw new Error(`Invalid isGoOnlyPool: expected boolean, got ${typeof isGoOnlyPool}`);
  }
  if (image !== undefined) assertSafeImageReference(image);
  if (imageDigest !== undefined) assertSafeImageDigest(imageDigest);
  if (replicas !== undefined) assertSafeReplicaCount(replicas, "replicas");
  if (providerName !== undefined) assertSafeTelemetryProviderName(providerName);
  assertSafeTrustForwardedHost(trustForwardedHost);
  // Validated here as well as in resolveRolloutProfile: these integers reach a shell
  // `sleep` and bare YAML scalars below, and a direct caller can pass any object.
  assertSafeRolloutProfile(rollout);
  const preStopSeconds = rollout.preStopDrainSeconds;
  const drainSeconds = applicationDrainSeconds(rollout);
  // The pool server's post-SIGTERM drain budget, ALWAYS set by the chart from the profile, so
  // the process closes streams and exits by itself inside the window instead of being
  // SIGKILLed mid-response (and gets more time when the operator widens the window).
  //
  // Adapter-owned, and that must not depend on where user env is rendered relative to this
  // entry: Kubernetes takes the last duplicate, so "ours comes later" would silently become
  // "theirs wins" the day the order changes. A user value is refused outright instead. A
  // value above the window is the SIGKILL this exists to prevent; the supported knob is
  // rollout.terminationGracePeriodSeconds.
  if (env !== undefined && Object.hasOwn(env, SHUTDOWN_GRACE_ENV_NAME)) {
    throw new Error(
      `pool "${poolName}" env sets ${SHUTDOWN_GRACE_ENV_NAME}, which the adapter sets itself ` +
        `from the rollout profile (${drainSeconds * 1000} here). To give in-flight responses ` +
        `more time, raise rollout.terminationGracePeriodSeconds instead: the drain budget is ` +
        `the window after preStopDrainSeconds minus 30 seconds.`,
    );
  }
  const shutdownGraceEnv = `\n            - name: ${SHUTDOWN_GRACE_ENV_NAME}\n              value: "${drainSeconds * 1000}"`;
  if (valkeySecretName !== undefined) assertSafeSecretName(valkeySecretName);
  const normalizedDistDir = normalizeNextDistDir(distDir);
  const cacheMountPath = path.posix.join("/app", normalizedDistDir, "cache");

  const name = sanitizeK8sName(`${releaseName}-${poolName}-${buildId}`);
  const safeBuildId = sanitizeK8sName(buildId);
  // N87: the dispatch secret is referenced by a BUILD-SCOPED name, so this pod template
  // resolves its own build's secret even when it restarts inside another build's deploy
  // window (a stable name let a restarted old pod pick up the NEW build's secret and trust
  // its middleware verdict — see internal-secret.ts).
  const internalSecretEnv = renderInternalSecretEnv(
    releaseName,
    buildId,
    "            ",
    internalSecretRef,
  );
  // Gate the Valkey secret refs on `cacheEnabled` — when disabled, pin VALKEY_URL / VALKEY_AUTH /
  // VALKEY_CA_CERT to empty strings so an unprefixed `envFrom` source cannot accidentally attach a cache.
  // Go-only distroless pools have no Valkey client or Next cache handler, so omit Valkey env entirely.
  const valkeyEnv = isGoOnlyPool
    ? ""
    : cacheEnabled
      ? "\n" + renderValkeyEnv(releaseName, "            ", valkeySecretName)
      : `\n            - name: VALKEY_URL
              value: ""
            - name: VALKEY_AUTH
              value: ""
            - name: VALKEY_CA_CERT
              value: ""`;
  const deploymentIdEnv = deploymentId
    ? `\n            - name: NEXT_DEPLOYMENT_ID\n              value: ${escapeHelmActions(JSON.stringify(deploymentId))}`
    : envFrom?.length
      ? `\n            - name: NEXT_DEPLOYMENT_ID\n              value: ""`
      : "";
  const providerNameEnv = providerName
    ? `\n            - name: ADAPTER_K8S_PROVIDER_NAME\n              value: ${JSON.stringify(providerName)}`
    : envFrom?.length
      ? `\n            - name: ADAPTER_K8S_PROVIDER_NAME\n              value: ""`
      : "";

  const { userEnv, userEnvFrom } = renderUserEnvBlocks(env, envFrom);

  // N60. Literal quantities are validated here too: a `.Values`-sourced quantity is
  // already checked in values-yaml.ts, but a direct literal reaches the pod spec here.
  const valuesPath = (field: string) => `(index .Values.pools "${poolName}").resources.${field}`;
  const quantity = (literal: string | undefined, field: string, resource: string): string => {
    if (literal === undefined) return `{{ ${valuesPath(resource)} }}`;
    assertSafeQuantity(literal, `pool "${poolName}" ${field}`);
    return literal;
  };
  const cpuRequest = quantity(resources?.cpu, "resources.cpu", "requests.cpu");
  const memoryRequest = quantity(resources?.memory, "resources.memory", "requests.memory");
  // The CPU limit is the one optional line (config `cpuLimit: false`: no CFS throttling).
  // Three shapes: a literal `false` renders nothing, a literal quantity renders it, and the
  // values-driven default renders it only when values.yaml carries the key — values-yaml.ts
  // drops `limits.cpu` for `cpuLimit: false`. `{{- with … }}` / `{{- end }}` eat the newline
  // before each action, so the limits block has no blank line in either case.
  const cpuLimitLine =
    resources?.cpuLimit === false
      ? ""
      : resources?.cpuLimit !== undefined
        ? `\n              cpu: "${quantity(resources.cpuLimit, "resources.cpuLimit", "limits.cpu")}"`
        : `\n{{- with (index .Values.pools "${poolName}").resources.limits.cpu }}` +
          `\n              cpu: "{{ . }}"` +
          `\n{{- end }}`;
  const memoryLimit = quantity(resources?.memoryLimit, "resources.memoryLimit", "limits.memory");
  const goMemoryLimitEnv =
    isGoOnlyPool && env?.GOMEMLIMIT === undefined
      ? renderGoMemoryLimitEnv(valuesPath("limits.memory"), resources?.memoryLimit)
      : "";
  const ephemeralStorage = resources?.ephemeralStorage ?? EPHEMERAL_STORAGE_REQUEST;
  assertSafeQuantity(ephemeralStorage, `pool "${poolName}" resources.ephemeralStorage`);
  // N85: same sink class as the quantities above. Validate this bare YAML scalar at the
  // consumption point even when a direct caller supplies it.
  assertSafeProbePath(readinessPath, `pool "${poolName}" readinessPath`);

  // S7 (SECURITY). The digest can arrive two ways, and BOTH must be honored:
  //  - `imageDigest` at render time (a caller that already knows it), or
  //  - `pools.<pool>.image.digest` in VALUES, which is how the deploy CLI supplies it: the
  //    chart is generated by `next build`, which runs BEFORE `docker push`, so the digest
  //    simply does not exist at render time. Without this seam every pool shipped a MUTABLE
  //    tag with the deploy identity holding registry write access — and since that identity
  //    is assumable by anyone who can create a Pod in the namespace, and these pods carry
  //    INTERNAL_HEADER_SECRET in env, a retag turned pod-creation into dispatch-secret theft
  //    on the next restart or scale-up.
  const valuesDigest = `(index .Values.pools "${poolName}").image.digest`;
  const registryAndRepo = `{{ .Values.global.image.registry }}/{{ (index .Values.pools "${poolName}").image.repository }}`;
  const imageRef =
    image ??
    (imageDigest !== undefined
      ? `${registryAndRepo}@${imageDigest}`
      : `${registryAndRepo}{{ with ${valuesDigest} }}@{{ . }}{{ else }}:${imageTag}{{ end }}`);
  // An immutable reference can be cached forever; a mutable tag must be re-resolved on
  // every pod start or a scale-up silently serves a stale cached layer (N72). When the digest
  // comes from values the policy has to be decided by helm, for the same reason.
  const imagePullPolicy =
    imageDigest !== undefined || /@sha256:/.test(image ?? "")
      ? "IfNotPresent"
      : image !== undefined
        ? "Always"
        : `{{ with ${valuesDigest} }}IfNotPresent{{ else }}Always{{ end }}`;

  // N64. A new build used to omit `replicas` entirely, so the API server defaulted it to
  // 1 — while deploy goes to real trouble to render the PREVIOUS build at its live count.
  // A previous build sitting at 6 replicas under load therefore cut over to a single pod
  // with the HPA climbing from behind. Seed from the pool's HPA floor
  // (`.replicas.min`, the same value hpa.ts uses for `minReplicas`) so the new build
  // starts no smaller than the autoscaler's own minimum. NOTE: because the field is now
  // present, a `helm upgrade` that re-applies an UNCHANGED build id resets that
  // Deployment to the floor instead of leaving the HPA's current count alone — bounded to
  // "scaled down to minReplicas, then the HPA climbs back", which is strictly better than
  // the previous "every new build starts at 1".
  //
  // GitOps exception: under `cutover.mode: job` the field is NOT rendered. There the bundle
  // is re-applied by a reconciler for as long as it is the desired state, and a rendered
  // `replicas` is a value it keeps enforcing: a pool the HPA had scaled from 2 to 8 under
  // load was reset to 2 on every sync that corrects drift (Argo CD selfHeal, a Flux
  // Kustomization over the raw manifests, HelmRelease drift detection), killing six serving
  // pods each time. The HPA owns the count in that mode, exactly as it always has for the
  // routing tier. N64's guarantee does not depend on this line there: the cutover Job's
  // capacity gate refuses to cut over below the HPA floor or the outgoing build's count
  // (warmUpHpas), and the HPA raises a fresh Deployment from the API default of 1 to its
  // minReplicas without needing metrics.
  //
  // The `and .Values.cutover` guard is the same nil-guard renderKeepAtBirthAnnotations
  // needs; `{{-` on both actions eats the preceding newline, so neither arm leaves a blank
  // line under `spec:`.
  const replicaLine =
    replicas !== undefined
      ? `\n  replicas: ${replicas}`
      : `\n{{- if not (and .Values.cutover (eq .Values.cutover.mode "job")) }}` +
        `\n  replicas: {{ (index .Values.pools "${poolName}").replicas.min }}` +
        `\n{{- end }}`;

  // User labels are appended AFTER the adapter's labels and can never override them
  // (renderPodLabelEntries rejects every key the adapter selects on), so the selector and
  // the cutover's version patch keep matching exactly what they matched before.
  const goRuntimeLabel = isGoOnlyPool ? `\n        app.kubernetes.io/runtime: "go"` : "";
  const podLabels = `        app.kubernetes.io/name: "${releaseName}"
        app.kubernetes.io/component: "${poolName}"
        app.kubernetes.io/version: "${safeBuildId}"${goRuntimeLabel}${renderPodLabelEntries(userPodLabels, "        ")}`;
  // `kubectl logs|exec <pod>` with no `-c` lands on the app container, not on whichever
  // sidecar happens to be listed first — and without the "Defaulted container" notice.
  const podAnnotationsBlock = renderPodAnnotations(podAnnotations, "      ", {
    [DEFAULT_CONTAINER_ANNOTATION]: POOL_SERVER_CONTAINER_NAME,
  });
  const runtimeClassBlock = renderRuntimeClassName(runtimeClassName, "      ");
  const initContainersBlock = renderInitContainers(initContainers);
  const nodeSelector =
    `      # The adapter emits a single-platform image for this build. Pin scheduling to\n` +
    `      # the matching node architecture in mixed-architecture clusters.\n` +
    `      nodeSelector:\n` +
    `        kubernetes.io/arch: "${nodeArchitecture}"\n`;
  // Registry pull auth (config imagePullSecrets) — empty string when unconfigured, so
  // charts for public registries stay byte-identical to before the surface existed.
  const pullSecretsBlock = renderImagePullSecrets(pullSecrets, "      ");
  const middleCacheEnv = `${
    isGoOnlyPool
      ? ""
      : `
            - name: ADAPTER_K8S_MIDDLE_CACHE
              value: "${middleCache ? "1" : "0"}"`
  }
            - name: PORT
              value: "${middleCache || compression ? "3001" : "3000"}"
            - name: ADAPTER_K8S_LISTEN_HOST
              value: "${middleCache || compression ? "127.0.0.1" : ""}"`;
  const middleCacheContainer = middleCache
    ? `        - name: middle-cache
          image: "${imageRef}"
          imagePullPolicy: ${imagePullPolicy}
          command: ["/usr/local/bin/middle-cache"]
          env:
            - name: GOMEMLIMIT
              value: "192MiB"
            - name: MIDDLE_CACHE_LISTEN_ADDRESS
              value: "${compression ? "127.0.0.1:3002" : ":3000"}"
            # The pod's one drain number again: the middle cache sits in the request path in
            # front of the pool server, so a fixed shutdown timeout of its own either cut the
            # pool's drain short or overran the window (docker/middle-cache/main.go).
            - name: ${SHUTDOWN_GRACE_ENV_NAME}
              value: "${drainSeconds * 1000}"
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          ports:
            - containerPort: ${compression ? 3002 : 3000}
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep ${preStopSeconds}"]
          readinessProbe:
            httpGet:
              path: ${readinessPath}
              port: 3000
            periodSeconds: ${READINESS_PROBE_PERIOD_SECONDS}
            timeoutSeconds: 3
          resources:
            requests:
              cpu: "100m"
              memory: "128Mi"
            limits:
              cpu: "1"
              memory: "256Mi"
`
    : "";
  let compressionContainer = "";
  if (compression) {
    // Validate at the point of consumption (AGENTS.md): direct callers of renderDeployment
    // bypass validateConfig, and these quantities interpolate straight into the container spec.
    const {
      cpu: compCpuReq,
      memory: compMemReq,
      cpuLimit: compCpuLim,
      memoryLimit: compMemLim,
    } = resolveCompressionResources(compressionResources);
    const compCpuLimitLine = compCpuLim !== undefined ? `\n              cpu: "${compCpuLim}"` : "";
    // Keep serving during the load balancer's drain, then trigger Envoy's gradual listener drain
    // and poll active downstream connections/requests up to `drainSeconds` (wall-clock via bash
    // $SECONDS) so idle pods exit quickly instead of sleeping the entire drain budget.
    // Safety properties:
    //  - Unreachable admin falls back to sleeping the full `drainSeconds` (never breaks early).
    //  - `read -t 2` bounds a hung admin so kubelet never SIGKILLs mid-poll.
    //  - Two consecutive zero samples (`z >= 2`) are required before exiting early while the
    //    graceful listener is still open.
    //  - Trailing TERMINAL_FLUSH_CUSHION_SECONDS always runs so the pool server's final SSE/WS
    //    close frames flush before Envoy receives SIGTERM.
    const compressionPreStopScript =
      `sleep ${preStopSeconds}; ` +
      `printf 'POST /drain_listeners?graceful HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\nContent-Length: 0\\r\\n\\r\\n' > /dev/tcp/127.0.0.1/9901 2>/dev/null || true; ` +
      `end=$((SECONDS+${drainSeconds})); z=0; ` +
      `while [ "$SECONDS" -lt "$end" ]; do ` +
      `if exec 3<>/dev/tcp/127.0.0.1/9901 2>/dev/null; then ` +
      `printf 'GET /stats?filter=^http\\\\.compression\\\\.downstream_(cx|rq)_active$ HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n' >&3 2>/dev/null || true; ` +
      `out=""; IFS= read -t 2 -r -d "" out <&3 || true; exec 3<&- 3>&-; ` +
      `if [[ "$out" =~ downstream_cx_active:\\ 0($|[[:space:]]) && "$out" =~ downstream_rq_active:\\ 0($|[[:space:]]) ]]; then ` +
      `z=$((z+1)); [ "$z" -ge 2 ] && break; ` +
      `else z=0; fi; ` +
      `else z=0; fi; ` +
      `[ "$SECONDS" -lt "$end" ] && sleep 1; done; ` +
      `sleep ${TERMINAL_FLUSH_CUSHION_SECONDS}`;
    compressionContainer = `        - name: compression
          image: "${COMPRESSION_ENVOY_IMAGE}"
          imagePullPolicy: IfNotPresent
          command: ["/usr/local/bin/envoy"]
          args:
            - --config-yaml
            - ${JSON.stringify(JSON.stringify(compressionProxyConfig(middleCache ? 3002 : 3001)))}
            - --concurrency
            - "2"
            # The pod's one drain number (rollout-profile.ts applicationDrainSeconds): the
            # maximum seconds the preStop below keeps Envoy up after it starts draining. A fixed
            # 60 here outlived a shorter window, so SIGTERM ended Envoy before the gradual
            # drain had ramped far enough to have closed its connections.
            - --drain-time-s
            - "${drainSeconds}"
            - --drain-strategy
            - gradual
            - --log-level
            - warn
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          ports:
            - containerPort: 3000
          lifecycle:
            preStop:
              exec:
                # Keep serving during the load balancer's drain, then drain existing connections alongside Node.
                # Exits early after two consecutive samples with 0 active downstream connections/requests,
                # capped at drainSeconds (falls back to the full budget when the admin port is unreachable),
                # followed by TERMINAL_FLUSH_CUSHION_SECONDS so the pool server's final SSE/WebSocket close
                # frames flush before Envoy receives SIGTERM.
                command: ["/bin/bash", "-c", ${JSON.stringify(compressionPreStopScript)}]
          readinessProbe:
            httpGet:
              path: ${readinessPath}
              port: 3000
            periodSeconds: ${READINESS_PROBE_PERIOD_SECONDS}
            timeoutSeconds: 3
          resources:
            requests:
              cpu: "${compCpuReq}"
              memory: "${compMemReq}"
            limits:${compCpuLimitLine}
              memory: "${compMemLim}"
`;
  }

  const containerPreStop = isGoOnlyPool
    ? `              # Distroless Go-only pool image carries no shell; invoke go-front's
              # built-in --sleep flag so the pod stays alive while the load balancer drains.
              exec:
                command: ["/usr/local/bin/go-front", "--sleep", "${preStopSeconds}"]`
    : `              # N63. Google, "Troubleshoot load balancing in GKE": "Apply a preStop hook
              # that will ensure the Pod is alive for 120 seconds longer while the Pod's
              # endpoint is drained in the load balancer." Without it the pool closes its
              # listener the moment SIGTERM lands and in-flight requests the GFE is still
              # routing here become 502s (and requests to the deleted endpoint, 503s).
              # The sleep is the target's rollout profile: 120s behind a GKE NEG, far
              # shorter where the proxy follows EndpointSlices.
              exec:
                command: ["/bin/sh", "-c", "sleep ${preStopSeconds}"]`;
  const coreEnv = isGoOnlyPool
    ? `            - name: CONFIG_DIR
              value: "/app/config"
            - name: ADAPTER_K8S_TRUST_FORWARDED_HOST
              value: "${trustForwardedHost ? "1" : "0"}"
            - name: NEXT_BUILD_ID
              value: "${buildId}"
            - name: POOL_NAME
              value: "${poolName}"
            # go-front derives the sibling fallback Node pool Service name from RELEASE_NAME.
            - name: RELEASE_NAME
              value: "${releaseName}"\n`
    : `            - name: NODE_ENV
              value: production
            - name: CONFIG_DIR
              value: "/app/config"
            - name: TRUST_INTERNAL_HEADERS
              value: "0"
            - name: ADAPTER_K8S_TRUST_FORWARDED_HOST
              value: "${trustForwardedHost ? "1" : "0"}"
            - name: __NEXT_PRIVATE_ORIGIN
              value: ""
            - name: __NEXT_PREVIEW_MODE_ID
              value: ""
            - name: __NEXT_PREVIEW_MODE_SIGNING_KEY
              value: ""
            - name: __NEXT_PREVIEW_MODE_ENCRYPTION_KEY
              value: ""
            - name: NEXT_ENABLE_ADAPTER
              value: "0"
            - name: ADAPTER_K8S_DEBUG_ACTIONS
              value: "0"
            - name: NEXT_BUILD_ID
              value: "${buildId}"
            - name: POOL_NAME
              value: "${poolName}"
            # The pool server derives cross-pool proxy target names from
            # RELEASE_NAME; without it proxyToPool defaults to "nextjs" and
            # can't reach sibling pools in any release not named that.
            - name: RELEASE_NAME
              value: "${releaseName}"
${
  retention
    ? retentionEnv
    : `            - name: ADAPTER_K8S_RETENTION_FILE
              value: ""\n`
}`;
  const nextCacheVolumeMount = isGoOnlyPool
    ? ""
    : `
            # Without the shared Valkey incremental handler wired (cache disabled, or an
            # edge-middleware app), Next falls back to its FILESYSTEM incremental cache at
            # <distDir>/cache — which must exist writable or renders fail with EROFS. Per-pod
            # and ephemeral: correct (if unshared) degradation, never durable state. It
            # grows without bound in that fallback, hence the sizeLimit below.
            - name: next-cache
              mountPath: ${JSON.stringify(cacheMountPath)}`;
  const nextCacheVolume = isGoOnlyPool
    ? ""
    : `
        - name: next-cache
          emptyDir:
            sizeLimit: ${NEXT_CACHE_SIZE_LIMIT}`;

  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  # GitOps PR2 keep-at-birth (§4.2): under cutover.mode: job every PER-BUILD resource
  # protects itself from the sync that applies the NEXT bundle — without these the
  # reconciler prunes the SERVING build's Deployment before the cutover Job ever runs
  # (zero endpoints at sync time). The cutover Job owns GC, exactly as deploy E5/E6 do.
${renderKeepAtBirthAnnotations("  ")}  labels:
    ${ADAPTER_RELEASE_LABEL}: "${releaseName}"
    app.kubernetes.io/name: "${releaseName}"
    # N61: QUOTED. A pool named "on"/"no"/"y"/"off"/"true"/"123" renders a YAML boolean or
    # int here; \`helm template\` accepts it (exit 0) and the apiserver then rejects the
    # whole chart — "json: cannot unmarshal bool into Go struct field
    # ObjectMeta.metadata.labels of type string" (sigs.k8s.io/yaml -> go-yaml v2, which
    # implements YAML 1.1 booleans). buildId was already quoted in this block; the pool
    # name was the one value that wasn't.
    app.kubernetes.io/component: "${poolName}"
    app.kubernetes.io/version: "${safeBuildId}"
spec:${replicaLine}
  # N63. The other half of the 502/503 fix: a pool Deployment DOES get rolled by an
  # image/pod-template change. With the default
  # RollingUpdate 25%/25% the pool can dip BELOW its live replica count while the active
  # Service still selects it. maxUnavailable: 0 + maxSurge: 1 never dips, and
  # minReadySeconds gives the GFE time to health-check each new pod into the NEG before the
  # next one is replaced — the same shape the routing tier already used.
  #
  # A2: this shape is also what makes an IN-PLACE rollout serial (minReadySeconds below +
  # terminationGracePeriodSeconds per surge step, times the replica count — see
  # deriveRolloutWaitBudget). A2-repair: that derivation is NOT this template's rollout wait.
  # A pool Deployment carries the build id in its name, and an identical build id is refused
  # before helm runs (assertBuildIdChangedSinceServing), so the cutover only ever CREATES these
  # objects: their pods come up in parallel and pay no preStop. The shape above still matters
  # for the rollouts nothing here controls — an HPA resize, a node drain, a kubectl edit.
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  minReadySeconds: ${rollout.minReadySeconds}
  selector:
    matchLabels:
      app.kubernetes.io/name: "${releaseName}"
      app.kubernetes.io/component: "${poolName}"
      app.kubernetes.io/version: "${safeBuildId}"
  template:
    metadata:
${podAnnotationsBlock}      labels:
${podLabels}
    spec:
      # The pool server never calls the Kubernetes API — don't mount a SA token.
      automountServiceAccountToken: false
${runtimeClassBlock}${pullSecretsBlock}${nodeSelector}      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      # N63: keep the pod alive while the load balancer stops sending it traffic (preStop
      # below), then allow the drain to finish before SIGKILL. The numbers are the
      # target's rollout profile (120s/210s behind a GKE NEG; see rollout-profile.ts).
      terminationGracePeriodSeconds: ${rollout.terminationGracePeriodSeconds}
      # N65: spread a build's replicas across nodes (and across zones when zone labels are
      # guaranteed or opted in). Both use ScheduleAnyway (not DoNotSchedule) so a small cluster
      # never fails to schedule. Zone spread is omitted unless enabled because kube-scheduler's
      # PodTopologySpread ignores nodes lacking ANY constraint key, which would otherwise turn
      # off hostname spread on unlabeled clusters (k3d, kind, bare metal).
      topologySpreadConstraints:${
        zoneSpread
          ? `
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: "${releaseName}"
              app.kubernetes.io/component: "${poolName}"
              app.kubernetes.io/version: "${safeBuildId}"`
          : ""
      }
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: "${releaseName}"
              app.kubernetes.io/component: "${poolName}"
              app.kubernetes.io/version: "${safeBuildId}"
${initContainersBlock}      containers:
        - name: ${POOL_SERVER_CONTAINER_NAME}
          image: "${imageRef}"
          imagePullPolicy: ${imagePullPolicy}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          lifecycle:
            preStop:
${containerPreStop}
          ports:
            - containerPort: ${middleCache || compression ? 3001 : 3000}
          env:${userEnv}
${coreEnv}${internalSecretEnv}${valkeyEnv}${deploymentIdEnv}${providerNameEnv}${middleCacheEnv}${shutdownGraceEnv}${goMemoryLimitEnv}${userEnvFrom}
          volumeMounts:
${retention ? retentionMount : ""}            # readOnlyRootFilesystem makes / read-only; Next still needs a writable
            # scratch dir, so /tmp is an emptyDir. NOT in-memory: a bare \`emptyDir: {}\`
            # is backed by the NODE's disk (an in-memory one needs \`medium: Memory\`,
            # which would charge the pages to the container's memory limit) — the comment
            # here claimed otherwise for a long time. Both volumes carry a sizeLimit so
            # unbounded growth is an eviction with a reason, not a mystery.
            - name: tmp
              mountPath: /tmp${nextCacheVolumeMount}
          # N71. Probe timings are explicit, not inherited. The HTTP listener only comes up
          # at the END of startPoolServer (after .env loading and awaited instrumentation
          # registration), so everything before listen() is connection-refused: with the
          # old \`initialDelaySeconds: 10\` + default period 10 + default failureThreshold 3,
          # a slow-booting pool was restarted at ~30 s, forever. A startupProbe suspends
          # liveness until the pod answers once (30 * 5 s = 150 s of boot budget), and
          # timeoutSeconds is raised off the default 1 s, which failed any probe issued
          # while the event loop was blocked by module loading or a heavy render.
          startupProbe:
            httpGet:
              path: /healthz
              port: 3000
            periodSeconds: ${STARTUP_PROBE_PERIOD_SECONDS}
            timeoutSeconds: 3
            failureThreshold: ${STARTUP_PROBE_FAILURE_THRESHOLD}
          readinessProbe:
            httpGet:
              path: ${readinessPath}
              port: 3000
            periodSeconds: ${READINESS_PROBE_PERIOD_SECONDS}
            timeoutSeconds: 3
            failureThreshold: ${READINESS_PROBE_FAILURE_THRESHOLD}
          livenessProbe:
            httpGet:
              path: /healthz
              port: 3000
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 3
          resources:
            requests:
              cpu: "${cpuRequest}"
              memory: "${memoryRequest}"
              # Explicit so the emptyDir sizeLimits above are charged against a number the
              # operator chose rather than a platform default (Autopilot otherwise applies
              # its own and evicts silently once it is exceeded).
              ephemeral-storage: "${ephemeralStorage}"
            limits:${cpuLimitLine}
              memory: "${memoryLimit}"
${middleCacheContainer}${compressionContainer}      volumes:
${retention ? retentionVolume(releaseName) : ""}        - name: tmp
          emptyDir:
            sizeLimit: ${TMP_SIZE_LIMIT}${nextCacheVolume}
`;
}

// N72. `sha256:` + 64 lowercase hex — the only digest form Kubernetes/OCI accepts here,
// and the only one that can be spliced into an image reference without escaping.
const IMAGE_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

export function assertSafeImageDigest(digest: string): void {
  if (!IMAGE_DIGEST_RE.test(digest)) {
    throw new Error(
      `Invalid image digest "${digest}": must match ${IMAGE_DIGEST_RE} ` +
        `(e.g. "sha256:" followed by 64 lowercase hex characters).`,
    );
  }
}
