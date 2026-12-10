import { retentionEnv, retentionMount, retentionVolume } from "./retention.js";
import {
  sanitizeK8sName,
  assertSafeBuildId,
  assertSafeImageRegistry,
  assertSafeImageRepository,
  assertSafeQuantity,
  assertSafeReleaseName,
  assertSafeTelemetryProviderName,
  assertSafeTrustForwardedHost,
  UNCONFIGURED_IMAGE_REGISTRY,
  routingManifestSnapshotName as routingManifestSnapshotNameFor,
  renderImagePullSecrets,
  renderUserEnvBlocks,
  escapeHelmActions,
} from "./utils.js";
import type { EnvValue, EnvFromSource } from "../../types.js";
import {
  assertSafeImageDigest,
  READINESS_PROBE_FAILURE_THRESHOLD,
  READINESS_PROBE_PERIOD_SECONDS,
  STARTUP_PROBE_FAILURE_THRESHOLD,
  STARTUP_PROBE_PERIOD_SECONDS,
} from "./deployment.js";
import {
  renderPodAnnotations,
  renderPodLabelEntries,
  renderRuntimeClassName,
} from "./pod-customization.js";
import {
  assertSafeRolloutProfile,
  GKE_NEG_ROLLOUT_PROFILE,
  type RolloutProfile,
} from "./rollout-profile.js";
import { renderInternalSecretEnv } from "./internal-secret.js";
import type { TargetArchitecture } from "../../target-platform.js";

export interface RoutingServiceResources {
  cpu?: string;
  memory?: string;
  /** A quantity, or `false` to render no CPU limit (see PoolConfig.resources). */
  cpuLimit?: string | false;
  memoryLimit?: string;
}

/**
 * N70. Routing-tier defaults, sized for the cluster type this adapter actually creates.
 *
 * The old comment claimed "a full core of burst headroom" (250m request / 1000m limit).
 * That is false on the default cluster type: `init` defaults `autopilot = true`, and per
 * "Resource requests in Autopilot"
 * (https://docs.cloud.google.com/kubernetes-engine/docs/concepts/autopilot-resource-requests)
 * on a cluster that does not support bursting "GKE sets the `limits` equal to the
 * `requests`" — so the REQUEST is the ceiling and the headroom does not exist. A
 * CPU-bound, single-threaded ext_proc server pinned at 250m under load blows past its 4 s
 * handler budget / the 5 s GCP callout deadline, and the callout policy is fail-CLOSED
 * whenever the app has middleware, i.e. 500s rather than degradation.
 *
 * Same page: the minimum memory request on a general-purpose Autopilot cluster without
 * bursting is 512 MiB, so the old 256Mi was silently rewritten and the HPA's 70% CPU
 * target was computed against a request the operator never chose. The memory:CPU ratio
 * must also stay between 1:1 and 1:6.5 (GiB per vCPU): 500m + 512Mi sits exactly at 1:1.
 *
 * Requests are therefore EQUAL to limits by default, which makes the emitted spec mean
 * the same thing on Autopilot and on Standard. An operator who wants burst on a Standard
 * cluster sets `routingService.resources.cpuLimit` explicitly.
 */
export const DEFAULT_ROUTING_RESOURCES = {
  cpu: "500m",
  memory: "512Mi",
} as const;

const MEMORY_QUANTITY_MULTIPLIERS: Readonly<Record<string, number>> = {
  "": 1,
  m: 1e-3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5,
  Ei: 1024 ** 6,
};

/**
 * R2-3: an explicit V8 old-space ceiling (`--max-old-space-size`, MiB) derived from the routing
 * pod's memory limit.
 *
 * What keeps the pod alive under arrival bursts is the in-flight cap
 * (`ROUTING_MAX_IN_FLIGHT_REQUESTS`): measured in a 512Mi cgroup with 4×1024 parked streams, peak
 * memory was ~290 MiB with or without this flag. Node 24 already sizes the heap from the
 * container limit (~50%: 259 MiB at 512Mi), so this flag does not force earlier GC — it RAISES
 * that default to an explicit, measured-safe ceiling that still leaves room for non-heap memory.
 * With the cap disabled, the default ceiling was the one that ran out (V8 heap OOM); 320 MiB
 * survived at a 350 MiB cgroup peak.
 *
 * Sizing:
 *  - >= 512 MiB: leave at least 192 MiB or 25% of the limit for non-old-space RSS (V8 binary,
 *    code/new space, nghttp2 session buffers, OpenSSL TLS buffers, ArrayBuffers):
 *    `512Mi → 320`, `768Mi → 576`, `1Gi → 768`, `2Gi → 1536`.
 *  - 64..511 MiB: 62.5% of the limit (e.g. `256Mi → 160`).
 *  - < 64 MiB or unparseable: omit (`undefined`).
 */
export function deriveRoutingMaxOldSpaceSizeMb(memoryLimit: string): number | undefined {
  const match = /^([0-9]+(?:\.[0-9]+)?)(m|[KMGTPE]i?)?$/.exec(memoryLimit);
  if (!match) return undefined;
  const mult = MEMORY_QUANTITY_MULTIPLIERS[match[2] ?? ""];
  if (mult === undefined) return undefined;
  const limitMiB = (Number(match[1]) * mult) / (1024 * 1024);
  if (!Number.isFinite(limitMiB) || limitMiB < 64) return undefined;
  if (limitMiB >= 512) {
    return Math.min(Math.floor(limitMiB * 0.75), Math.floor(limitMiB - 192));
  }
  return Math.floor(limitMiB * 0.625);
}

// Any operator heap sizing flag. V8 treats `-` and `_` in flag names as the same character, so
// `--max_old_space_size` is the same flag; Node's `--max-old-space-size-percentage` sizes the same
// space from the limit. Missing either emitted a second heap flag next to the user's (harmless —
// the user's came last and won — but not what the docs promise).
const HAS_HEAP_SIZE_FLAG_RE = /(?:^|\s)--max[-_]old[-_]space[-_]size(?:[-_]percentage)?(?:=|\s|$)/;

/**
 * Whether an `envFrom` source can put NODE_OPTIONS into the container. Kubernetes gives an explicit
 * `env` entry precedence over every `envFrom` key, so deriving one here would silently drop an
 * operator's NODE_OPTIONS from a ConfigMap/Secret (`--require ./otel.js`, their own heap size).
 * A source supplies `prefix + key`, so only an unprefixed source or one whose prefix starts
 * NODE_OPTIONS can; app-prefixed sources (the documented convention) cannot.
 */
function envFromMaySupplyNodeOptions(envFrom: readonly EnvFromSource[] | undefined): boolean {
  return (envFrom ?? []).some((source) => "NODE_OPTIONS".startsWith(source.prefix ?? ""));
}

export function renderRoutingServiceDeployment({
  releaseName,
  buildId,
  imageRegistry,
  imageRepository,
  resources,
  failOpen,
  requestTimeoutMs,
  imageDigest,
  transport = "tls",
  env,
  envFrom,
  deploymentId,
  retention = false,
  trustForwardedHost = false,
  providerName,
  nodeArchitecture = "amd64",
  pullSecrets,
  rollout = GKE_NEG_ROLLOUT_PROFILE,
  podAnnotations,
  podLabels,
  runtimeClassName,
  zoneSpread = false,
  onNotice,
}: {
  releaseName: string;
  buildId: string;
  imageRegistry: string;
  /**
   * OCI repository path appended to `imageRegistry` for the routing service image. Defaults
   * to `${releaseName}-routing-service` so releases sharing a registry do not collide.
   */
  imageRepository?: string;
  resources?: RoutingServiceResources;
  /**
   * S26. ext_proc listener transport. GKE's callout arrives from Google's frontend over TLS;
   * an in-cluster Envoy Gateway dials plain h2c unless a BackendTLSPolicy says otherwise.
   * Stated explicitly because a mismatch is invisible: the health server stays green on :8081
   * while every callout fails. TLS file paths are configured only for TLS transport.
   */
  transport?: "tls" | "h2c";
  /** GCP callout-failure policy mirrored to the server: false = fail-closed (500). */
  failOpen?: boolean;
  requestTimeoutMs?: number;
  /** N72. Immutable digest for the routing image; see renderDeployment's `imageDigest`. */
  imageDigest?: string;
  /** User-supplied runtime environment (top-level config; NODE middleware reads it here). */
  env?: Record<string, EnvValue>;
  envFrom?: EnvFromSource[];
  /** next.config `deploymentId` — see renderDeployment; node middleware runs here. */
  deploymentId?: string;
  retention?: boolean;
  /** Opt in to trusting an upstream proxy/CDN's `x-forwarded-host` header. Defaults to false. */
  trustForwardedHost?: boolean;
  /** Routing target component stamped onto adapter-owned OTEL signals. */
  providerName?: string;
  nodeArchitecture?: TargetArchitecture;
  /** `imagePullSecrets` names — see renderDeployment's `pullSecrets` (same pattern). */
  pullSecrets?: string[];
  /** Resolved drain/rollout timings — see renderDeployment's `rollout`. */
  rollout?: RolloutProfile;
  /**
   * Operator pod-template additions — see renderDeployment. Middleware (tenant code) runs in
   * this container, so a RuntimeClass chosen to sandbox the app has to cover it as well.
   * Init containers are pool-only: this tier has nothing to bootstrap.
   */
  podAnnotations?: Record<string, string>;
  podLabels?: Record<string, string>;
  runtimeClassName?: string;
  /**
   * Add a soft `topology.kubernetes.io/zone` spread constraint ahead of hostname spread.
   * Defaults to false so generic/unlabeled clusters keep hostname spread (N65) active.
   */
  zoneSpread?: boolean;
  /** Build-time notices about choices the render made for the operator (helm.ts logs them). */
  onNotice?: (message: string) => void;
}): string {
  // Sanitize at the point of consumption (AGENTS.md) — this template splices all three
  // into resource names, a quoted image reference, and `value: "…"` env scalars.
  assertSafeReleaseName(releaseName);
  assertSafeBuildId(buildId);
  if (typeof zoneSpread !== "boolean") {
    throw new Error(`Invalid topology.zoneSpread: expected boolean, got ${typeof zoneSpread}`);
  }
  // See UNCONFIGURED_IMAGE_REGISTRY — adapter.ts's own "not configured yet" literal, which
  // deploy replaces via `--set`; exempted by identity so the guard stays strict otherwise.
  if (imageRegistry !== UNCONFIGURED_IMAGE_REGISTRY) assertSafeImageRegistry(imageRegistry);
  if (imageDigest !== undefined) assertSafeImageDigest(imageDigest);
  if (providerName !== undefined) assertSafeTelemetryProviderName(providerName);
  assertSafeTrustForwardedHost(trustForwardedHost);
  // Same consumption-point check as the pool template: these integers reach an inline
  // `node -e` script, an env value and bare YAML scalars below.
  assertSafeRolloutProfile(rollout);
  const preStopMs = rollout.preStopDrainSeconds * 1000;

  const safeBuildId = sanitizeK8sName(buildId);
  const cpuReq = resources?.cpu ?? DEFAULT_ROUTING_RESOURCES.cpu;
  const memReq = resources?.memory ?? DEFAULT_ROUTING_RESOURCES.memory;
  // Default the limits to the requests (see DEFAULT_ROUTING_RESOURCES): an operator who
  // overrides only `cpu` still gets a spec whose meaning does not change with the cluster's
  // bursting support.
  // `cpuLimit: false` omits the limit: this tier is single-threaded with a 4s handler budget
  // behind a fail-closed callout, so CFS throttling there turns a burst into 500s. Strictly
  // `=== false`; the default stays "equal to the request" for the Autopilot reason above.
  const cpuLim = resources?.cpuLimit === false ? undefined : (resources?.cpuLimit ?? cpuReq);
  const memLim = resources?.memoryLimit ?? memReq;
  // N60 (SECURITY). These four are interpolated UNQUOTED below, so they needed no
  // quote-escaping to break out at all: `cpu: "250m\n              INJECTED: yes"`
  // injected a sibling key into the container's `resources` on the first try, and the
  // values.yaml sink next door reached `hostNetwork: true` on the pod. Nothing validated
  // them — not validateConfig, not this template.
  assertSafeQuantity(cpuReq, "routingService.resources.cpu");
  assertSafeQuantity(memReq, "routingService.resources.memory");
  if (cpuLim !== undefined) assertSafeQuantity(cpuLim, "routingService.resources.cpuLimit");
  const cpuLimitLine = cpuLim !== undefined ? `\n              cpu: "${cpuLim}"` : "";
  assertSafeQuantity(memLim, "routingService.resources.memoryLimit");
  if (requestTimeoutMs !== undefined && !Number.isInteger(requestTimeoutMs)) {
    throw new Error(
      `Invalid routingService.requestTimeoutMs ${JSON.stringify(requestTimeoutMs)}: expected ` +
        `an integer number of milliseconds (it is interpolated into a pod env value).`,
    );
  }

  // S7: same values seam as the pool Deployment — the digest is only knowable after push.
  const resolvedImageRepo = imageRepository ?? `${releaseName}-routing-service`;
  assertSafeImageRepository(resolvedImageRepo, "routingService imageRepository");
  const imageRef =
    imageDigest !== undefined
      ? `{{ .Values.global.image.registry }}/${resolvedImageRepo}@${imageDigest}`
      : `{{ .Values.global.image.registry }}/${resolvedImageRepo}{{ with .Values.routingService.image.digest }}@{{ . }}{{ else }}:${buildId}{{ end }}`;
  const imagePullPolicy =
    imageDigest !== undefined
      ? "IfNotPresent"
      : `{{ with .Values.routingService.image.digest }}IfNotPresent{{ else }}Always{{ end }}`;

  // N87: build-scoped secret name (see internal-secret.ts). The routing tier is a single
  // in-place Deployment, so this moves with the image on every deploy — and rollback patches
  // it back alongside NEXT_BUILD_ID, or the reverted edge would present the rolled-away-from
  // build's secret to the rolled-back pools.
  const internalSecretEnv = renderInternalSecretEnv(releaseName, buildId, "            ");
  // Same env blocks as the pool template (see renderUserEnvBlocks): NODE-runtime middleware
  // executes in THIS container and reads process.env at request time.
  // R2-3: an explicit heap ceiling via NODE_OPTIONS, derived from the pod's memory limit (see
  // deriveRoutingMaxOldSpaceSizeMb — it raises Node's cgroup-derived default; the in-flight cap is
  // what bounds memory). Exactly one NODE_OPTIONS entry is ever rendered:
  //  - user string without a heap flag: merged into the derived entry (the user's own entry is
  //    dropped from the user env block, so user-env-first ordering cannot shadow either side);
  //  - user string WITH a heap flag, or a Secret/ConfigMap ref: rendered as the user's, no derived;
  //  - no user value, but an envFrom source may supply NODE_OPTIONS: nothing derived, so the
  //    operator's ConfigMap/Secret value is not overridden by an explicit env entry;
  //  - otherwise: the derived flag alone.
  const maxOldSpaceMb = deriveRoutingMaxOldSpaceSizeMb(memLim);
  const userNodeOptions = env?.NODE_OPTIONS;
  let effectiveEnv = env;
  let nodeOptionsEnv = "";
  if (maxOldSpaceMb !== undefined) {
    if (userNodeOptions === undefined) {
      if (!envFromMaySupplyNodeOptions(envFrom)) {
        nodeOptionsEnv = `\n            - name: NODE_OPTIONS\n              value: "--max-old-space-size=${maxOldSpaceMb}"`;
      } else {
        // The safe direction (an operator's NODE_OPTIONS from that source is never overridden),
        // but it is also what happens for the common unprefixed Secret that holds no
        // NODE_OPTIONS at all, so say it at build time.
        const sources = (envFrom ?? [])
          .filter((source) => "NODE_OPTIONS".startsWith(source.prefix ?? ""))
          .map((source) =>
            "secret" in source ? `Secret "${source.secret}"` : `ConfigMap "${source.configMap}"`,
          );
        onNotice?.(
          `[adapter-k8s] routing-service: envFrom ${sources.join(", ")} has no prefix that rules ` +
            `out NODE_OPTIONS, so the derived heap ceiling (--max-old-space-size=${maxOldSpaceMb}) ` +
            `is not set and Node's default sizing applies. Give the source an app prefix (e.g. ` +
            `prefix: "APP_") to keep the ceiling, or set env.NODE_OPTIONS explicitly.`,
        );
      }
    } else if (
      typeof userNodeOptions === "string" &&
      !HAS_HEAP_SIZE_FLAG_RE.test(userNodeOptions)
    ) {
      const { NODE_OPTIONS: _omit, ...restEnv } = env!;
      effectiveEnv = restEnv;
      const trimmed = userNodeOptions.trim();
      const merged = trimmed
        ? `--max-old-space-size=${maxOldSpaceMb} ${trimmed}`
        : `--max-old-space-size=${maxOldSpaceMb}`;
      nodeOptionsEnv = `\n            - name: NODE_OPTIONS\n              value: ${escapeHelmActions(JSON.stringify(merged))}`;
    }
  }
  const { userEnv, userEnvFrom } = renderUserEnvBlocks(effectiveEnv, envFrom);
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
  const tlsIdentityEnv =
    transport === "tls"
      ? `\n            - name: TLS_CERT_FILE\n              value: /tmp/tls/tls-cert.pem\n            - name: TLS_KEY_FILE\n              value: /tmp/tls/tls-key.pem`
      : "";
  // Registry pull auth (config imagePullSecrets) — "" when unconfigured (byte-identical
  // charts for public registries). Same baked pattern as renderDeployment.
  const pullSecretsBlock = renderImagePullSecrets(pullSecrets, "      ");
  const podAnnotationsBlock = renderPodAnnotations(podAnnotations, "      ");
  const userPodLabels = renderPodLabelEntries(podLabels, "        ");
  const runtimeClassBlock = renderRuntimeClassName(runtimeClassName, "      ");
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${releaseName}-routing-service
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: routing-service
spec:
  # Zero-downtime rollout behind a standalone NEG. The routing service is the ext_proc
  # backend; when it rolls to a new build image, old pods must not drain from the NEG
  # before new pods are health-checked into it by the GCP load balancer — otherwise the
  # fail-closed callout 500s for the sync window (observed ~90s on a redeploy). Never drop
  # below desired replicas, and count a new pod as "available" only after it has been Ready
  # long enough for the LB backend health check to pass. Behind Envoy Gateway the same
  # shape holds with the shorter timings of that target's rollout profile.
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  # A2: shared with the pool template, and the cutover's derived rollout wait (gates.ts
  # deriveRolloutWaitBudget) is derived from it — plus terminationGracePeriodSeconds below —
  # per replica. This is the one Deployment helm patches IN PLACE on every build, so it is the
  # only one that actually pays the serial preStop cost, and D2 (waitRoutingRollout) is the
  # only consumer of that derivation. A2-repair: D2 reads THIS Deployment's own spec.replicas
  # to feed it. It shipped fed from max(previousReplicasByPool), i.e. the POOL tier's count —
  # this tier is scaled by its own HPA (routing-service-hpa.ts, min 2 / max 10 by default) and
  # the two numbers are unrelated.
  minReadySeconds: ${rollout.minReadySeconds}
  selector:
    matchLabels:
      app.kubernetes.io/name: "${releaseName}"
      app.kubernetes.io/component: routing-service
  template:
    metadata:
${podAnnotationsBlock}      labels:
        app.kubernetes.io/name: "${releaseName}"
        app.kubernetes.io/component: routing-service
        app.kubernetes.io/version: "${safeBuildId}"${userPodLabels}
    spec:
      # The routing service never calls the Kubernetes API — don't mount a SA token.
      automountServiceAccountToken: false
${runtimeClassBlock}${pullSecretsBlock}      nodeSelector:
        kubernetes.io/arch: "${nodeArchitecture}"
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      # Withdraw readiness at the START of preStop, then keep serving while the LB
      # removes this endpoint. The hook also works with retained older images: their
      # health server returns 404 for /drain, leaving the original sleep in effect.
      terminationGracePeriodSeconds: ${rollout.terminationGracePeriodSeconds}
      # N65. The tier defaults to 2 replicas that the scheduler is free to co-locate, and
      # the callout is fail-CLOSED whenever the app has middleware — losing both replicas
      # is a total 500, not degraded service. Soft (ScheduleAnyway) so a small cluster
      # never fails to schedule. Zone spread is emitted only when zone labels are guaranteed
      # (GKE) or explicitly opted in, because kube-scheduler ignores nodes missing ANY key.
      topologySpreadConstraints:${
        zoneSpread
          ? `
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: "${releaseName}"
              app.kubernetes.io/component: routing-service`
          : ""
      }
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: "${releaseName}"
              app.kubernetes.io/component: routing-service
      containers:
        - name: routing-service
          image: "${imageRef}"
          imagePullPolicy: ${imagePullPolicy}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          lifecycle:
            preStop:
              exec:
                command:
                  - node
                  - -e
                  - >-
                    const start = Date.now();
                    fetch('http://127.0.0.1:8081/drain', {method: 'POST', signal: AbortSignal.timeout(2000)})
                    .catch(error => console.error('Readiness withdrawal failed:', error.message))
                    .finally(() => setTimeout(() => {}, Math.max(0, ${preStopMs} - (Date.now() - start))));
          ports:
            - containerPort: 8443
              name: grpc
            - containerPort: 8081
              name: health
          env:${userEnv}
            - name: NODE_ENV
              value: production${nodeOptionsEnv}
            - name: NEXT_BUILD_ID
              value: "${buildId}"
            - name: PORT
              value: "8443"
            - name: HEALTH_PORT
              value: "8081"
            - name: ROUTING_TRANSPORT
              value: "${transport}"${tlsIdentityEnv}
            - name: ROUTING_FAIL_OPEN
              value: "${failOpen === false ? "false" : "true"}"
            - name: ROUTING_DRAIN_DELAY_MS
              value: "${preStopMs}"
            - name: ROUTING_REQUEST_TIMEOUT_MS
              value: "${requestTimeoutMs ?? 4000}"
            - name: CONFIG_DIR
              value: /config
            - name: ADAPTER_K8S_LISTEN_HOST
              value: "0.0.0.0"
            - name: ADAPTER_K8S_ROUTING_INSECURE_PLAINTEXT
              value: "0"
            - name: ADAPTER_K8S_TRUST_FORWARDED_HOST
              value: "${trustForwardedHost ? "1" : "0"}"
            - name: BAKED_CONFIG_DIR
              value: /app/config
            # The per-replica TLS cert generated at container start needs the release
            # name + namespace to build its CN/SAN (cert lands in /tmp/tls).
            - name: RELEASE_NAME
              value: "${releaseName}"
            - name: NAMESPACE
              valueFrom:
                fieldRef:
                  fieldPath: metadata.namespace
${
  retention
    ? retentionEnv
    : `            - name: ADAPTER_K8S_RETENTION_FILE
              value: ""\n`
}${internalSecretEnv}${deploymentIdEnv}${providerNameEnv}${userEnvFrom}
          volumeMounts:
${retention ? retentionMount : ""}            - name: routing-manifest
              mountPath: /config
            # readOnlyRootFilesystem makes / read-only; the runtime TLS cert
            # generation writes under /tmp/tls, backed by this emptyDir. NOT in-memory
            # (that needs \`medium: Memory\`) — node disk, bounded by the sizeLimit below.
            - name: tmp
              mountPath: /tmp
          # httpGet, not a socket check: a wedged event loop still accepts a TCP
          # connection but fails to *serve* /healthz, so a broken-but-listening pod
          # gets evicted from the NEG instead of silently failing callouts.
          startupProbe:
            httpGet:
              path: /readyz
              port: 8081
            periodSeconds: ${STARTUP_PROBE_PERIOD_SECONDS}
            timeoutSeconds: 3
            failureThreshold: ${STARTUP_PROBE_FAILURE_THRESHOLD}
          readinessProbe:
            httpGet:
              path: /readyz
              port: 8081
            initialDelaySeconds: 3
            periodSeconds: ${READINESS_PROBE_PERIOD_SECONDS}
            timeoutSeconds: 3
            failureThreshold: ${READINESS_PROBE_FAILURE_THRESHOLD}
          livenessProbe:
            httpGet:
              path: /healthz
              port: 8081
            initialDelaySeconds: 10
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 3
          resources:
            requests:
              cpu: "${cpuReq}"
              memory: "${memReq}"
            limits:${cpuLimitLine}
              memory: "${memLim}"
      volumes:
${retention ? retentionVolume(releaseName) : ""}        - name: routing-manifest
          configMap:
            # PER-BUILD, deliberately (2026-07-30): mounting the stable mutable CM raced
            # kubelet's ConfigMap-update propagation on every deploy — a new pod could mount
            # the pre-upgrade manifest and the match guard crashed it. A per-build name is a
            # fresh GET with no propagation window. Rollback re-points to the previous
            # build's snapshot, which its retained render names automatically.
            name: ${routingManifestSnapshotNameFor(releaseName, buildId)}
        - name: tmp
          emptyDir:
            sizeLimit: 64Mi
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: ${releaseName}-routing-service-pdb
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: routing-service
spec:
  # N65. A single node drain could otherwise evict every routing-service replica through
  # the eviction API at once. With middleware present the callout is fail-closed, so that
  # is a total 500 for the release — the one tier where "degraded" is not an option.
  #
  # maxUnavailable: 1 rather than minAvailable: 1, for the two reasons spelled out on the
  # pool budget (service.ts): minAvailable: 1 let all but one replica of a scaled-up tier
  # go at once, and with routingService.scaling.min: 1 it allowed no disruption at all, so a
  # node hosting the only replica could never be drained. One at a time holds at any size.
  maxUnavailable: 1
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      app.kubernetes.io/name: "${releaseName}"
      app.kubernetes.io/component: routing-service
`;
}
