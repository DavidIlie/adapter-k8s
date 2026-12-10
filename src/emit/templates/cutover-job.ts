// src/emit/templates/cutover-job.ts
//
// GitOps PR2 (design §4.2 + real-cluster gap #4): the in-cluster cutover Job's chart
// templates, rendered by `adapter-k8s emit --cutover job` INTO THE BUNDLE CHART, each
// gated on `{{- if eq .Values.cutover.mode "job" }}` so a bundle flipped back to
// `mode: none` renders none of them.
//
// The Job is a PLAIN, per-build-named batch/v1 Job — Flux-native by construction (gap #4:
// the population is 94/6 Flux/Argo, and Flux has no sync-hook machinery, so correctness
// cannot depend on one). It is applied WITH the bundle like any other resource and runs
// once when the sync creates it; per-build naming (same digest-suffix idiom as
// routeExtJobName) means a no-op re-sync of the same bundle does NOT re-run a completed
// cutover — Kubernetes Jobs are immutable, so the completed object just sits there. Argo
// PostSync hook annotations are OPTIONAL sugar for the PR3 recipes, never required for
// correctness, and are deliberately absent here.
import { createHash } from "node:crypto";
import { internalSecretName, legacyInternalSecretName } from "./internal-secret.js";
import { retentionName } from "./retention.js";
import {
  routingManifestSnapshotName,
  routingServiceDeploymentName,
} from "./routing-manifest-configmap.js";
import type { RoutingReadiness } from "../../composition-plan/index.js";
import {
  assertSafeBuildId,
  assertSafeNamespace,
  assertSafeProjectId,
  assertSafePoolName,
  poolResourceNames,
  assertSafeReleaseName,
  escapeHelmActions,
  keepAtBirthAnnotationEntries,
  renderImagePullSecrets,
  sanitizeK8sName,
} from "./utils.js";

export function cutoverCloudAccountId(releaseName: string, namespace: string): string {
  assertSafeReleaseName(releaseName);
  assertSafeNamespace(namespace);
  const hash = createHash("sha256")
    .update(`${namespace}/${releaseName}`)
    .digest("hex")
    .slice(0, 12);
  return `nextjs-cutover-${hash}`;
}

export function cutoverCloudAccountEmail(
  releaseName: string,
  namespace: string,
  projectId: string,
): string {
  assertSafeProjectId(projectId);
  return `${cutoverCloudAccountId(releaseName, namespace)}@${projectId}.iam.gserviceaccount.com`;
}

interface CutoverRbacRule {
  apiGroup: string;
  resource: string;
  verbs: Set<string>;
}

export interface CutoverRbacOptions {
  releaseName: string;
  /** Namespace containing both the Role and every readiness object it may observe. */
  namespace: string;
  readiness?: readonly RoutingReadiness[];
  hasEnvoyExtensionPolicy?: boolean;
  hasHealthCheckPolicy?: boolean;
  hasExternalSecrets?: boolean;
  buildId?: string;
  pools?: readonly string[];
  /** Outgoing build's pools so E1 can redirect removed pools' retained Services on pool renames. */
  previousPools?: readonly string[];
  hasPortableOrigin?: boolean;
  hasRoutingTier?: boolean;
  hasRetention?: boolean;
  gkeProjectId?: string | undefined;
  /**
   * Forward GitOps rollback transition (`emit --rollback-to`): renders a rollback-specific
   * Role scoped to what `executeRollbackJob` + `runRevert` actually execute — HPA create
   * (`kubectl autoscale`), target-build HPA patch, outgoing-build HPA delete, EndpointSlice
   * readiness (`waitPreviousBuildServing`), routing-manifest snapshot retention, and no GC
   * deletes. `pods/exec` is omitted unless `hasRetention` is enabled (for `prepareRetention`).
   */
  rollback?: { fromBuildId: string };
}

const BASE_RBAC_KEYS = new Set([
  "/services",
  "apps/deployments",
  "apps/replicasets",
  "apps/deployments/scale",
  "autoscaling/horizontalpodautoscalers",
  "/pods",
  "/pods/exec",
  "/pods/log",
  "batch/jobs",
  "/configmaps",
  "/secrets",
  "policy/poddisruptionbudgets",
]);

const ROLLBACK_BASE_RBAC_KEYS = new Set([
  "/services",
  "apps/deployments",
  "autoscaling/horizontalpodautoscalers",
  "discovery.k8s.io/endpointslices",
  "/pods",
  "/configmaps",
  "/secrets",
]);

function apiGroup(apiVersion: string): string {
  const separator = apiVersion.indexOf("/");
  return separator === -1 ? "" : apiVersion.slice(0, separator);
}

function readinessAccess(
  namespace: string,
  readiness: readonly RoutingReadiness[],
  baseRbacKeys: ReadonlySet<string> = BASE_RBAC_KEYS,
): CutoverRbacRule[] {
  const rules = new Map<string, CutoverRbacRule>();
  const add = (group: string, resource: string, verb: "get" | "list") => {
    const key = `${group}/${resource}`;
    if (baseRbacKeys.has(key)) return;
    const rule = rules.get(key) ?? { apiGroup: group, resource, verbs: new Set<string>() };
    rule.verbs.add(verb);
    rules.set(key, rule);
  };
  const requireLocal = (objectNamespace: string | undefined, label: string) => {
    if (objectNamespace === undefined) {
      throw new Error(
        `Cutover Job readiness ${label} has no namespace. A namespace-scoped Role cannot ` +
          `safely infer whether that resource is namespaced or cluster-scoped.`,
      );
    }
    if (objectNamespace !== namespace) {
      throw new Error(
        `Cutover Job readiness ${label} is in namespace ${JSON.stringify(objectNamespace)}, ` +
          `outside the Job namespace ${JSON.stringify(namespace)}. Cross-namespace readiness ` +
          `requires an explicit external gate; emit will not widen the Job to a ClusterRole.`,
      );
    }
  };

  for (const check of readiness) {
    switch (check.kind) {
      case "gcp-traffic-extension":
        break;
      case "kubernetes-service-endpoints":
        requireLocal(check.service.namespace, `for Service ${check.service.name}`);
        add("discovery.k8s.io", "endpointslices", "list");
        break;
      case "kubernetes-condition":
      case "kubernetes-job-complete":
      case "kubernetes-deployment-available":
        requireLocal(check.object.namespace, `for ${check.object.resource}/${check.object.name}`);
        add(apiGroup(check.object.apiVersion), check.object.resource, "get");
        break;
    }
  }
  return [...rules.values()].sort((a, b) =>
    `${a.apiGroup}/${a.resource}`.localeCompare(`${b.apiGroup}/${b.resource}`),
  );
}

function renderAdditionalRbacRules(options: CutoverRbacOptions): string {
  const rules = new Map<string, CutoverRbacRule>();
  const merge = (rule: CutoverRbacRule) => {
    const key = `${rule.apiGroup}/${rule.resource}`;
    const existing = rules.get(key) ?? {
      apiGroup: rule.apiGroup,
      resource: rule.resource,
      verbs: new Set<string>(),
    };
    for (const verb of rule.verbs) existing.verbs.add(verb);
    rules.set(key, existing);
  };
  const isRollback = options.rollback !== undefined;
  for (const rule of readinessAccess(
    options.namespace,
    options.readiness ?? [],
    isRollback ? ROLLBACK_BASE_RBAC_KEYS : BASE_RBAC_KEYS,
  )) {
    merge(rule);
  }
  if (!isRollback) {
    if (options.hasEnvoyExtensionPolicy) {
      merge({
        apiGroup: "gateway.envoyproxy.io",
        resource: "envoyextensionpolicies",
        verbs: new Set(["get"]),
      });
    }
    if (options.hasExternalSecrets) {
      merge({
        apiGroup: "external-secrets.io",
        resource: "externalsecrets",
        verbs: new Set(["list", "delete"]),
      });
    }
    if (options.hasHealthCheckPolicy) {
      merge({
        apiGroup: "networking.gke.io",
        resource: "gcpbackendpolicies",
        verbs: new Set(["get", "list", "delete"]),
      });
      merge({
        apiGroup: "networking.gke.io",
        resource: "healthcheckpolicies",
        verbs: new Set(["get", "list", "delete"]),
      });
    }
  }
  const order = ["get", "list", "watch", "create", "update", "patch", "delete"];
  return [...rules.values()]
    .sort((a, b) => `${a.apiGroup}/${a.resource}`.localeCompare(`${b.apiGroup}/${b.resource}`))
    .map(
      (rule) => `  - apiGroups: ${JSON.stringify([rule.apiGroup])}
    resources: ${JSON.stringify([rule.resource])}
    verbs: ${JSON.stringify([...rule.verbs].sort((a, b) => order.indexOf(a) - order.indexOf(b)))}`,
    )
    .join("\n");
}

/** Component label on the Job (and the pane the operator greps for). */
export const CUTOVER_JOB_COMPONENT = "cutover-job";

/** Component label on the per-build emit-metadata ConfigMap — the GC sweep keys on it. */
export const EMIT_METADATA_COMPONENT = "emit-metadata";

export interface CutoverRollbackTarget {
  fromBuildId: string;
  sequence: number;
}

/**
 * Per-build cutover Job name: `<release>-cutover-<12 hex>` — the same 48-bit digest
 * suffix idiom as routeExtJobName, for the same two reasons: Jobs are immutable (each
 * build needs a fresh name) and the digest survives any truncation, so two build ids can
 * never collide on one Job name (a collision would make the second build's promotion a
 * silent no-op — the completed first Job "is" the cutover).
 */
export function cutoverJobName(releaseName: string, buildId: string, force = false): string {
  return fitCutoverJobName(releaseName, buildId, force);
}

// `<release>-cutover-<12 hex>[-force]` within the 63-char label limit. A 40-char release plus
// `-force` overflows, so the release is truncated and then folded into the digest, keeping two
// long releases that share a prefix apart. Untruncated names are unchanged.
function fitCutoverJobName(releaseName: string, digestInput: string, force: boolean): string {
  const suffix = force ? "-force" : "";
  const releaseLimit = 63 - "-cutover-".length - 12 - suffix.length;
  const truncated = releaseName.length > releaseLimit;
  const digest = createHash("sha256")
    .update(truncated ? `${releaseName}/${digestInput}` : digestInput)
    .digest("hex")
    .slice(0, 12);
  return `${releaseName.slice(0, releaseLimit)}-cutover-${digest}${suffix}`;
}

/**
 * Fresh cutover Job name for a forward rollback bundle (`emit --rollback-to <buildId>`).
 *
 * Domain-separated from forward Job names (`rollback\0<from>\0<to>\0<seq>`) so re-promoting
 * a retained previous build NEVER collides with the already-completed Job from that build's
 * original deploy (Kubernetes Jobs are immutable — reusing the original Job name is why
 * `git revert` of a bundle PR silently fails to run cutover). Fits within 61 chars for any
 * valid 40-char releaseName (`${releaseName}-cutover-<12 hex>`).
 */
export function cutoverRollbackJobName(
  releaseName: string,
  fromBuildId: string,
  toBuildId: string,
  sequence = 1,
  force = false,
): string {
  assertSafeReleaseName(releaseName);
  assertSafeBuildId(fromBuildId);
  assertSafeBuildId(toBuildId);
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new Error(
      `Invalid rollback sequence ${JSON.stringify(sequence)}: expected positive integer.`,
    );
  }
  // A forced re-run (`cutover.forcePromotion`) needs the same 63-char budget as cutoverJobName.
  return fitCutoverJobName(
    releaseName,
    `rollback\0${fromBuildId}\0${toBuildId}\0${sequence}`,
    force,
  );
}

/** Stable ServiceAccount/Role/RoleBinding names — replaced in place by every sync. */
export function cutoverServiceAccountName(releaseName: string): string {
  return sanitizeK8sName(`${releaseName}-cutover-sa`);
}
export function cutoverRoleName(releaseName: string): string {
  return sanitizeK8sName(`${releaseName}-cutover`);
}

/**
 * Per-build emit-metadata ConfigMap name. Per-build (not stable) for the same reason the
 * routing-manifest snapshot CM is: kubelet propagates UPDATES to watched ConfigMaps
 * asynchronously (minutes, degraded clusters — five consecutive deploys died on this,
 * 2026-07-30), while a never-seen NAME is a fresh GET with no propagation window. The
 * Job of bundle N mounts the CM of bundle N atomically from the same manifest.
 *
 * Forward rollback bundles supply `rollback` so the rollback ConfigMap gets a fresh name
 * distinct from the target build's original `emit-meta` ConfigMap.
 */
export function emitMetadataConfigMapName(
  releaseName: string,
  buildId: string,
  rollback?: CutoverRollbackTarget,
): string {
  if (rollback) {
    assertSafeBuildId(rollback.fromBuildId);
    if (!Number.isInteger(rollback.sequence) || rollback.sequence < 1) {
      throw new Error(
        `Invalid rollback sequence ${JSON.stringify(rollback.sequence)}: expected positive integer.`,
      );
    }
    const digest = createHash("sha256")
      .update(`rollback\0${rollback.fromBuildId}\0${buildId}\0${rollback.sequence}`)
      .digest("hex")
      .slice(0, 8);
    return sanitizeK8sName(`${releaseName}-emit-rb${rollback.sequence}-${buildId}`, `-${digest}`);
  }
  const digest = createHash("sha256").update(buildId).digest("hex").slice(0, 8);
  return sanitizeK8sName(`${releaseName}-emit-meta-${buildId}`, `-${digest}`);
}

/** Path the Job's entrypoint reads the mounted emit-metadata.json from. */
export const EMIT_METADATA_MOUNT_DIR = "/etc/adapter-k8s";
export const EMIT_METADATA_MOUNT_PATH = `${EMIT_METADATA_MOUNT_DIR}/emit-metadata.json`;

export function renderCutoverJob({
  releaseName,
  buildId,
  pullSecrets,
  rollback,
}: {
  releaseName: string;
  buildId: string;
  /** config `imagePullSecrets` — the Job pod pulls the cutover image too (gap #2). */
  pullSecrets?: string[];
  /** Forward rollback transition (`emit --rollback-to`): mints a fresh Job + ConfigMap name. */
  rollback?: CutoverRollbackTarget;
}): string {
  assertSafeReleaseName(releaseName);
  assertSafeBuildId(buildId);
  const jobName = (force: boolean) =>
    rollback
      ? cutoverRollbackJobName(releaseName, rollback.fromBuildId, buildId, rollback.sequence, force)
      : cutoverJobName(releaseName, buildId, force);
  const metadataCmName = emitMetadataConfigMapName(releaseName, buildId, rollback);
  const rollbackAnnotations = rollback
    ? `    adapter-k8s.dev/rollback-from: ${escapeHelmActions(JSON.stringify(rollback.fromBuildId))}\n` +
      `    adapter-k8s.dev/rollback-sequence: ${JSON.stringify(String(rollback.sequence))}\n`
    : "";
  const pullSecretsBlock = renderImagePullSecrets(pullSecrets, "      ");
  return `{{- if eq .Values.cutover.mode "job" }}
# The in-cluster cutover Job (design §4.2, PLAIN by design — real-cluster gap #4):
# applied with the bundle like any other resource, no Argo hook/sync-wave semantics
# required for correctness. It runs the same gate battery as imperative deploy (exact-
# version rollout waits, route-ext Job completion, generation-guarded policy Accepted,
# HPA warm-up, per-pool /readyz capacity), then patches the stable Service selectors to
# this build, commits the state ConfigMap (cluster-only mode), invalidates CDN, and
# parks the previous build — exiting nonzero (after restoring the edge) on any gate
# failure, which the reconciler surfaces as a failed Job.
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ if .Values.cutover.forcePromotion }}${jobName(true)}{{ else }}${jobName(false)}{{ end }}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
  annotations:
    # The name carries only a digest of the build id — record the full id for operators
    # (an annotation, not a label: build ids may exceed the 63-char label-value cap).
    adapter-k8s.dev/build-id: ${escapeHelmActions(JSON.stringify(buildId))}
${rollbackAnnotations}spec:
  # One retry absorbs a transient pod-level failure (node drain, image pull blip); a
  # PERSISTENTLY failing build is handled by the poison pill in the entrypoint (the Job
  # records the failed build id in the state ConfigMap and refuses re-promotion without
  # cutover.forcePromotion), so retries can never flap the HPA warm-up indefinitely.
  backoffLimit: 1
  # NO ttlSecondsAfterFinished: the per-build name is the idempotency key — a re-sync of
  # the same bundle must find the completed Job, not a swept one it would re-create.
  template:
    metadata:
      # The same name/component pair as the Job object, so \`kubectl logs -l
      # app.kubernetes.io/component=${CUTOVER_JOB_COMPONENT}\` reaches the PODS (the batch
      # controller only stamps its own job-name labels). Deliberately NOT matched by any
      # NetworkPolicy podSelector (those pair the name label with routing-service/pool
      # components), so the pod's apiserver egress stays unrestricted.
      labels:
        app.kubernetes.io/name: "${releaseName}"
        app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
    spec:
      serviceAccountName: ${cutoverServiceAccountName(releaseName)}
      restartPolicy: Never
${pullSecretsBlock}      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: cutover
          image: {{ .Values.cutover.image | quote }}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          env:
            - name: RELEASE_NAME
              value: "${releaseName}"
            # The Job promotes in its own namespace — downward API, never a values echo
            # that could disagree with where the bundle was actually applied.
            - name: NAMESPACE
              valueFrom:
                fieldRef:
                  fieldPath: metadata.namespace
            - name: EMIT_METADATA_PATH
              value: ${EMIT_METADATA_MOUNT_PATH}
            # Poison-pill override (design §8 risk 4): re-promote a build this release's
            # state ConfigMap records as a FAILED promotion. Off by default.
            - name: FORCE_PROMOTION
              value: {{ .Values.cutover.forcePromotion | quote }}
          volumeMounts:
            - name: emit-metadata
              mountPath: ${EMIT_METADATA_MOUNT_DIR}
              readOnly: true
            - name: tmp
              mountPath: /tmp
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              cpu: 500m
              memory: 256Mi
      volumes:
        - name: emit-metadata
          configMap:
            name: ${metadataCmName}
        - name: tmp
          emptyDir:
            sizeLimit: 64Mi
{{- end }}
`;
}

/**
 * The Job's namespace-scoped RBAC: ServiceAccount + Role + RoleBinding, verbs enumerated
 * from what the cutover module actually executes (each rule names its consumer). No
 * cluster-scoped permissions. The bundle records whether it owns GKE HealthCheckPolicies,
 * and cleanup uses the namespaced API directly.
 */
export function renderCutoverRbac(options: CutoverRbacOptions): string {
  const { releaseName, namespace } = options;
  assertSafeReleaseName(releaseName);
  assertSafeNamespace(namespace);
  const sa = cutoverServiceAccountName(releaseName);
  const role = cutoverRoleName(releaseName);
  const additionalRules = renderAdditionalRbacRules(options);
  const pools = options.pools ?? [];
  const previousPools = options.previousPools ?? [];
  for (const pool of pools) assertSafePoolName(pool);
  for (const pool of previousPools) assertSafePoolName(pool);
  if (options.buildId !== undefined) assertSafeBuildId(options.buildId);
  const hpas =
    options.buildId === undefined
      ? []
      : pools.map((pool) => poolResourceNames(releaseName, pool, options.buildId!).hpa);
  const serviceNames = [...pools, ...previousPools].map((pool) =>
    sanitizeK8sName(`${releaseName}-${pool}`),
  );
  if (options.hasPortableOrigin) serviceNames.push(`${releaseName}-origin`);
  const namedRule = (group: string, resource: string, verbs: string[], names: string[]) =>
    names.length === 0
      ? ""
      : `  - apiGroups: ${JSON.stringify([group])}\n` +
        `    resources: ${JSON.stringify([resource])}\n` +
        `    verbs: ${JSON.stringify(verbs)}\n` +
        `    resourceNames: ${JSON.stringify([...new Set(names)])}\n`;
  const identity = options.gkeProjectId
    ? `  annotations:\n    iam.gke.io/gcp-service-account: "${cutoverCloudAccountEmail(releaseName, namespace, options.gkeProjectId)}"\n`
    : "";

  if (options.rollback) {
    if (!options.buildId) {
      throw new Error("Rollback cutover RBAC requires the target buildId.");
    }
    const targetBuildId = options.buildId;
    const fromBuildId = options.rollback.fromBuildId;
    assertSafeBuildId(fromBuildId);
    const targetWorkloads = pools.map((pool) =>
      poolResourceNames(releaseName, pool, targetBuildId),
    );
    const outgoingWorkloads = pools.map((pool) =>
      poolResourceNames(releaseName, pool, fromBuildId),
    );
    const targetDeploys = targetWorkloads.map((w) => w.deployment);
    const outgoingDeploys = outgoingWorkloads.map((w) => w.deployment);
    const targetHpas = targetWorkloads.map((w) => w.hpa);
    const outgoingHpas = outgoingWorkloads.map((w) => w.hpa);
    const hasRoutingTier = options.hasRoutingTier !== false;
    const patchableDeploys = [
      ...targetDeploys,
      ...(options.hasRetention ? outgoingDeploys : []),
      ...(hasRoutingTier ? [routingServiceDeploymentName(releaseName)] : []),
    ];
    const scalableDeploys = [...targetDeploys, ...outgoingDeploys];
    const mutableConfigMaps = [
      `${releaseName}-adapter-state`,
      ...(options.hasRetention ? [retentionName(releaseName)] : []),
      ...(hasRoutingTier
        ? [
            routingManifestSnapshotName(releaseName, fromBuildId),
            routingManifestSnapshotName(releaseName, targetBuildId),
          ]
        : []),
    ];
    const rollbackMutations =
      namedRule("", "services", ["patch"], serviceNames) +
      namedRule("apps", "deployments", ["patch"], patchableDeploys) +
      namedRule("apps", "deployments/scale", ["get", "patch", "update"], scalableDeploys) +
      namedRule("autoscaling", "horizontalpodautoscalers", ["patch"], targetHpas) +
      namedRule("autoscaling", "horizontalpodautoscalers", ["delete"], outgoingHpas) +
      namedRule("", "configmaps", ["update", "patch"], mutableConfigMaps) +
      (options.hasEnvoyExtensionPolicy
        ? namedRule(
            "gateway.envoyproxy.io",
            "envoyextensionpolicies",
            ["get", "patch"],
            [`${releaseName}-routing-extproc`],
          )
        : "");
    const replicaSetRule = hasRoutingTier
      ? `  # Edge revert authenticates image/Secret pairs against Deployment-owned revision history.\n` +
        `  - apiGroups: ["apps"]\n` +
        `    resources: ["replicasets"]\n` +
        `    verbs: ["list"]\n`
      : "";
    // Build retention (prepareRetention/waitForIndex) verifies kubelet projected the updated
    // `/retention/index.json` ConfigMap into ready pods before switching selectors. Without
    // retention, rollback needs zero `pods/exec` (waitPreviousBuildServing uses EndpointSlices).
    const rollbackRetentionExec = options.hasRetention
      ? `  # Build retention verifies /retention/index.json projection in ready pods before cutover.\n` +
        `  - apiGroups: [""]\n` +
        `    resources: ["pods/exec"]\n` +
        `    verbs: ["create"]\n`
      : "";
    // P3-C: scope dispatch Secret reads by name to the two builds in play whenever names are
    // deterministic (`internalSecretName`, used by inline and sops bundles). Keep unscoped
    // only in `--secrets external` mode, where an external secret manager or GitOps overlay
    // (e.g. Kustomize hash suffix or custom secretKeyRef rewrite) can rename the Secret
    // referenced by the live Deployment/ReplicaSet that preflight and edge revert verify.
    const rollbackSecretRule = options.hasExternalSecrets
      ? `  # External-secrets mode: operators/overlays may rename dispatch Secrets referenced by\n` +
        `  # the live Deployment/ReplicaSet, so read-only secret verification stays unscoped.\n` +
        `  - apiGroups: [""]\n` +
        `    resources: ["secrets"]\n` +
        `    verbs: ["get"]\n`
      : `  # Preflight, edge revert, and retention verify only the two builds' deterministic\n` +
        `  # dispatch Secrets (read-only, scoped by resourceNames so unrelated Secrets stay inaccessible).\n` +
        namedRule(
          "",
          "secrets",
          ["get"],
          [
            internalSecretName(releaseName, targetBuildId),
            internalSecretName(releaseName, fromBuildId),
            // Builds deployed before 26 Jul 2026 reference the release's stable legacy
            // dispatch Secret; same release, so naming it grants nothing new (review P3-2).
            legacyInternalSecretName(releaseName),
          ],
        );
    const readinessBlock = additionalRules ? `${additionalRules}\n` : "";
    return `{{- if eq .Values.cutover.mode "job" }}
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${sa}
${identity}  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: ${role}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
rules:
  # Selector preflight/snapshot reads active Services; named patch rules below flip selectors
  # and clear the cutover-pending annotation. Rollback never deletes Services.
  - apiGroups: [""]
    resources: ["services"]
    verbs: ["get"]
  # Rollout waits (get/list/watch), capacity reads (get), pool discovery fallback (list).
  # Named patch/scale rules below restrict mutations to the two builds in play (+ routing tier).
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list", "watch"]
${replicaSetRule}  # Forward cutover deleted the parked build's HPA, so runRevert recreates it via
  # \`kubectl autoscale\` (create cannot be resourceName-scoped in Kubernetes RBAC).
  # Named patch/delete rules below scope widening to target HPAs and teardown to outgoing HPAs.
  - apiGroups: ["autoscaling"]
    resources: ["horizontalpodautoscalers"]
    verbs: ["get", "create"]
  # waitPreviousBuildServing verifies every expected target pod is Ready and published as a
  # ready, serving, non-terminating endpoint on its versioned Service EndpointSlices (no
  # pods/exec required). GKE NEG warmup also patches temporary pod labels.
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ${JSON.stringify(options.gkeProjectId ? ["get", "list", "patch"] : ["get", "list"])}
  - apiGroups: ["discovery.k8s.io"]
    resources: ["endpointslices"]
    verbs: ["list"]
${rollbackRetentionExec}${rollbackSecretRule}  # State CM (get/create + named update), composition plan + snapshots (get), and
  # retainLiveRoutingManifest (create + named patch/update for the two builds' snapshots).
  - apiGroups: [""]
    resources: ["configmaps"]
    verbs: ["get", "create"]
${rollbackMutations}${readinessBlock}---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ${role}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: ${role}
subjects:
  - kind: ServiceAccount
    name: ${sa}
{{- end }}
`;
  }

  const mutations =
    namedRule("", "services", ["patch"], serviceNames) +
    (options.hasEnvoyExtensionPolicy
      ? namedRule(
          "gateway.envoyproxy.io",
          "envoyextensionpolicies",
          ["patch"],
          [`${releaseName}-routing-extproc`],
        )
      : "") +
    namedRule("autoscaling", "horizontalpodautoscalers", ["patch"], hpas) +
    namedRule(
      "",
      "configmaps",
      ["update", "patch"],
      [
        `${releaseName}-adapter-state`,
        ...(options.hasRetention ? [retentionName(releaseName)] : []),
      ],
    );
  const retentionExec = options.hasRetention
    ? '  - apiGroups: [""]\n    resources: ["pods/exec"]\n    verbs: ["create"]\n'
    : "";
  return `{{- if eq .Values.cutover.mode "job" }}
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${sa}
${identity}  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: ${role}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
rules:
  # E1 selector cutover + revert: read the exact live selectors, patch them by NAME.
  # E6 deletes superseded builds' versioned Services.
  - apiGroups: [""]
    resources: ["services"]
    verbs: ["get", "list", "delete"]
  # D1/D2 rollout waits (get/list/watch), N64 live replica read (get), edge revert
  # patches the routing Deployment (patch), E6 deletes superseded builds' Deployments.
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list", "watch", "patch", "delete"]
  # Previous builds are resolved from committed cluster state, which can advance
  # or roll back independently of the emitted bundle.
  - apiGroups: ["apps"]
    resources: ["deployments/scale"]
    verbs: ["get", "patch", "update"]
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["get", "list", "delete"]
  # Recovery authenticates image/Secret pairs against Deployment-owned revision history.
  - apiGroups: ["apps"]
    resources: ["replicasets"]
    verbs: ["list"]
  # E5 parks the outgoing HPA. The named rules below cover D6 warm-up.
  - apiGroups: ["autoscaling"]
    resources: ["horizontalpodautoscalers"]
    verbs: ["get", "list", "delete"]
  # D7 reads Ready and pod logs. Only retention needs exec to verify projection.
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ${JSON.stringify(options.gkeProjectId ? ["get", "list", "patch"] : ["get", "list"])}
${retentionExec}  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
  # D3 waits on the route-ext registration Job; E6 GCs superseded route-ext Jobs.
  - apiGroups: ["batch"]
    resources: ["jobs"]
    verbs: ["get", "list", "watch", "delete"]
  # The state ConfigMap (N20/N21/N23/S19: read + create/replace under resourceVersion
  # precondition) and E6's snapshot/plan CM pruning (delete). No patch: the Job never retains a
  # routing-manifest snapshot itself — its edge recovery passes retainCurrentManifest: false —
  # so the apply/annotate/label path deploy uses is unreachable here.
  - apiGroups: [""]
    resources: ["configmaps"]
    verbs: ["get", "list", "create", "delete"]
${mutations}  # E6's retained stable-resource sweep lists PodDisruptionBudgets by label, reads each
  # to confirm it selects the pool it claims to, and deletes the obsolete ones. Without
  # this rule the sweep is forbidden — non-fatal (it runs after the state commit and is
  # best-effort), but every Job logs the failure and removed pools' PDBs are never GC'd.
  - apiGroups: ["policy"]
    resources: ["poddisruptionbudgets"]
    verbs: ["get", "list", "delete"]
  - apiGroups: ["networking.k8s.io"]
    resources: ["networkpolicies"]
    verbs: ["list", "delete"]
  # Read-only composition readiness and optional controller cleanup permissions are
  # projected from this bundle's plan/capabilities. No unrelated CRD receives access.
${additionalRules}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ${role}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: ${role}
subjects:
  - kind: ServiceAccount
    name: ${sa}
{{- end }}
`;
}

/**
 * The per-build emit-metadata ConfigMap the Job mounts (§4.2: "emit-metadata.json,
 * mounted via the bundle's per-build ConfigMap — it is small and non-secret"). Written
 * by emit with the SAME JSON it writes to the bundle root, minus nothing the Job needs.
 */
export function renderEmitMetadataConfigMap({
  releaseName,
  buildId,
  emitMetadataJson,
  rollback,
}: {
  releaseName: string;
  buildId: string;
  emitMetadataJson: string;
  rollback?: CutoverRollbackTarget;
}): string {
  assertSafeReleaseName(releaseName);
  assertSafeBuildId(buildId);
  const indented = escapeHelmActions(emitMetadataJson)
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
  return `{{- if eq .Values.cutover.mode "job" }}
apiVersion: v1
kind: ConfigMap
metadata:
  name: ${emitMetadataConfigMapName(releaseName, buildId, rollback)}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${EMIT_METADATA_COMPONENT}
    app.kubernetes.io/version: "${sanitizeK8sName(buildId)}"
  annotations:
${keepAtBirthAnnotationEntries("    ")}data:
  emit-metadata.json: |-
${indented}
{{- end }}
`;
}
