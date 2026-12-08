// tests/emit/templates/cutover-job.test.ts
//
// GitOps PR2 (design §4.2 + real-cluster gap #4): the in-cluster cutover Job's chart
// templates. The load-bearing properties are (a) PLAIN Job semantics — per-build name, no
// hook annotations, no TTL — because the target population is overwhelmingly Flux and Flux
// has no sync-hook machinery, so correctness may not depend on one; and (b) a
// namespace-scoped Role whose verbs are exactly what the moved cutover code executes.
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import {
  CUTOVER_JOB_COMPONENT,
  EMIT_METADATA_MOUNT_DIR,
  EMIT_METADATA_MOUNT_PATH,
  cutoverJobName,
  cutoverRollbackJobName,
  cutoverRoleName,
  cutoverServiceAccountName,
  emitMetadataConfigMapName,
  renderCutoverJob,
  renderCutoverRbac,
  renderEmitMetadataConfigMap,
} from "../../../src/emit/templates/cutover-job.js";
import { sanitizeK8sName } from "../../../src/emit/templates/utils.js";
import {
  internalSecretName,
  legacyInternalSecretName,
} from "../../../src/emit/templates/internal-secret.js";

const RELEASE = "my-app";
const BUILD = "buildn";
const NAMESPACE = "default";
const VALUES_GATE = '{{- if eq .Values.cutover.mode "job" }}';
const READINESS = [
  {
    kind: "kubernetes-condition" as const,
    object: {
      apiVersion: "gateway.networking.k8s.io/v1",
      resource: "httproutes",
      name: "my-app-routes",
      namespace: NAMESPACE,
    },
    conditionsAt: { kind: "parents" as const },
    condition: {
      type: "Accepted",
      status: "True" as const,
      observedGeneration: "must-equal-metadata-generation" as const,
    },
    timeoutSeconds: 600,
  },
  {
    kind: "kubernetes-condition" as const,
    object: {
      apiVersion: "gateway.networking.k8s.io/v1",
      resource: "gateways",
      name: "my-app-gateway",
      namespace: NAMESPACE,
    },
    conditionsAt: { kind: "object" as const },
    condition: {
      type: "Programmed",
      status: "True" as const,
      observedGeneration: "must-equal-metadata-generation" as const,
    },
    timeoutSeconds: 600,
  },
  {
    kind: "kubernetes-condition" as const,
    object: {
      apiVersion: "cert-manager.io/v1",
      resource: "certificates",
      name: "my-app-tls",
      namespace: NAMESPACE,
    },
    conditionsAt: { kind: "object" as const },
    condition: {
      type: "Ready",
      status: "True" as const,
      observedGeneration: "must-equal-metadata-generation" as const,
    },
    timeoutSeconds: 600,
  },
  {
    kind: "kubernetes-service-endpoints" as const,
    service: { name: "my-app-origin", namespace: NAMESPACE, port: 3000 },
    minimumReady: 1,
  },
];

/** Every annotation any engine could read as "run me as a hook / sweep me". */
const HOOK_MARKERS = [
  "argocd.argoproj.io/hook",
  "argocd.argoproj.io/hook-delete-policy",
  "argocd.argoproj.io/sync-wave",
  "helm.sh/hook",
  "helm.sh/hook-weight",
  "helm.sh/hook-delete-policy",
  "ttlSecondsAfterFinished",
];

/**
 * The rendered manifest with `#` comment lines dropped. The templates document their own
 * decisions in comments ("NO ttlSecondsAfterFinished: …"), so absence assertions must look
 * at what the API server will actually see.
 */
function withoutComments(yaml: string): string {
  return yaml
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("#"))
    .join("\n");
}

describe("cutoverJobName / emitMetadataConfigMapName — per-build naming is the idempotency key", () => {
  it("names the Job per build with a 12-hex digest suffix (Jobs are immutable)", () => {
    const digest = createHash("sha256").update(BUILD).digest("hex").slice(0, 12);
    expect(cutoverJobName(RELEASE, BUILD)).toBe(`${RELEASE}-cutover-${digest}`);
    expect(cutoverJobName(RELEASE, BUILD)).toMatch(/^my-app-cutover-[0-9a-f]{12}$/);
  });

  it("keeps forced names within 63 characters without aliasing long release names", () => {
    const prefix = "a".repeat(39);
    const forced = cutoverJobName(prefix + "b", BUILD, true);
    expect(forced).toHaveLength(63);
    expect(forced).toMatch(/-cutover-[0-9a-f]{12}-force$/);
    expect(forced).not.toBe(cutoverJobName(prefix + "c", BUILD, true));
    // Deterministic (the bundle is byte-deterministic) and distinct per build: a name
    // collision would make the second build's promotion a silent no-op, because the
    // completed first Job "is" the cutover.
    expect(cutoverJobName(RELEASE, BUILD)).toBe(cutoverJobName(RELEASE, BUILD));
    expect(cutoverJobName(RELEASE, "buildm")).not.toBe(cutoverJobName(RELEASE, BUILD));
    // The digest survives truncation, so two build ids sharing a long sanitized prefix
    // still get different Job names.
    const long = "b".repeat(120);
    expect(cutoverJobName(RELEASE, `${long}1`)).not.toBe(cutoverJobName(RELEASE, `${long}2`));
  });

  it("names the mounted metadata ConfigMap per build (a fresh NAME, never an update)", () => {
    // kubelet propagates UPDATES to a watched ConfigMap asynchronously; a never-seen name
    // is a fresh GET with no propagation window (the 2026-07-30 incident).
    const name = emitMetadataConfigMapName(RELEASE, BUILD);
    expect(name).toBe(
      sanitizeK8sName(
        `${RELEASE}-emit-meta-${BUILD}`,
        `-${createHash("sha256").update(BUILD).digest("hex").slice(0, 8)}`,
      ),
    );
    expect(name.length).toBeLessThanOrEqual(63);
    expect(emitMetadataConfigMapName(RELEASE, "buildm")).not.toBe(name);
    // Even when the base truncates away the build id entirely, the digest keeps it unique.
    const longRelease = "r".repeat(40);
    expect(emitMetadataConfigMapName(longRelease, "a".repeat(60))).not.toBe(
      emitMetadataConfigMapName(longRelease, "b".repeat(60)),
    );
  });

  it("keeps the SA/Role names stable (replaced in place by every sync)", () => {
    expect(cutoverServiceAccountName(RELEASE)).toBe("my-app-cutover-sa");
    expect(cutoverRoleName(RELEASE)).toBe("my-app-cutover");
  });
});

describe("renderCutoverJob", () => {
  const yaml = (opts: { pullSecrets?: string[] } = {}) =>
    renderCutoverJob({ releaseName: RELEASE, buildId: BUILD, ...opts });

  it("renders a per-build-named batch/v1 Job behind the cutover.mode values gate", () => {
    const out = yaml();
    expect(out.startsWith(VALUES_GATE)).toBe(true);
    expect(out.trimEnd().endsWith("{{- end }}")).toBe(true);
    expect(out).toContain("apiVersion: batch/v1");
    expect(out).toContain("kind: Job");
    expect(out).toContain(
      `  name: {{ if .Values.cutover.forcePromotion }}${cutoverJobName(RELEASE, BUILD, true)}{{ else }}${cutoverJobName(RELEASE, BUILD)}{{ end }}`,
    );
    // The name carries only a digest, so the full build id rides an annotation (build ids
    // may exceed the 63-char label-value cap).
    expect(out).toContain(`adapter-k8s.dev/build-id: "${BUILD}"`);
    expect(out).toContain(`app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}`);
  });

  it("gap #4: NO Helm/Argo hook annotations anywhere — it is a plain, Flux-native Job", () => {
    // Flux has no sync-hook machinery, so correctness may not depend on one. Argo PostSync
    // sugar is PR3 recipe scope; a hook annotation here would be load-bearing by accident.
    const out = withoutComments(yaml());
    for (const marker of HOOK_MARKERS) expect(out).not.toContain(marker);
    // ...and NO ttlSecondsAfterFinished: the per-build name IS the idempotency key, so a
    // re-sync must find the COMPLETED Job rather than a swept one it would re-create.
    expect(out).not.toContain("ttlSeconds");
    // The only annotation on the Job is the operator-facing full build id.
    const annotations = out.slice(out.indexOf("  annotations:")).split("\n").slice(1);
    const annotationKeys = annotations
      .slice(
        0,
        annotations.findIndex((l) => !/^ {4}\S/.test(l)),
      )
      .map((l) => l.trim().split(":")[0]);
    expect(annotationKeys).toEqual(["adapter-k8s.dev/build-id"]);
    // One retry absorbs a pod-level blip; the poison pill handles a persistently failing
    // build, so retries cannot flap the HPA warm-up.
    expect(out).toContain("backoffLimit: 1");
    expect(out).toContain("restartPolicy: Never");
  });

  it("labels the POD template with the same name/component pair as the Job object", () => {
    // Job labels do NOT propagate to pods — only template.metadata.labels do, and the
    // batch controller adds only its own job-name labels. Without these, the documented
    // operator pane (`kubectl logs -l app.kubernetes.io/component=cutover-job`) matches
    // nothing. The pair is deliberately unmatched by every NetworkPolicy podSelector
    // (those pair the name label with routing-service/pool components), so labeling the
    // pod does not capture it into a policy and cut its apiserver egress.
    const out = withoutComments(yaml());
    const template = out.slice(out.indexOf("  template:"));
    expect(template).toContain("metadata:");
    expect(template).toContain(`app.kubernetes.io/name: "${RELEASE}"`);
    expect(template).toContain(`app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}`);
  });

  it("wires the entrypoint's three inputs: release, downward-API namespace, mounted metadata", () => {
    const out = yaml();
    expect(out).toContain(`serviceAccountName: ${cutoverServiceAccountName(RELEASE)}`);
    expect(out).toContain(`value: "${RELEASE}"`);
    // The namespace comes from the downward API, never a values echo that could disagree
    // with where the bundle was actually applied.
    expect(out).toContain("fieldPath: metadata.namespace");
    expect(out).toContain(`value: ${EMIT_METADATA_MOUNT_PATH}`);
    expect(out).toContain(`mountPath: ${EMIT_METADATA_MOUNT_DIR}`);
    expect(out).toContain(`name: ${emitMetadataConfigMapName(RELEASE, BUILD)}`);
    // The poison-pill override is values-driven and OFF by default (values-yaml.ts).
    expect(out).toContain("name: FORCE_PROMOTION");
    expect(out).toContain("{{ .Values.cutover.forcePromotion | quote }}");
    expect(out).toContain("image: {{ .Values.cutover.image | quote }}");
    // Hardened pod: the Job holds patch rights on the release's Services.
    expect(out).toContain("runAsNonRoot: true");
    expect(out).toContain("readOnlyRootFilesystem: true");
    expect(out).toContain('drop: ["ALL"]');
  });

  it("gap #2: renders imagePullSecrets on the Job pod when configured, and nothing otherwise", () => {
    // The Job pod pulls the cutover image from the same private registry the pools use.
    const withSecrets = yaml({ pullSecrets: ["regcred", "backup-regcred"] });
    expect(withSecrets).toContain(
      '      imagePullSecrets:\n        - name: "regcred"\n        - name: "backup-regcred"\n',
    );
    // Indented inside the pod spec, i.e. a sibling of serviceAccountName/restartPolicy.
    const podSpec = withSecrets.split("    spec:\n")[1]!;
    expect(podSpec).toMatch(/^ {6}imagePullSecrets:$/m);

    expect(yaml()).not.toContain("imagePullSecrets");
    expect(yaml({ pullSecrets: [] })).not.toContain("imagePullSecrets");
    // Validated at the point of consumption, like every other name in the template.
    expect(() => yaml({ pullSecrets: ["BAD SECRET"] })).toThrow(/Invalid/);
  });

  it("validates release and build ids at the template boundary (assertSafe*)", () => {
    expect(() => renderCutoverJob({ releaseName: "BAD", buildId: BUILD })).toThrow(
      /Invalid releaseName/,
    );
    expect(() => renderCutoverJob({ releaseName: RELEASE, buildId: 'a"\nx: y' })).toThrow(
      /Invalid buildId/,
    );
  });
});

/** Parse the rendered Role's rules into `apiGroup/resource -> verbs`. */
function roleRules(yaml: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const re = /- apiGroups: \[(.*)\]\n\s+resources: \[(.*)\]\n\s+verbs: \[(.*)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(yaml))) {
    const groups = JSON.parse(`[${m[1]}]`) as string[];
    const resources = JSON.parse(`[${m[2]}]`) as string[];
    const verbs = JSON.parse(`[${m[3]}]`) as string[];
    for (const g of groups) {
      for (const r of resources) {
        const key = g ? `${g}/${r}` : r;
        out.set(key, [...new Set([...(out.get(key) ?? []), ...verbs])].sort());
      }
    }
  }
  return out;
}

describe("renderCutoverRbac — namespace-scoped, verb-minimal", () => {
  const out = renderCutoverRbac({
    releaseName: RELEASE,
    namespace: NAMESPACE,
    readiness: READINESS,
    gkeProjectId: "my-project",
    buildId: BUILD,
    pools: ["ssr", "api"],
    hasPortableOrigin: true,
    hasEnvoyExtensionPolicy: true,
    hasHealthCheckPolicy: true,
  });

  it("allows scale, retention and secret cleanup of builds discovered after emit", () => {
    const rbac = renderCutoverRbac({
      releaseName: RELEASE,
      namespace: NAMESPACE,
      buildId: BUILD,
      pools: ["new-pool"],
      gkeProjectId: "my-project",
    });
    expect(rbac).toContain(
      'resources: ["deployments/scale"]\n    verbs: ["get", "patch", "update"]',
    );
    expect(rbac).toContain(
      'resources: ["deployments"]\n    verbs: ["get", "list", "watch", "patch", "delete"]',
    );
    expect(rbac).toContain('resources: ["secrets"]\n    verbs: ["get", "list", "delete"]');
    expect(rbac).toContain('resources: ["pods"]\n    verbs: ["get","list","patch"]');
    expect(rbac).not.toContain('resources: ["pods/exec"]');
  });

  it("links the GKE cutover identity to the exact emitted ServiceAccount", () => {
    const out = renderCutoverRbac({
      releaseName: RELEASE,
      namespace: "apps",
      gkeProjectId: "my-project",
    });
    expect(out).toMatch(
      /iam\.gke\.io\/gcp-service-account: "nextjs-cutover-[a-f0-9]{12}@my-project\.iam\.gserviceaccount\.com"/,
    );
    expect(renderCutoverRbac({ releaseName: RELEASE, namespace: "apps" })).not.toContain(
      "iam.gke.io",
    );
  });

  it("emits ServiceAccount + Role + RoleBinding behind the values gate, and NOTHING cluster-scoped", () => {
    expect(out.startsWith(VALUES_GATE)).toBe(true);
    expect(out).toContain("kind: ServiceAccount");
    expect(out).toContain("kind: Role\n");
    expect(out).toContain("kind: RoleBinding");
    // HealthCheckPolicy cleanup uses a namespaced rule and the bundle's explicit capability.
    // It never needs cluster-scoped CRD discovery.
    expect(out).not.toContain("ClusterRole");
    expect(out).not.toContain("ClusterRoleBinding");
    expect(out).not.toContain("customresourcedefinitions");
    expect(out).not.toContain("nodes");
    expect(out).toContain(`  kind: Role\n  name: ${cutoverRoleName(RELEASE)}`);
    expect(out).toContain(`    name: ${cutoverServiceAccountName(RELEASE)}`);
  });

  it("grants exactly the verbs the moved cutover code executes — no wildcards", () => {
    const rules = roleRules(out);
    const expected = {
      // E1 selector cutover/revert (get + patch by name), E6 versioned-Service deletes.
      services: ["get", "list", "patch", "delete"],
      // D1/D2 rollout waits (get/list/watch), N64 live replica read, edge revert patch,
      // E6 deletes.
      "apps/replicasets": ["list"],
      "apps/deployments": ["get", "list", "watch", "patch", "delete"],
      // kubectl scale (D6 capacity match, E5 park-at-zero) hits the scale subresource.
      "apps/deployments/scale": ["get", "patch", "update"],
      // D6 warm-up patch, E5 delete, the revert path's `kubectl autoscale` create.
      "autoscaling/horizontalpodautoscalers": ["get", "list", "patch", "delete"],
      // D7 lists pods and reads Ready; the diagnostics exec /readyz and read logs.
      pods: ["get", "list", "patch"],
      "pods/log": ["get"],
      // D3 waits on the route-ext Job; E6 GCs superseded ones.
      "batch/jobs": ["get", "list", "watch", "delete"],
      // The state ConfigMap (create/replace under the N23 precondition), snapshot
      // retention (annotate/label = patch), E6 pruning.
      configmaps: ["get", "list", "create", "update", "patch", "delete"],
      // The edge revert probes the target build's dispatch Secret by name (N87); E6 prunes.
      secrets: ["get", "list", "delete"],
      // E6's retained stable-resource sweep lists PDBs by label, reads each to confirm it
      // selects the pool it claims to, and deletes the obsolete ones.
      "policy/poddisruptionbudgets": ["get", "list", "delete"],
      "networking.gke.io/healthcheckpolicies": ["get", "list", "delete"],
      "networking.gke.io/gcpbackendpolicies": ["get", "list", "delete"],
      // D4/D5 generation-guarded Accepted gate — read-only.
      "gateway.envoyproxy.io/envoyextensionpolicies": ["get", "patch"],
      "networking.k8s.io/networkpolicies": ["list", "delete"],
      // Composition-plan readiness — HTTPRoute/Gateway/Certificate/EndpointSlice.
      "gateway.networking.k8s.io/httproutes": ["get"],
      "gateway.networking.k8s.io/gateways": ["get"],
      "cert-manager.io/certificates": ["get"],
      "discovery.k8s.io/endpointslices": ["list"],
    };
    expect(Object.fromEntries(rules)).toEqual(
      Object.fromEntries(Object.entries(expected).map(([key, verbs]) => [key, verbs.sort()])),
    );
    expect(out).toContain(
      'verbs: ["patch"]\n    resourceNames: ["my-app-ssr","my-app-api","my-app-origin"]',
    );
    expect(out).toContain(
      'resources: ["deployments/scale"]\n    verbs: ["get", "patch", "update"]',
    );
    expect(out).not.toContain('resources: ["pods/exec"]');
    for (const verbs of rules.values()) expect(verbs).not.toContain("*");
    expect(out).not.toContain('resources: ["*"]');
  });

  it("never grants WRITE on the objects the Job only reads", () => {
    const rules = roleRules(out);
    expect(rules.get("apps/replicasets")).toEqual(["list"]);
    expect(rules.get("gateway.envoyproxy.io/envoyextensionpolicies")).toEqual(["get", "patch"]);
    expect(rules.get("gateway.networking.k8s.io/httproutes")).toEqual(["get"]);
    expect(rules.get("cert-manager.io/certificates")).toEqual(["get"]);
    // Dispatch Secrets are probed and pruned — never created or mutated (their material
    // is the chart's/the external store's business).
    expect(rules.get("secrets")).not.toContain("create");
    expect(rules.get("secrets")).not.toContain("patch");
    expect(rules.get("secrets")).not.toContain("update");
    // Pod exec is create-only; GKE backend warm-up patches temporary pod labels.
    expect(rules.get("pods")).toEqual(["get", "list", "patch"]);
  });

  it("grants E6's retained stable-resource sweep exactly what it executes", () => {
    // gcSupersededResources → cleanupRetainedStablePoolResources lists retained
    // `poddisruptionbudget` objects by label, reads each to verify it selects the pool it
    // claims to, and deletes the obsolete ones. The sweep is post-state-commit and
    // best-effort, so a missing rule did not fail promotions — it just logged "Retained
    // stable-resource cleanup incomplete" on every Job and leaked PDBs from removed pools.
    const rules = roleRules(
      renderCutoverRbac({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        hasHealthCheckPolicy: true,
      }),
    );
    expect(rules.get("policy/poddisruptionbudgets")).toEqual(["delete", "get", "list"]);
    expect(rules.get("networking.gke.io/healthcheckpolicies")).toEqual(["delete", "get", "list"]);
  });

  it("omits controller APIs the bundle does not use", () => {
    const rules = roleRules(renderCutoverRbac({ releaseName: RELEASE, namespace: NAMESPACE }));
    expect(rules.has("networking.gke.io/healthcheckpolicies")).toBe(false);
    expect(rules.has("gateway.envoyproxy.io/envoyextensionpolicies")).toBe(false);
    expect(rules.has("gateway.networking.k8s.io/httproutes")).toBe(false);
    expect(rules.has("cert-manager.io/certificates")).toBe(false);
    expect(rules.has("discovery.k8s.io/endpointslices")).toBe(false);
  });

  it("derives read-only access for a custom namespaced readiness API", () => {
    const rules = roleRules(
      renderCutoverRbac({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        readiness: [
          {
            kind: "kubernetes-condition",
            object: {
              apiVersion: "routing.example.io/v1",
              resource: "routingpolicies",
              name: "my-app-routing",
              namespace: NAMESPACE,
            },
            conditionsAt: { kind: "object" },
            condition: {
              type: "Ready",
              status: "True",
              observedGeneration: "must-equal-metadata-generation",
            },
            timeoutSeconds: 600,
          },
        ],
      }),
    );
    expect(rules.get("routing.example.io/routingpolicies")).toEqual(["get"]);
  });

  it("rejects readiness outside the namespace-scoped Job's authority", () => {
    const condition = READINESS[0]!;
    expect(() =>
      renderCutoverRbac({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        readiness: [{ ...condition, object: { ...condition.object, namespace: "network" } }],
      }),
    ).toThrow(/Cross-namespace readiness.*ClusterRole/i);
    expect(() =>
      renderCutoverRbac({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        readiness: [{ ...condition, object: { ...condition.object, namespace: undefined } }],
      }),
    ).toThrow(/has no namespace.*cluster-scoped/i);
  });

  it("validates the release name at the template boundary", () => {
    expect(() => renderCutoverRbac({ releaseName: "Bad_Release", namespace: NAMESPACE })).toThrow(
      /Invalid releaseName/,
    );
    expect(() => renderCutoverRbac({ releaseName: RELEASE, namespace: "Bad_NS" })).toThrow(
      /Invalid namespace/,
    );
  });
});

describe("renderEmitMetadataConfigMap — the facts the Job mounts", () => {
  const json = JSON.stringify({ buildId: BUILD, poolTopology: ["ssr"] }, null, 2);

  it("carries the emit-metadata JSON verbatim under the per-build name and values gate", () => {
    const out = renderEmitMetadataConfigMap({
      releaseName: RELEASE,
      buildId: BUILD,
      emitMetadataJson: json,
    });
    expect(out.startsWith(VALUES_GATE)).toBe(true);
    expect(out).toContain(`  name: ${emitMetadataConfigMapName(RELEASE, BUILD)}`);
    expect(out).toContain(`app.kubernetes.io/version: "${sanitizeK8sName(BUILD)}"`);
    expect(out).toContain("helm.sh/resource-policy: keep");
    expect(out).toContain("argocd.argoproj.io/sync-options: Prune=false");
    expect(out).toContain("kustomize.toolkit.fluxcd.io/prune: disabled");
    expect(out).toContain("  emit-metadata.json: |-");
    // Every line of the body is indented into the block scalar, unchanged otherwise.
    for (const line of json.split("\n")) expect(out).toContain(`    ${line}`);
  });

  it("escapes Helm actions in the embedded JSON (the chart is committed to a shared repo)", () => {
    const hostile = JSON.stringify({
      buildId: BUILD,
      note: '{{ index (lookup "v1" "Secret" "ns" "n").data "token" }}',
    });
    const out = renderEmitMetadataConfigMap({
      releaseName: RELEASE,
      buildId: BUILD,
      emitMetadataJson: hostile,
    });
    expect(out).toContain('{{ "{{" }}');
    expect(out).not.toContain("{{ index (lookup");
  });

  it("validates release and build ids at the template boundary", () => {
    expect(() =>
      renderEmitMetadataConfigMap({ releaseName: "BAD", buildId: BUILD, emitMetadataJson: json }),
    ).toThrow(/Invalid releaseName/);
    expect(() =>
      renderEmitMetadataConfigMap({
        releaseName: RELEASE,
        buildId: "bad build",
        emitMetadataJson: json,
      }),
    ).toThrow(/Invalid buildId/);
  });
});

describe("forward rollback cutover Job and emit-metadata ConfigMap naming", () => {
  it("mints fresh Job and ConfigMap names distinct from forward deploys and across sequences", () => {
    const forwardA = cutoverJobName(RELEASE, "buildA");
    const forwardB = cutoverJobName(RELEASE, "buildB");
    const rb1 = cutoverRollbackJobName(RELEASE, "buildB", "buildA", 1);
    const rb2 = cutoverRollbackJobName(RELEASE, "buildA", "buildB", 2);
    const rb3 = cutoverRollbackJobName(RELEASE, "buildB", "buildA", 3);

    expect(new Set([forwardA, forwardB, rb1, rb2, rb3]).size).toBe(5);
    // Max-length 40-char releaseName still fits comfortably within Kubernetes's 63-char limit.
    const maxRel = "a".repeat(40);
    expect(cutoverRollbackJobName(maxRel, "buildB", "buildA", 1).length).toBeLessThanOrEqual(61);
    // A forced re-run of the same rollback Job gets the same 63-char budget as a forced forward
    // Job: a 40-char release plus `-cutover-<12 hex>-force` would be 67.
    const forcedRollback = cutoverRollbackJobName(maxRel, "buildB", "buildA", 1, true);
    expect(forcedRollback).toHaveLength(63);
    expect(forcedRollback).toMatch(/-cutover-[0-9a-f]{12}-force$/);
    expect(forcedRollback).not.toBe(
      cutoverRollbackJobName(maxRel.slice(0, -1) + "z", "buildB", "buildA", 1, true),
    );

    const cmForward = emitMetadataConfigMapName(RELEASE, "buildA");
    const cmRb1 = emitMetadataConfigMapName(RELEASE, "buildA", {
      fromBuildId: "buildB",
      sequence: 1,
    });
    const cmRb3 = emitMetadataConfigMapName(RELEASE, "buildA", {
      fromBuildId: "buildB",
      sequence: 3,
    });
    expect(new Set([cmForward, cmRb1, cmRb3]).size).toBe(3);
    expect(cmRb1.length).toBeLessThanOrEqual(63);

    const jobYaml = renderCutoverJob({
      releaseName: RELEASE,
      buildId: "buildA",
      rollback: { fromBuildId: "buildB", sequence: 1 },
    });
    expect(jobYaml).toContain(
      `name: {{ if .Values.cutover.forcePromotion }}${cutoverRollbackJobName(RELEASE, "buildB", "buildA", 1, true)}{{ else }}${rb1}{{ end }}`,
    );
    expect(jobYaml).toContain('adapter-k8s.dev/build-id: "buildA"');
    expect(jobYaml).toContain('adapter-k8s.dev/rollback-from: "buildB"');
    expect(jobYaml).toContain('adapter-k8s.dev/rollback-sequence: "1"');
    expect(jobYaml).toContain(`name: ${cmRb1}`);

    const cmYaml = renderEmitMetadataConfigMap({
      releaseName: RELEASE,
      buildId: "buildA",
      emitMetadataJson: '{"buildId":"buildA"}',
      rollback: { fromBuildId: "buildB", sequence: 1 },
    });
    expect(cmYaml).toContain(`name: ${cmRb1}`);
  });

  it("renders a rollback-specific Role scoped to runRevert (HPA create, target HPA patch, outgoing HPA delete, EndpointSlice readiness, no pods/exec without retention, no GC deletes)", () => {
    const rbac = renderCutoverRbac({
      releaseName: RELEASE,
      namespace: NAMESPACE,
      readiness: [
        ...READINESS,
        {
          kind: "kubernetes-job-complete",
          object: {
            apiVersion: "batch/v1",
            resource: "jobs",
            name: `${RELEASE}-custom-check`,
            namespace: NAMESPACE,
          },
          timeoutSeconds: 60,
        },
      ],
      buildId: "buildA",
      rollback: { fromBuildId: "buildB" },
      pools: ["ssr", "api"],
      hasPortableOrigin: true,
      hasRoutingTier: true,
      hasEnvoyExtensionPolicy: true,
      gkeProjectId: "my-project",
    });

    expect(rbac.startsWith(VALUES_GATE)).toBe(true);
    expect(rbac).toMatch(
      /iam\.gke\.io\/gcp-service-account: "nextjs-cutover-[a-f0-9]{12}@my-project\.iam\.gserviceaccount\.com"/,
    );
    // HPA create (unscoped for `kubectl autoscale`), target-build HPA patch, outgoing-build HPA delete.
    expect(rbac).toContain('resources: ["horizontalpodautoscalers"]\n    verbs: ["get", "create"]');
    expect(rbac).toContain(
      'resources: ["horizontalpodautoscalers"]\n    verbs: ["patch"]\n    resourceNames: ["my-app-ssr-builda-hpa","my-app-api-builda-hpa"]',
    );
    expect(rbac).toContain(
      'resources: ["horizontalpodautoscalers"]\n    verbs: ["delete"]\n    resourceNames: ["my-app-ssr-buildb-hpa","my-app-api-buildb-hpa"]',
    );
    // P3-A2: waitPreviousBuildServing uses EndpointSlices, so pods/exec is absent without retention.
    expect(rbac).not.toContain('resources: ["pods/exec"]');
    expect(rbac).toContain(
      'apiGroups: ["discovery.k8s.io"]\n    resources: ["endpointslices"]\n    verbs: ["list"]',
    );
    // With build retention enabled, pods/exec is granted solely for /retention/index.json projection.
    const retentionRbac = renderCutoverRbac({
      releaseName: RELEASE,
      namespace: NAMESPACE,
      buildId: "buildA",
      rollback: { fromBuildId: "buildB" },
      pools: ["ssr"],
      hasRetention: true,
    });
    expect(retentionRbac).toContain('resources: ["pods/exec"]\n    verbs: ["create"]');
    // Scoped Deployment patch & scale to the two builds in play (+ routing tier).
    expect(rbac).toContain(
      'resources: ["deployments"]\n    verbs: ["patch"]\n    resourceNames: ["my-app-ssr-builda","my-app-api-builda","my-app-routing-service"]',
    );
    expect(rbac).toContain(
      'resources: ["deployments/scale"]\n    verbs: ["get","patch","update"]\n    resourceNames: ["my-app-ssr-builda","my-app-api-builda","my-app-ssr-buildb","my-app-api-buildb"]',
    );
    // Custom kubernetes-job-complete readiness adds read-only batch/jobs get (without forward GC delete).
    const rules = roleRules(rbac);
    expect(rules.get("batch/jobs")).toEqual(["get"]);
    expect(rules.get("services")).toEqual(["get", "patch"]);
    expect(rules.get("secrets")).toEqual(["get"]);
    // P3-C: deterministic dispatch Secrets are resourceName-scoped when not in external-secrets mode.
    const expectedDispatchSecrets = [
      internalSecretName(RELEASE, "buildA"),
      internalSecretName(RELEASE, "buildB"),
      legacyInternalSecretName(RELEASE),
    ];
    expect(rbac).toContain(
      `resources: ["secrets"]\n    verbs: ["get"]\n    resourceNames: ${JSON.stringify(expectedDispatchSecrets)}`,
    );
    // In external-secrets mode, overlays/managers may rename dispatch Secrets, so secrets get stays unscoped.
    const externalSecretsRollbackRbac = renderCutoverRbac({
      releaseName: RELEASE,
      namespace: NAMESPACE,
      buildId: "buildA",
      rollback: { fromBuildId: "buildB" },
      pools: ["ssr"],
      hasExternalSecrets: true,
    });
    expect(externalSecretsRollbackRbac).toContain(
      'resources: ["secrets"]\n    verbs: ["get"]\n  # State CM',
    );
    expect(externalSecretsRollbackRbac).not.toContain(expectedDispatchSecrets[0]!);
    expect(rules.has("policy/poddisruptionbudgets")).toBe(false);
    expect(rules.has("networking.k8s.io/networkpolicies")).toBe(false);
    expect(rules.has("external-secrets.io/externalsecrets")).toBe(false);
    expect(rules.has("networking.gke.io/healthcheckpolicies")).toBe(false);
    expect(rules.has("networking.gke.io/gcpbackendpolicies")).toBe(false);
    expect(rules.has("pods/log")).toBe(false);
    expect(rules.get("gateway.networking.k8s.io/httproutes")).toEqual(["get"]);
    expect(rules.get("discovery.k8s.io/endpointslices")).toEqual(["list"]);

    // Rollback RBAC requires target buildId and validates fromBuildId.
    expect(() =>
      renderCutoverRbac({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        rollback: { fromBuildId: "buildB" },
      }),
    ).toThrow(/requires the target buildId/);
    expect(() =>
      renderCutoverRbac({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        buildId: "buildA",
        rollback: { fromBuildId: "bad build" },
      }),
    ).toThrow(/Invalid buildId/);
  });
});
