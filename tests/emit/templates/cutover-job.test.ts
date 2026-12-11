// tests/emit/templates/cutover-job.test.ts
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

const cond = (
  apiVersion: string,
  resource: string,
  name: string,
  type: string,
  at: "parents" | "object" = "object",
) => ({
  kind: "kubernetes-condition" as const,
  object: { apiVersion, resource, name, namespace: NAMESPACE },
  conditionsAt: { kind: at },
  condition: {
    type,
    status: "True" as const,
    observedGeneration: "must-equal-metadata-generation" as const,
  },
  timeoutSeconds: 600,
});

const READINESS = [
  cond("gateway.networking.k8s.io/v1", "httproutes", "my-app-routes", "Accepted", "parents"),
  cond("gateway.networking.k8s.io/v1", "gateways", "my-app-gateway", "Programmed"),
  cond("cert-manager.io/v1", "certificates", "my-app-tls", "Ready"),
  {
    kind: "kubernetes-service-endpoints" as const,
    service: { name: "my-app-origin", namespace: NAMESPACE, port: 3000 },
    minimumReady: 1,
  },
];

const HOOK_MARKERS = [
  "argocd.argoproj.io/hook",
  "argocd.argoproj.io/hook-delete-policy",
  "argocd.argoproj.io/sync-wave",
  "helm.sh/hook",
  "helm.sh/hook-weight",
  "helm.sh/hook-delete-policy",
  "ttlSecondsAfterFinished",
];

const withoutComments = (yaml: string) =>
  yaml
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("#"))
    .join("\n");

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

describe("cutoverJobName / emitMetadataConfigMapName — deterministic idempotency keys", () => {
  it("mints <=63-char collision-resistant per-build, forced, and rollback Job/ConfigMap names alongside stable SA/Role names", () => {
    const digest = createHash("sha256").update(BUILD).digest("hex").slice(0, 12);
    expect(cutoverJobName(RELEASE, BUILD)).toBe(`${RELEASE}-cutover-${digest}`);
    expect(cutoverJobName(RELEASE, BUILD)).toBe(cutoverJobName(RELEASE, BUILD));
    expect(cutoverJobName(RELEASE, "buildm")).not.toBe(cutoverJobName(RELEASE, BUILD));

    const long = "b".repeat(120);
    expect(cutoverJobName(RELEASE, `${long}1`)).not.toBe(cutoverJobName(RELEASE, `${long}2`));

    const prefix = "a".repeat(39);
    const forced = cutoverJobName(prefix + "b", BUILD, true);
    expect(forced).toHaveLength(63);
    expect(forced).toMatch(/-cutover-[0-9a-f]{12}-force$/);
    expect(forced).not.toBe(cutoverJobName(prefix + "c", BUILD, true));

    const rb1 = cutoverRollbackJobName(RELEASE, "buildB", "buildA", 1);
    const rb2 = cutoverRollbackJobName(RELEASE, "buildA", "buildB", 2);
    const rb3 = cutoverRollbackJobName(RELEASE, "buildB", "buildA", 3);
    expect(
      new Set([cutoverJobName(RELEASE, "buildA"), cutoverJobName(RELEASE, "buildB"), rb1, rb2, rb3])
        .size,
    ).toBe(5);
    const maxRel = "a".repeat(40);
    expect(cutoverRollbackJobName(maxRel, "buildB", "buildA", 1).length).toBeLessThanOrEqual(61);
    const forcedRollback = cutoverRollbackJobName(maxRel, "buildB", "buildA", 1, true);
    expect(forcedRollback).toHaveLength(63);
    expect(forcedRollback).not.toBe(
      cutoverRollbackJobName(maxRel.slice(0, -1) + "z", "buildB", "buildA", 1, true),
    );

    const cmName = emitMetadataConfigMapName(RELEASE, BUILD);
    expect(cmName).toBe(
      sanitizeK8sName(
        `${RELEASE}-emit-meta-${BUILD}`,
        `-${createHash("sha256").update(BUILD).digest("hex").slice(0, 8)}`,
      ),
    );
    expect(cmName.length).toBeLessThanOrEqual(63);
    expect(emitMetadataConfigMapName(maxRel, "a".repeat(60))).not.toBe(
      emitMetadataConfigMapName(maxRel, "b".repeat(60)),
    );
    const cmRb1 = emitMetadataConfigMapName(RELEASE, "buildA", {
      fromBuildId: "buildB",
      sequence: 1,
    });
    const cmRb3 = emitMetadataConfigMapName(RELEASE, "buildA", {
      fromBuildId: "buildB",
      sequence: 3,
    });
    expect(new Set([emitMetadataConfigMapName(RELEASE, "buildA"), cmRb1, cmRb3]).size).toBe(3);

    expect(cutoverServiceAccountName(RELEASE)).toBe("my-app-cutover-sa");
    expect(cutoverRoleName(RELEASE)).toBe("my-app-cutover");
  });
});

describe("renderCutoverJob & renderEmitMetadataConfigMap", () => {
  it("renders a plain Flux-native per-build Job behind the values gate (no hooks/TTL, pod labels, downward-API namespace, hardened pod)", () => {
    const out = renderCutoverJob({ releaseName: RELEASE, buildId: BUILD });
    const body = withoutComments(out);

    expect(out.startsWith(VALUES_GATE)).toBe(true);
    expect(out.trimEnd().endsWith("{{- end }}")).toBe(true);
    expect(out).toContain("apiVersion: batch/v1");
    expect(out).toContain("kind: Job");
    expect(out).toContain(
      `  name: {{ if .Values.cutover.forcePromotion }}${cutoverJobName(RELEASE, BUILD, true)}{{ else }}${cutoverJobName(RELEASE, BUILD)}{{ end }}`,
    );
    expect(out).toContain(`adapter-k8s.dev/build-id: "${BUILD}"`);
    expect(out).toContain(`app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}`);

    for (const marker of HOOK_MARKERS) expect(body).not.toContain(marker);
    expect(body).not.toContain("ttlSeconds");
    const annotations = body.slice(body.indexOf("  annotations:")).split("\n").slice(1);
    const annotationKeys = annotations
      .slice(
        0,
        annotations.findIndex((l) => !/^ {4}\S/.test(l)),
      )
      .map((l) => l.trim().split(":")[0]);
    expect(annotationKeys).toEqual(["adapter-k8s.dev/build-id"]);
    expect(out).toContain("backoffLimit: 1");
    expect(out).toContain("restartPolicy: Never");

    const template = body.slice(body.indexOf("  template:"));
    expect(template).toContain(`app.kubernetes.io/name: "${RELEASE}"`);
    expect(template).toContain(`app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}`);
    expect(out).toContain(`serviceAccountName: ${cutoverServiceAccountName(RELEASE)}`);
    expect(out).toContain("fieldPath: metadata.namespace");
    expect(out).toContain(`value: ${EMIT_METADATA_MOUNT_PATH}`);
    expect(out).toContain(`mountPath: ${EMIT_METADATA_MOUNT_DIR}`);
    expect(out).toContain(`name: ${emitMetadataConfigMapName(RELEASE, BUILD)}`);
    expect(out).toContain("name: FORCE_PROMOTION");
    expect(out).toContain("{{ .Values.cutover.forcePromotion | quote }}");
    expect(out).toContain("image: {{ .Values.cutover.image | quote }}");
    expect(out).toContain("runAsNonRoot: true");
    expect(out).toContain("readOnlyRootFilesystem: true");
    expect(out).toContain('drop: ["ALL"]');
    expect(out).not.toContain("imagePullSecrets");
  });

  it("renders rollback Job & emit-metadata ConfigMap with prune protection and Helm-action escaping", () => {
    const json = JSON.stringify({ buildId: BUILD, poolTopology: ["ssr"] }, null, 2);
    const cm = renderEmitMetadataConfigMap({
      releaseName: RELEASE,
      buildId: BUILD,
      emitMetadataJson: json,
    });
    expect(cm.startsWith(VALUES_GATE)).toBe(true);
    expect(cm).toContain(`  name: ${emitMetadataConfigMapName(RELEASE, BUILD)}`);
    expect(cm).toContain(`app.kubernetes.io/version: "${sanitizeK8sName(BUILD)}"`);
    expect(cm).toContain("helm.sh/resource-policy: keep");
    expect(cm).toContain("argocd.argoproj.io/sync-options: Prune=false");
    expect(cm).toContain("kustomize.toolkit.fluxcd.io/prune: disabled");
    for (const line of json.split("\n")) expect(cm).toContain(`    ${line}`);

    const hostile = renderEmitMetadataConfigMap({
      releaseName: RELEASE,
      buildId: BUILD,
      emitMetadataJson: JSON.stringify({
        buildId: BUILD,
        note: '{{ index (lookup "v1" "Secret" "ns" "n").data "token" }}',
      }),
    });
    expect(hostile).toContain('{{ "{{" }}');
    expect(hostile).not.toContain("{{ index (lookup");

    const rb1 = cutoverRollbackJobName(RELEASE, "buildB", "buildA", 1);
    const cmRb1 = emitMetadataConfigMapName(RELEASE, "buildA", {
      fromBuildId: "buildB",
      sequence: 1,
    });
    const rbJob = renderCutoverJob({
      releaseName: RELEASE,
      buildId: "buildA",
      rollback: { fromBuildId: "buildB", sequence: 1 },
    });
    expect(rbJob).toContain(
      `name: {{ if .Values.cutover.forcePromotion }}${cutoverRollbackJobName(RELEASE, "buildB", "buildA", 1, true)}{{ else }}${rb1}{{ end }}`,
    );
    expect(rbJob).toContain('adapter-k8s.dev/rollback-from: "buildB"');
    expect(rbJob).toContain('adapter-k8s.dev/rollback-sequence: "1"');
    expect(rbJob).toContain(`name: ${cmRb1}`);
    expect(
      renderEmitMetadataConfigMap({
        releaseName: RELEASE,
        buildId: "buildA",
        emitMetadataJson: '{"buildId":"buildA"}',
        rollback: { fromBuildId: "buildB", sequence: 1 },
      }),
    ).toContain(`name: ${cmRb1}`);
  });

  it("renders imagePullSecrets when configured and validates releaseName, buildId, and pullSecrets across templates", () => {
    const withSecrets = renderCutoverJob({
      releaseName: RELEASE,
      buildId: BUILD,
      pullSecrets: ["regcred", "backup-regcred"],
    });
    expect(withSecrets).toContain(
      '      imagePullSecrets:\n        - name: "regcred"\n        - name: "backup-regcred"\n',
    );
    expect(withSecrets.split("    spec:\n")[1]!).toMatch(/^ {6}imagePullSecrets:$/m);
    expect(
      renderCutoverJob({ releaseName: RELEASE, buildId: BUILD, pullSecrets: [] }),
    ).not.toContain("imagePullSecrets");

    expect(() =>
      renderCutoverJob({ releaseName: RELEASE, buildId: BUILD, pullSecrets: ["BAD SECRET"] }),
    ).toThrow(/Invalid/);
    expect(() => renderCutoverJob({ releaseName: "BAD", buildId: BUILD })).toThrow(
      /Invalid releaseName/,
    );
    expect(() => renderCutoverJob({ releaseName: RELEASE, buildId: 'a"\nx: y' })).toThrow(
      /Invalid buildId/,
    );
    expect(() =>
      renderEmitMetadataConfigMap({ releaseName: "BAD", buildId: BUILD, emitMetadataJson: "{}" }),
    ).toThrow(/Invalid releaseName/);
    expect(() =>
      renderEmitMetadataConfigMap({
        releaseName: RELEASE,
        buildId: "bad build",
        emitMetadataJson: "{}",
      }),
    ).toThrow(/Invalid buildId/);
  });
});

describe("renderCutoverRbac — namespace-scoped, verb-minimal", () => {
  it("emits namespace-scoped SA/Role/RoleBinding with exact verb-minimal forward rules (no ClusterRole, no wildcards, no pods/exec) and optional GKE WI", () => {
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

    expect(out.startsWith(VALUES_GATE)).toBe(true);
    expect(out).toContain("kind: ServiceAccount");
    expect(out).toContain("kind: Role\n");
    expect(out).toContain("kind: RoleBinding");
    expect(out).not.toContain("ClusterRole");
    expect(out).not.toContain("customresourcedefinitions");
    expect(out).not.toContain("nodes");
    expect(out).toContain(`  kind: Role\n  name: ${cutoverRoleName(RELEASE)}`);
    expect(out).toContain(`    name: ${cutoverServiceAccountName(RELEASE)}`);
    expect(out).toMatch(
      /iam\.gke\.io\/gcp-service-account: "nextjs-cutover-[a-f0-9]{12}@my-project\.iam\.gserviceaccount\.com"/,
    );

    const rules = roleRules(out);
    const expected: Record<string, string[]> = {
      services: ["get", "list", "patch", "delete"],
      "apps/replicasets": ["list"],
      "apps/deployments": ["get", "list", "watch", "patch", "delete"],
      "apps/deployments/scale": ["get", "patch", "update"],
      "autoscaling/horizontalpodautoscalers": ["get", "list", "patch", "delete"],
      pods: ["get", "list", "patch"],
      "pods/log": ["get"],
      "batch/jobs": ["get", "list", "watch", "delete"],
      configmaps: ["get", "list", "create", "update", "patch", "delete"],
      secrets: ["get", "list", "delete"],
      "policy/poddisruptionbudgets": ["get", "list", "delete"],
      "networking.gke.io/healthcheckpolicies": ["get", "list", "delete"],
      "networking.gke.io/gcpbackendpolicies": ["get", "list", "delete"],
      "gateway.envoyproxy.io/envoyextensionpolicies": ["get", "patch"],
      "networking.k8s.io/networkpolicies": ["list", "delete"],
      "gateway.networking.k8s.io/httproutes": ["get"],
      "gateway.networking.k8s.io/gateways": ["get"],
      "cert-manager.io/certificates": ["get"],
      "discovery.k8s.io/endpointslices": ["list"],
    };
    expect(Object.fromEntries(rules)).toEqual(
      Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, v.sort()])),
    );
    expect(out).toContain(
      'verbs: ["patch"]\n    resourceNames: ["my-app-ssr","my-app-api","my-app-origin"]',
    );
    expect(out).not.toContain('resources: ["pods/exec"]');
    expect(out).not.toContain('resources: ["*"]');
    for (const verbs of rules.values()) expect(verbs).not.toContain("*");
  });

  it("omits unused controller APIs/GKE annotation by default and derives read-only rules for custom namespaced readiness APIs", () => {
    const bare = renderCutoverRbac({ releaseName: RELEASE, namespace: NAMESPACE });
    expect(bare).not.toContain("iam.gke.io");
    const bareRules = roleRules(bare);
    for (const omitted of [
      "networking.gke.io/healthcheckpolicies",
      "gateway.envoyproxy.io/envoyextensionpolicies",
      "gateway.networking.k8s.io/httproutes",
      "cert-manager.io/certificates",
      "discovery.k8s.io/endpointslices",
    ]) {
      expect(bareRules.has(omitted)).toBe(false);
    }

    const custom = roleRules(
      renderCutoverRbac({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        readiness: [cond("routing.example.io/v1", "routingpolicies", "my-app-routing", "Ready")],
      }),
    );
    expect(custom.get("routing.example.io/routingpolicies")).toEqual(["get"]);
  });

  it("renders rollback-scoped Role (HPA create/patch/delete, EndpointSlice readiness, retention pods/exec, external-secrets scope, no GC deletes)", () => {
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
    expect(rbac).toContain('resources: ["horizontalpodautoscalers"]\n    verbs: ["get", "create"]');
    expect(rbac).toContain(
      'resources: ["horizontalpodautoscalers"]\n    verbs: ["patch"]\n    resourceNames: ["my-app-ssr-builda-hpa","my-app-api-builda-hpa"]',
    );
    expect(rbac).toContain(
      'resources: ["horizontalpodautoscalers"]\n    verbs: ["delete"]\n    resourceNames: ["my-app-ssr-buildb-hpa","my-app-api-buildb-hpa"]',
    );
    expect(rbac).not.toContain('resources: ["pods/exec"]');
    expect(rbac).toContain(
      'resources: ["deployments"]\n    verbs: ["patch"]\n    resourceNames: ["my-app-ssr-builda","my-app-api-builda","my-app-routing-service"]',
    );
    expect(rbac).toContain(
      'resources: ["deployments/scale"]\n    verbs: ["get","patch","update"]\n    resourceNames: ["my-app-ssr-builda","my-app-api-builda","my-app-ssr-buildb","my-app-api-buildb"]',
    );

    const rules = roleRules(rbac);
    expect(rules.get("batch/jobs")).toEqual(["get"]);
    expect(rules.get("services")).toEqual(["get", "patch"]);
    expect(rules.get("secrets")).toEqual(["get"]);
    expect(rules.get("gateway.networking.k8s.io/httproutes")).toEqual(["get"]);
    expect(rules.get("discovery.k8s.io/endpointslices")).toEqual(["list"]);
    for (const forbidden of [
      "policy/poddisruptionbudgets",
      "networking.k8s.io/networkpolicies",
      "external-secrets.io/externalsecrets",
      "networking.gke.io/healthcheckpolicies",
      "networking.gke.io/gcpbackendpolicies",
      "pods/log",
    ]) {
      expect(rules.has(forbidden)).toBe(false);
    }

    const expectedDispatchSecrets = [
      internalSecretName(RELEASE, "buildA"),
      internalSecretName(RELEASE, "buildB"),
      legacyInternalSecretName(RELEASE),
    ];
    expect(rbac).toContain(
      `resources: ["secrets"]\n    verbs: ["get"]\n    resourceNames: ${JSON.stringify(expectedDispatchSecrets)}`,
    );

    expect(
      renderCutoverRbac({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        buildId: "buildA",
        rollback: { fromBuildId: "buildB" },
        pools: ["ssr"],
        hasRetention: true,
      }),
    ).toContain('resources: ["pods/exec"]\n    verbs: ["create"]');

    const extSecrets = renderCutoverRbac({
      releaseName: RELEASE,
      namespace: NAMESPACE,
      buildId: "buildA",
      rollback: { fromBuildId: "buildB" },
      pools: ["ssr"],
      hasExternalSecrets: true,
    });
    expect(extSecrets).toContain('resources: ["secrets"]\n    verbs: ["get"]\n  # State CM');
    expect(extSecrets).not.toContain(expectedDispatchSecrets[0]!);
  });

  it("rejects out-of-namespace readiness, missing rollback target buildId, and invalid names", () => {
    const baseCond = READINESS[0]!;
    expect(() =>
      renderCutoverRbac({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        readiness: [{ ...baseCond, object: { ...baseCond.object, namespace: "network" } }],
      }),
    ).toThrow(/Cross-namespace readiness.*ClusterRole/i);
    expect(() =>
      renderCutoverRbac({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        readiness: [{ ...baseCond, object: { ...baseCond.object, namespace: undefined } }],
      }),
    ).toThrow(/has no namespace.*cluster-scoped/i);
    expect(() => renderCutoverRbac({ releaseName: "Bad_Release", namespace: NAMESPACE })).toThrow(
      /Invalid releaseName/,
    );
    expect(() => renderCutoverRbac({ releaseName: RELEASE, namespace: "Bad_NS" })).toThrow(
      /Invalid namespace/,
    );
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
