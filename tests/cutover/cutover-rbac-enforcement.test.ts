import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/cli/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/exec.js")>();
  return {
    ...actual,
    execCapture: vi.fn(),
    execOrThrow: vi.fn(),
    execCaptureStdin: vi.fn(),
  };
});

import {
  execCapture,
  execCaptureStdin,
  execOrThrow,
  type ExecCaptureResult,
} from "../../src/cli/exec.js";
import { jobMain } from "../../src/cutover/job-main.js";
import { renderCutoverRbac } from "../../src/emit/templates/cutover-job.js";
import {
  ADAPTER_RELEASE_LABEL,
  poolResourceNames,
  sanitizeK8sName,
  stablePoolResourceNames,
} from "../../src/emit/templates/utils.js";
import {
  internalSecretName,
  INTERNAL_SECRET_KEY,
} from "../../src/emit/templates/internal-secret.js";
import {
  ROUTING_MANIFEST_VOLUME_NAME,
  routingManifestSnapshotName,
  routingServiceDeploymentName,
} from "../../src/emit/templates/routing-manifest-configmap.js";
import { compositionPlanConfigMapName } from "../../src/emit/templates/composition-plan-configmap.js";
import { retentionName } from "../../src/emit/templates/retention.js";
import { routeExtJobName } from "../../src/emit/templates/route-ext-update-job.js";
import { RETAINED_STABLE_POOL_LABEL } from "../../src/cli/stable-pool-resources.js";
import { inventorySignature } from "../../src/retention.js";
import {
  COMPOSITION_PLAN_API_VERSION,
  COMPOSITION_PLAN_KIND,
  canonicalCompositionPlanJson,
  fingerprintCompositionPlan,
  type CompositionPlan,
  type RoutingReadiness,
} from "../../src/composition-plan/index.js";

const RELEASE = "my-app";
const NAMESPACE = "apps";
const BUILD_A = "buildA";
const BUILD_B = "buildB";
const BUILD_OLD = "buildOld";
const POOL = "ssr";

const ok = (stdout = ""): ExecCaptureResult => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr = ""): ExecCaptureResult => ({ exitCode: 1, stdout: "", stderr });

interface RbacRule {
  apiGroups: string[];
  resources: string[];
  verbs: string[];
  resourceNames?: string[];
}

interface RbacRequest {
  apiGroup: string;
  resource: string;
  verb: string;
  name?: string;
}

interface RecordedKubectlCall {
  fn: "execCapture" | "execOrThrow" | "execCaptureStdin";
  args: string[];
  stdin?: string;
}

/**
 * Parse every PolicyRule from the `kind: Role` document emitted by `renderCutoverRbac`.
 * Throws if any rule uses wildcards or cannot be parsed cleanly.
 */
function parseRoleRules(rbacYaml: string): RbacRule[] {
  const docs = rbacYaml
    .replace(/^\{\{-.*\}\}\n?/gm, "")
    .split(/^---$/m)
    .map((d) => d.trim())
    .filter(Boolean);
  const roleDoc = docs.find((d) => /^kind:\s*Role$/m.test(d));
  if (!roleDoc) throw new Error("Rendered RBAC YAML contains no kind: Role document");

  const rules: RbacRule[] = [];
  const lines = roleDoc.split("\n");
  let current: Partial<RbacRule> | null = null;
  const flush = () => {
    if (!current) return;
    if (!current.apiGroups || !current.resources || !current.verbs) {
      throw new Error(`Incomplete RBAC rule: ${JSON.stringify(current)}`);
    }
    rules.push(current as RbacRule);
    current = null;
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const apiGroupsMatch = line.match(/^-\s*apiGroups:\s*(\[.*\])$/);
    if (apiGroupsMatch) {
      flush();
      current = { apiGroups: JSON.parse(apiGroupsMatch[1]!) as string[] };
      continue;
    }
    if (!current) continue;
    const resourcesMatch = line.match(/^resources:\s*(\[.*\])$/);
    if (resourcesMatch) {
      current.resources = JSON.parse(resourcesMatch[1]!) as string[];
      continue;
    }
    const verbsMatch = line.match(/^verbs:\s*(\[.*\])$/);
    if (verbsMatch) {
      current.verbs = JSON.parse(verbsMatch[1]!) as string[];
      continue;
    }
    const namesMatch = line.match(/^resourceNames:\s*(\[.*\])$/);
    if (namesMatch) {
      current.resourceNames = JSON.parse(namesMatch[1]!) as string[];
      continue;
    }
  }
  flush();
  if (rules.length === 0) throw new Error("Parsed zero rules from Role YAML");
  return rules;
}

/** Exact Kubernetes RBAC evaluation (no wildcards; `resourceNames` never authorizes `create` or collection `list`). */
function isAuthorized(rules: readonly RbacRule[], req: RbacRequest): boolean {
  for (const rule of rules) {
    if (!rule.apiGroups.includes(req.apiGroup)) continue;
    if (!rule.resources.includes(req.resource)) continue;
    if (!rule.verbs.includes(req.verb)) continue;
    if (rule.resourceNames && rule.resourceNames.length > 0) {
      // Kubernetes RBAC cannot match `create` or unnamed collection requests against resourceNames.
      if (req.verb === "create" || req.name === undefined) continue;
      if (!rule.resourceNames.includes(req.name)) continue;
    }
    return true;
  }
  return false;
}

function normalizeResourceType(raw: string): { apiGroup: string; resource: string } {
  const lower = raw.toLowerCase();
  const table: Record<string, { apiGroup: string; resource: string }> = {
    service: { apiGroup: "", resource: "services" },
    services: { apiGroup: "", resource: "services" },
    svc: { apiGroup: "", resource: "services" },
    deployment: { apiGroup: "apps", resource: "deployments" },
    deployments: { apiGroup: "apps", resource: "deployments" },
    replicaset: { apiGroup: "apps", resource: "replicasets" },
    replicasets: { apiGroup: "apps", resource: "replicasets" },
    hpa: { apiGroup: "autoscaling", resource: "horizontalpodautoscalers" },
    horizontalpodautoscaler: { apiGroup: "autoscaling", resource: "horizontalpodautoscalers" },
    horizontalpodautoscalers: { apiGroup: "autoscaling", resource: "horizontalpodautoscalers" },
    pod: { apiGroup: "", resource: "pods" },
    pods: { apiGroup: "", resource: "pods" },
    endpointslice: { apiGroup: "discovery.k8s.io", resource: "endpointslices" },
    endpointslices: { apiGroup: "discovery.k8s.io", resource: "endpointslices" },
    "endpointslices.discovery.k8s.io": {
      apiGroup: "discovery.k8s.io",
      resource: "endpointslices",
    },
    secret: { apiGroup: "", resource: "secrets" },
    secrets: { apiGroup: "", resource: "secrets" },
    configmap: { apiGroup: "", resource: "configmaps" },
    configmaps: { apiGroup: "", resource: "configmaps" },
    job: { apiGroup: "batch", resource: "jobs" },
    jobs: { apiGroup: "batch", resource: "jobs" },
    poddisruptionbudget: { apiGroup: "policy", resource: "poddisruptionbudgets" },
    poddisruptionbudgets: { apiGroup: "policy", resource: "poddisruptionbudgets" },
    networkpolicy: { apiGroup: "networking.k8s.io", resource: "networkpolicies" },
    networkpolicies: { apiGroup: "networking.k8s.io", resource: "networkpolicies" },
    envoyextensionpolicy: {
      apiGroup: "gateway.envoyproxy.io",
      resource: "envoyextensionpolicies",
    },
    envoyextensionpolicies: {
      apiGroup: "gateway.envoyproxy.io",
      resource: "envoyextensionpolicies",
    },
    "envoyextensionpolicies.gateway.envoyproxy.io": {
      apiGroup: "gateway.envoyproxy.io",
      resource: "envoyextensionpolicies",
    },
    externalsecret: { apiGroup: "external-secrets.io", resource: "externalsecrets" },
    externalsecrets: { apiGroup: "external-secrets.io", resource: "externalsecrets" },
    "externalsecrets.external-secrets.io": {
      apiGroup: "external-secrets.io",
      resource: "externalsecrets",
    },
    healthcheckpolicy: { apiGroup: "networking.gke.io", resource: "healthcheckpolicies" },
    healthcheckpolicies: { apiGroup: "networking.gke.io", resource: "healthcheckpolicies" },
    "healthcheckpolicies.networking.gke.io": {
      apiGroup: "networking.gke.io",
      resource: "healthcheckpolicies",
    },
    gcpbackendpolicy: { apiGroup: "networking.gke.io", resource: "gcpbackendpolicies" },
    gcpbackendpolicies: { apiGroup: "networking.gke.io", resource: "gcpbackendpolicies" },
    "gcpbackendpolicies.networking.gke.io": {
      apiGroup: "networking.gke.io",
      resource: "gcpbackendpolicies",
    },
  };
  const found = table[lower];
  if (!found) {
    throw new Error(`Unmapped kubectl resource type in RBAC audit: ${JSON.stringify(raw)}`);
  }
  return found;
}

function manifestObjectToResource(stdin: string): {
  apiGroup: string;
  resource: string;
  name?: string;
} {
  const parsed = JSON.parse(stdin) as {
    apiVersion?: string;
    kind?: string;
    metadata?: { name?: string };
  };
  if (!parsed.kind) throw new Error(`Stdin manifest missing kind: ${stdin.slice(0, 120)}`);
  const base = normalizeResourceType(parsed.kind);
  return { ...base, ...(parsed.metadata?.name ? { name: parsed.metadata.name } : {}) };
}

function splitTypeAndName(arg: string): { type: string; name?: string } {
  const slash = arg.indexOf("/");
  if (slash === -1) return { type: arg };
  return { type: arg.slice(0, slash), name: arg.slice(slash + 1) };
}

/** Extract positional arguments after `args[0]` (skipping flags and their values, stopping at `--`). */
function positionalArgs(args: string[]): string[] {
  const flagsWithValue = new Set([
    "-n",
    "--namespace",
    "-l",
    "--selector",
    "-o",
    "--output",
    "-p",
    "--patch",
    "-c",
    "--container",
    "-f",
    "--filename",
    "--type",
    "--field-manager",
    "--timeout",
    "--for",
    "--replicas",
    "--name",
    "--min",
    "--max",
    "--cpu",
    "--raw",
    "--tail",
  ]);
  const out: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") break;
    if (token.startsWith("-")) {
      if (!token.includes("=") && flagsWithValue.has(token)) i++;
      continue;
    }
    out.push(token);
  }
  return out;
}

/**
 * Translate a recorded `kubectl` invocation into the exact RBAC `(apiGroup, resource, verb, name?)`
 * checks kube-apiserver enforces. Fails loudly on any unrecognized kubectl verb so new calls
 * cannot slip past the RBAC audit silently.
 */
function kubectlCallToRbacRequests(call: RecordedKubectlCall): RbacRequest[] {
  const { args, stdin } = call;
  const sub = args[0];

  if (sub === "get") {
    const rawIdx = args.indexOf("--raw");
    if (rawIdx !== -1) {
      const rawPath = (args[rawIdx + 1] ?? "").split("?")[0]!;
      const coreMatch = rawPath.match(/^\/api\/v1\/namespaces\/[^/]+\/([^/]+)(?:\/([^/]+))?$/);
      if (coreMatch) {
        return [
          {
            apiGroup: "",
            resource: coreMatch[1]!,
            verb: coreMatch[2] ? "get" : "list",
            ...(coreMatch[2] ? { name: decodeURIComponent(coreMatch[2]) } : {}),
          },
        ];
      }
      const groupMatch = rawPath.match(
        /^\/apis\/([^/]+)\/[^/]+\/namespaces\/[^/]+\/([^/]+)(?:\/([^/]+))?$/,
      );
      if (groupMatch) {
        return [
          {
            apiGroup: groupMatch[1]!,
            resource: groupMatch[2]!,
            verb: groupMatch[3] ? "get" : "list",
            ...(groupMatch[3] ? { name: decodeURIComponent(groupMatch[3]) } : {}),
          },
        ];
      }
      throw new Error(`Unrecognized kubectl get --raw path: ${rawPath}`);
    }
    const pos = positionalArgs(args);
    if (pos.length === 0) throw new Error(`kubectl get missing resource: ${JSON.stringify(args)}`);
    const first = splitTypeAndName(pos[0]!);
    const { apiGroup, resource } = normalizeResourceType(first.type);
    const name = first.name ?? pos[1];
    return [{ apiGroup, resource, verb: name ? "get" : "list", ...(name ? { name } : {}) }];
  }

  if (sub === "patch" || sub === "annotate" || sub === "label") {
    const pos = positionalArgs(args);
    const first = splitTypeAndName(pos[0] ?? "");
    const { apiGroup, resource } = normalizeResourceType(first.type);
    const name = first.name ?? pos[1];
    if (!name) throw new Error(`kubectl ${sub} missing object name: ${JSON.stringify(args)}`);
    return [{ apiGroup, resource, verb: "patch", name }];
  }

  if (sub === "delete") {
    const pos = positionalArgs(args);
    const first = splitTypeAndName(pos[0] ?? "");
    const { apiGroup, resource } = normalizeResourceType(first.type);
    const name = first.name ?? pos[1];
    if (!name) throw new Error(`kubectl delete missing object name: ${JSON.stringify(args)}`);
    return [{ apiGroup, resource, verb: "delete", name }];
  }

  if (sub === "scale") {
    const pos = positionalArgs(args);
    const first = splitTypeAndName(pos[0] ?? "");
    const { apiGroup, resource } = normalizeResourceType(first.type);
    const name = first.name ?? pos[1];
    if (!name) throw new Error(`kubectl scale missing object name: ${JSON.stringify(args)}`);
    return [
      { apiGroup, resource: `${resource}/scale`, verb: "get", name },
      { apiGroup, resource: `${resource}/scale`, verb: "patch", name },
      { apiGroup, resource: `${resource}/scale`, verb: "update", name },
    ];
  }

  if (sub === "autoscale") {
    const pos = positionalArgs(args);
    const first = splitTypeAndName(pos[0] ?? "");
    const { apiGroup, resource } = normalizeResourceType(first.type);
    const deployName = first.name ?? pos[1];
    if (!deployName) throw new Error(`kubectl autoscale missing target: ${JSON.stringify(args)}`);
    return [
      { apiGroup, resource, verb: "get", name: deployName },
      // `create` intentionally has no `name`: K8s RBAC forbids scoping `create` by resourceNames.
      { apiGroup: "autoscaling", resource: "horizontalpodautoscalers", verb: "create" },
    ];
  }

  if (sub === "rollout" && args[1] === "status") {
    const pos = positionalArgs(args.slice(1));
    const first = splitTypeAndName(pos[0] ?? "");
    const { apiGroup, resource } = normalizeResourceType(first.type);
    const name = first.name ?? pos[1];
    if (!name) throw new Error(`kubectl rollout status missing target: ${JSON.stringify(args)}`);
    return [
      { apiGroup, resource, verb: "get", name },
      { apiGroup, resource, verb: "list" },
      { apiGroup, resource, verb: "watch" },
    ];
  }

  if (sub === "wait") {
    const pos = positionalArgs(args);
    const first = splitTypeAndName(pos[0] ?? "");
    const { apiGroup, resource } = normalizeResourceType(first.type);
    const name = first.name ?? pos[1];
    if (!name) throw new Error(`kubectl wait missing target: ${JSON.stringify(args)}`);
    return [
      { apiGroup, resource, verb: "get", name },
      { apiGroup, resource, verb: "list" },
      { apiGroup, resource, verb: "watch" },
    ];
  }

  if (sub === "exec") {
    const pos = positionalArgs(args);
    const podName = pos[0];
    if (!podName) throw new Error(`kubectl exec missing pod name: ${JSON.stringify(args)}`);
    return [
      { apiGroup: "", resource: "pods", verb: "get", name: podName },
      { apiGroup: "", resource: "pods/exec", verb: "create", name: podName },
    ];
  }

  if (sub === "logs") {
    const pos = positionalArgs(args);
    const podName = pos[0];
    if (!podName) throw new Error(`kubectl logs missing pod name: ${JSON.stringify(args)}`);
    return [{ apiGroup: "", resource: "pods/log", verb: "get", name: podName }];
  }

  if (sub === "create" || sub === "replace" || sub === "apply") {
    if (!stdin) throw new Error(`kubectl ${sub} expected stdin manifest: ${JSON.stringify(args)}`);
    const { apiGroup, resource, name } = manifestObjectToResource(stdin);
    if (sub === "create") return [{ apiGroup, resource, verb: "create" }];
    if (sub === "replace") {
      if (!name) throw new Error(`kubectl replace manifest missing metadata.name`);
      return [{ apiGroup, resource, verb: "update", name }];
    }
    // `kubectl apply` reads, creates if absent, or patches if present.
    if (!name) throw new Error(`kubectl apply manifest missing metadata.name`);
    return [
      { apiGroup, resource, verb: "get", name },
      { apiGroup, resource, verb: "create" },
      { apiGroup, resource, verb: "patch", name },
    ];
  }

  throw new Error(`Unrecognized kubectl invocation in RBAC audit: kubectl ${args.join(" ")}`);
}

function findUnauthorizedCalls(
  rbacYaml: string,
  calls: readonly RecordedKubectlCall[],
): Array<{ call: RecordedKubectlCall; request: RbacRequest }> {
  const rules = parseRoleRules(rbacYaml);
  const denied: Array<{ call: RecordedKubectlCall; request: RbacRequest }> = [];
  for (const call of calls) {
    for (const request of kubectlCallToRbacRequests(call)) {
      if (!isAuthorized(rules, request)) {
        denied.push({ call, request });
      }
    }
  }
  return denied;
}

function makeCompositionPlan(buildId: string): CompositionPlan {
  const readiness: RoutingReadiness[] = [
    {
      kind: "kubernetes-condition",
      object: {
        apiVersion: "gateway.networking.k8s.io/v1",
        resource: "httproutes",
        name: `${RELEASE}-route`,
        namespace: NAMESPACE,
      },
      conditionsAt: { kind: "parents" },
      condition: {
        type: "Accepted",
        status: "True",
        observedGeneration: "must-equal-metadata-generation",
      },
      timeoutSeconds: 30,
    },
    {
      kind: "kubernetes-service-endpoints",
      service: { name: `${RELEASE}-${POOL}`, namespace: NAMESPACE, port: 3000 },
      minimumReady: 1,
    },
  ];
  return {
    apiVersion: COMPOSITION_PLAN_API_VERSION,
    kind: COMPOSITION_PLAN_KIND,
    metadata: {
      releaseName: RELEASE,
      namespace: NAMESPACE,
      buildId,
    },
    target: {
      fingerprint: `sha256:${"a".repeat(64)}`,
      identity: { kind: "unverified", requireExplicitConfirmation: true },
      access: { kind: "kubeconfig-current-context", requireExplicitConfirmation: true },
      registry: {
        repository: "ghcr.io/org",
        authentication: { kind: "ambient-credentials" },
        digestLookup: { kind: "oci-distribution" },
      },
    },
    requirements: {
      kubernetes: { minimumVersion: "1.33.0", resources: [] },
    },
    operations: {
      resources: {
        objects: [
          {
            apiVersion: "gateway.envoyproxy.io/v1alpha1",
            kind: "EnvoyExtensionPolicy",
            resource: "envoyextensionpolicies",
            metadata: { name: `${RELEASE}-routing-extproc`, namespace: NAMESPACE },
          },
        ],
        readiness,
      },
      network: {
        podCidrs: { kind: "static", cidrs: ["10.42.0.0/16"] },
        nodeCidrs: { kind: "static", cidrs: ["10.0.0.0/24"] },
        missingSourcePolicy: "fail",
      },
      cache: { kind: "none" },
      cdn: { kind: "none" },
      routing: {
        protocol: "envoy-ext-proc-v3",
        failurePolicy: "closed",
        registration: { kind: "none" },
        dataplane: {
          kind: "external-ext-proc",
          transport: "h2c",
          readiness: [],
        },
      },
      diagnostics: [],
      logs: [],
      cleanup: {
        kubernetes: { strategy: "adapter-release-v1", contributedObjects: [] },
        external: [],
        retained: [],
      },
    },
  };
}

function makePlanConfigMap(buildId: string): string {
  const plan = makeCompositionPlan(buildId);
  return JSON.stringify({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: compositionPlanConfigMapName(RELEASE, buildId),
      namespace: NAMESPACE,
      annotations: { "adapter-k8s.dev/composition-digest": fingerprintCompositionPlan(plan) },
    },
    data: { "plan.json": canonicalCompositionPlanJson(plan) },
  });
}

function makeRetentionInventoryCm(buildId: string, secret: string): string {
  const payload = JSON.stringify({
    buildId,
    deploymentId: `dep-${buildId}`,
    defaultPool: POOL,
    pools: [POOL],
    gracePeriodSeconds: 60,
    assets: [`/_next/static/immutable/${buildId}.js`],
    actions: [],
  });
  return JSON.stringify({
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: retentionName(RELEASE, buildId),
      namespace: NAMESPACE,
      labels: {
        "app.kubernetes.io/name": RELEASE,
        "app.kubernetes.io/component": "retained-build-inventory",
      },
    },
    data: {
      "inventory.json": payload,
      signature: inventorySignature(payload, secret),
    },
  });
}

let tmpDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-rbac-audit-"));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/**
 * The emit-metadata.json the Job mounts. A "rollback" bundle rolls BUILD_B back to BUILD_A; a
 * "forward" bundle deploys BUILD_B over BUILD_A. Each test overrides only the gate facts it is about.
 */
function emitMetadata(kind: "rollback" | "forward", overrides: Record<string, unknown> = {}) {
  const [buildId, previousBuildId] = kind === "rollback" ? [BUILD_A, BUILD_B] : [BUILD_B, BUILD_A];
  return {
    emitVersion: 1,
    buildId,
    previousBuildId,
    previousDefaultPool: POOL,
    previousPoolTopology: [POOL],
    releaseName: RELEASE,
    namespace: NAMESPACE,
    registry: "ghcr.io/org",
    digests: {},
    cdnTag: `build-${(kind === "rollback" ? "0" : "1").repeat(64)}`,
    poolTopology: [POOL],
    defaultPool: POOL,
    targetPlatforms: { [buildId]: "linux/amd64" },
    secretsMode: "sops",
    cutover: "job",
    cutoverContractVersion: 2,
    ...(kind === "rollback"
      ? {
          cutoverCapabilities: ["rollback-v1"],
          rollback: { fromBuildId: BUILD_B, toBuildId: BUILD_A, sequence: 1 },
        }
      : {}),
    hasRouteExtJob: false,
    hasEnvoyExtensionPolicy: true,
    cdnEnabled: false,
    hasPortableOrigin: true,
    hasRoutingTier: true,
    hasHealthCheckPolicy: false,
    ...overrides,
  };
}
/** Run the real Job entrypoint against the mounted metadata; resolves with its exit code. */
function runJob(
  kind: "rollback" | "forward",
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const metaPath = path.join(tmpDir, `${kind}-meta.json`);
  writeFileSync(metaPath, JSON.stringify(emitMetadata(kind, overrides)));
  return jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE });
}
type RbacOptions = Parameters<typeof renderCutoverRbac>[0];
/** The Role a rollback bundle (BUILD_B -> BUILD_A) renders for its Job. */
const rollbackRole = (options: Partial<RbacOptions> = {}): string =>
  renderCutoverRbac({
    releaseName: RELEASE,
    namespace: NAMESPACE,
    buildId: BUILD_A,
    rollback: { fromBuildId: BUILD_B },
    pools: [POOL],
    hasRoutingTier: true,
    hasRetention: false,
    ...options,
  });
/** The Role BUILD_B's FORWARD bundle renders — what a rollback Job must not be able to borrow. */
const forwardRole = (options: Partial<RbacOptions> = {}): string =>
  renderCutoverRbac({
    releaseName: RELEASE,
    namespace: NAMESPACE,
    buildId: BUILD_B,
    pools: [POOL],
    hasPortableOrigin: true,
    hasRetention: false,
    hasEnvoyExtensionPolicy: true,
    ...options,
  });
/** Whether a recorded kubectl call's leading argv matches `prefix`. */
const ran = (calls: RecordedKubectlCall[], ...prefix: string[]): boolean =>
  calls.some((call) => prefix.every((arg, index) => call.args[index] === arg));
const ENVOY_POLICY = "envoyextensionpolicies.gateway.envoyproxy.io";

function setupRollbackFakeCluster(opts: {
  targetHpaExists: boolean;
  routingMountsSnapshot: boolean;
  enableRetention: boolean;
  includeCompositionPlan: boolean;
  gkeNegName?: string;
  cdnTags?: Record<string, string>;
}): { calls: RecordedKubectlCall[] } {
  const calls: RecordedKubectlCall[] = [];
  const targetNames = poolResourceNames(RELEASE, POOL, BUILD_A);
  const currentNames = poolResourceNames(RELEASE, POOL, BUILD_B);
  const routingDeploy = routingServiceDeploymentName(RELEASE);
  const targetSecret = internalSecretName(RELEASE, BUILD_A);
  const currentSecret = internalSecretName(RELEASE, BUILD_B);
  const targetSnap = routingManifestSnapshotName(RELEASE, BUILD_A);
  const currentSnap = routingManifestSnapshotName(RELEASE, BUILD_B);
  const stateCmName = `${RELEASE}-adapter-state`;
  const secretA = "secret-value-build-a";
  const secretB = "secret-value-build-b";
  let retentionIndexJson: string | null = null;

  const stateJson = JSON.stringify({
    buildId: BUILD_B,
    previousBuildId: BUILD_A,
    poolTopologies: { [BUILD_B]: [POOL], [BUILD_A]: [POOL] },
    defaultPools: { [BUILD_B]: POOL, [BUILD_A]: POOL },
    targetPlatforms: { [BUILD_B]: "linux/amd64", [BUILD_A]: "linux/amd64" },
    ...(opts.cdnTags ? { cdnTags: opts.cdnTags } : {}),
    ...(opts.includeCompositionPlan
      ? {
          compositionPlans: {
            [BUILD_B]: {
              digest: fingerprintCompositionPlan(makeCompositionPlan(BUILD_B)),
              targetFingerprint: `sha256:${"a".repeat(64)}`,
            },
            [BUILD_A]: {
              digest: fingerprintCompositionPlan(makeCompositionPlan(BUILD_A)),
              targetFingerprint: `sha256:${"a".repeat(64)}`,
            },
          },
        }
      : {}),
    generation: 4,
  });

  const handle = async (
    fn: RecordedKubectlCall["fn"],
    cmd: string,
    args: string[],
    stdin?: string,
  ): Promise<ExecCaptureResult> => {
    if (cmd !== "kubectl") {
      throw new Error(`Unexpected non-kubectl command in cluster-only job test: ${cmd}`);
    }
    calls.push({ fn, args: [...args], ...(stdin !== undefined ? { stdin } : {}) });

    const sub = args[0];
    if (sub === "get" && args[1] === "--raw") {
      const rawPath = args[2] ?? "";
      if (rawPath.includes("/httproutes/")) {
        return ok(
          JSON.stringify({
            metadata: { generation: 2 },
            status: {
              parents: [
                {
                  parentRef: { name: `${RELEASE}-gateway` },
                  conditions: [{ type: "Accepted", status: "True", observedGeneration: 2 }],
                },
              ],
            },
          }),
        );
      }
      if (rawPath.includes("/endpointslices")) {
        return ok(
          JSON.stringify({
            items: [{ endpoints: [{ addresses: ["10.0.0.1"], conditions: { ready: true } }] }],
          }),
        );
      }
      return fail(`unhandled raw path ${rawPath}`);
    }

    if (sub === "get" && args[1] === "configmap") {
      const name = args[2];
      if (name === stateCmName) {
        return ok(
          JSON.stringify({
            metadata: { name: stateCmName, resourceVersion: "42" },
            data: { "state.json": stateJson },
          }),
        );
      }
      if (name === compositionPlanConfigMapName(RELEASE, BUILD_A)) {
        return ok(opts.includeCompositionPlan ? makePlanConfigMap(BUILD_A) : "");
      }
      if (name === retentionName(RELEASE, BUILD_A)) {
        return ok(opts.enableRetention ? makeRetentionInventoryCm(BUILD_A, secretA) : "");
      }
      if (name === retentionName(RELEASE, BUILD_B)) {
        return ok(opts.enableRetention ? makeRetentionInventoryCm(BUILD_B, secretB) : "");
      }
      if (name === retentionName(RELEASE)) {
        return ok(
          retentionIndexJson
            ? JSON.stringify({
                apiVersion: "v1",
                kind: "ConfigMap",
                metadata: {
                  name: retentionName(RELEASE),
                  namespace: NAMESPACE,
                  resourceVersion: "7",
                  labels: { "app.kubernetes.io/managed-by": "adapter-k8s" },
                },
                data: { "index.json": retentionIndexJson },
              })
            : "",
        );
      }
      if (name === targetSnap) {
        return ok(`configmap/${targetSnap}\n`);
      }
      if (name === currentSnap) {
        return ok();
      }
      if (name === `${RELEASE}-routing-manifest`) {
        return ok(
          JSON.stringify({
            metadata: { name: `${RELEASE}-routing-manifest` },
            data: { "routing-manifest.json": '{"version":1}' },
          }),
        );
      }
      return ok();
    }

    if (sub === "get" && args[1] === "service") {
      const name = args[2];
      const isOrigin = name === sanitizeK8sName(`${RELEASE}-origin`);
      if (isOrigin && !opts.includeCompositionPlan) {
        return ok();
      }
      if (args.includes("name")) {
        return ok(`service/${name}\n`);
      }
      const annotations: Record<string, string> =
        !isOrigin && opts.gkeNegName
          ? {
              "cloud.google.com/neg-status": JSON.stringify({
                network_endpoint_groups: { "3000": opts.gkeNegName },
              }),
            }
          : {};
      return ok(
        JSON.stringify({
          kind: "Service",
          metadata: { name, annotations },
          spec: {
            selector: {
              "app.kubernetes.io/name": RELEASE,
              "app.kubernetes.io/component": POOL,
              "app.kubernetes.io/version": sanitizeK8sName(BUILD_B),
            },
          },
        }),
      );
    }

    if (sub === "get" && args[1] === "deployment") {
      const name = args[2];
      if (name === targetNames.deployment) {
        return ok(
          JSON.stringify({
            metadata: { name },
            spec: {
              replicas: 0,
              template: {
                spec: {
                  containers: [
                    {
                      name: "pool-server",
                      env: [
                        {
                          name: "INTERNAL_HEADER_SECRET",
                          valueFrom: {
                            secretKeyRef: { name: targetSecret, key: INTERNAL_SECRET_KEY },
                          },
                        },
                      ],
                    },
                  ],
                },
              },
            },
          }),
        );
      }
      if (name === currentNames.deployment) {
        return ok(`${name}|2|2`);
      }
      if (name === routingDeploy) {
        if (args.some((a) => a.startsWith("jsonpath="))) {
          return ok("2|10|30");
        }
        return ok(
          JSON.stringify({
            metadata: { name: routingDeploy, uid: "routing-uid-1" },
            spec: {
              template: {
                spec: {
                  containers: [
                    {
                      name: "routing-service",
                      image: `ghcr.io/org/${RELEASE}-routing-service@sha256:${"b".repeat(64)}`,
                      env: [
                        { name: "NEXT_BUILD_ID", value: BUILD_B },
                        { name: "ROUTING_FAIL_OPEN", value: "true" },
                        {
                          name: "INTERNAL_HEADER_SECRET",
                          valueFrom: {
                            secretKeyRef: { name: currentSecret, key: INTERNAL_SECRET_KEY },
                          },
                        },
                      ],
                    },
                  ],
                  volumes: [
                    {
                      name: ROUTING_MANIFEST_VOLUME_NAME,
                      configMap: {
                        name: opts.routingMountsSnapshot
                          ? currentSnap
                          : `${RELEASE}-routing-manifest`,
                      },
                    },
                  ],
                },
              },
            },
          }),
        );
      }
      return ok();
    }

    if (sub === "get" && args[1] === "replicasets") {
      return ok(
        JSON.stringify({
          items: [
            {
              metadata: {
                name: `${routingDeploy}-rev-a`,
                ownerReferences: [
                  {
                    apiVersion: "apps/v1",
                    kind: "Deployment",
                    name: routingDeploy,
                    uid: "routing-uid-1",
                    controller: true,
                  },
                ],
              },
              spec: {
                template: {
                  spec: {
                    containers: [
                      {
                        name: "routing-service",
                        image: `ghcr.io/org/${RELEASE}-routing-service@sha256:${"a".repeat(64)}`,
                        env: [
                          { name: "NEXT_BUILD_ID", value: BUILD_A },
                          { name: "ROUTING_FAIL_OPEN", value: "false" },
                          {
                            name: "INTERNAL_HEADER_SECRET",
                            valueFrom: {
                              secretKeyRef: { name: targetSecret, key: INTERNAL_SECRET_KEY },
                            },
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            },
          ],
        }),
      );
    }

    if (sub === "get" && args[1] === "secret") {
      const name = args[2];
      if (args.includes("name")) {
        return ok(`secret/${name}\n`);
      }
      const val = name === targetSecret ? secretA : secretB;
      return ok(
        JSON.stringify({
          metadata: { name },
          data: { [INTERNAL_SECRET_KEY]: Buffer.from(val).toString("base64") },
        }),
      );
    }

    if (sub === "get" && args[1] === "hpa") {
      const name = args[2];
      if (name === currentNames.hpa) {
        if (args.includes("json")) {
          return ok(
            JSON.stringify({
              spec: {
                minReplicas: 2,
                maxReplicas: 6,
                metrics: [
                  {
                    type: "Resource",
                    resource: { name: "cpu", target: { averageUtilization: 75 } },
                  },
                ],
              },
            }),
          );
        }
        return ok(`${name}|2|6`);
      }
      if (name === targetNames.hpa) {
        return ok(opts.targetHpaExists ? `horizontalpodautoscaler.autoscaling/${name}\n` : "");
      }
      return ok();
    }

    if (sub === "get" && args[1] === "pods") {
      if (args.includes("json")) {
        const selector = args[args.indexOf("-l") + 1] ?? "";
        const forCurrent = selector.includes(
          `app.kubernetes.io/version=${sanitizeK8sName(BUILD_B)}`,
        );
        const baseName = forCurrent ? currentNames.deployment : targetNames.deployment;
        const version = forCurrent ? sanitizeK8sName(BUILD_B) : sanitizeK8sName(BUILD_A);
        const ipPrefix = forCurrent ? "10.0.2" : "10.0.1";
        return ok(
          JSON.stringify({
            items: [1, 2].map((idx) => ({
              metadata: {
                name: `${baseName}-pod-${idx}`,
                uid: `${baseName}-uid-${idx}`,
                labels: {
                  "app.kubernetes.io/name": RELEASE,
                  "app.kubernetes.io/component": POOL,
                  "app.kubernetes.io/version": version,
                },
              },
              status: {
                podIP: `${ipPrefix}.${idx}`,
                podIPs: [{ ip: `${ipPrefix}.${idx}` }],
                conditions: [{ type: "Ready", status: "True" }],
              },
              spec: { containers: [{ name: "pool-server" }] },
            })),
          }),
        );
      }
      if (args.some((a) => a.includes("terminationGracePeriodSeconds"))) {
        return ok("30\n");
      }
      return ok(
        `${targetNames.deployment}-pod-1|${POOL}\n${targetNames.deployment}-pod-2|${POOL}\n`,
      );
    }

    if (sub === "get" && args[1] === "endpointslices") {
      return ok(
        JSON.stringify({
          items: [
            {
              metadata: {
                name: `${targetNames.deployment}-slice-1`,
                labels: { "kubernetes.io/service-name": targetNames.deployment },
              },
              ports: [{ port: 3000, protocol: "TCP" }],
              endpoints: [1, 2].map((idx) => ({
                addresses: [`10.0.1.${idx}`],
                conditions: { ready: true, serving: true, terminating: false },
                targetRef: {
                  kind: "Pod",
                  name: `${targetNames.deployment}-pod-${idx}`,
                  uid: `${targetNames.deployment}-uid-${idx}`,
                },
              })),
            },
          ],
        }),
      );
    }

    if (sub === "get" && args[1] === "envoyextensionpolicies.gateway.envoyproxy.io") {
      return ok(
        JSON.stringify({
          metadata: { name: `${RELEASE}-routing-extproc`, resourceVersion: "11" },
          spec: {
            extProc: [
              {
                failOpen: true,
                backendRefs: [{ name: `${RELEASE}-routing-service`, port: 50051 }],
              },
            ],
          },
        }),
      );
    }

    if (sub === "create" || sub === "replace" || sub === "apply") {
      if (stdin) {
        const obj = JSON.parse(stdin) as {
          metadata?: { name?: string };
          data?: Record<string, string>;
        };
        if (obj.metadata?.name === retentionName(RELEASE) && obj.data?.["index.json"]) {
          retentionIndexJson = obj.data["index.json"];
        }
      }
      return ok("ok\n");
    }

    if (
      sub === "scale" ||
      sub === "autoscale" ||
      sub === "patch" ||
      sub === "annotate" ||
      sub === "label" ||
      sub === "delete" ||
      sub === "rollout" ||
      sub === "exec"
    ) {
      return ok("ok\n");
    }

    return fail(`Unhandled fake kubectl call: ${args.join(" ")}`);
  };

  vi.mocked(execCapture).mockImplementation((cmd, args) => handle("execCapture", cmd, args));
  vi.mocked(execOrThrow).mockImplementation(async (cmd, args) => {
    const res = await handle("execOrThrow", cmd, args);
    if (res.exitCode !== 0) throw new Error(res.stderr || `exit ${res.exitCode}`);
    return res.stdout;
  });
  vi.mocked(execCaptureStdin).mockImplementation((cmd, args, stdin) =>
    handle("execCaptureStdin", cmd, args, stdin),
  );
  return { calls };
}

function setupForwardFakeCluster(opts: { enableRetention: boolean }): {
  calls: RecordedKubectlCall[];
} {
  const calls: RecordedKubectlCall[] = [];
  const buildANames = poolResourceNames(RELEASE, POOL, BUILD_A);
  const buildBNames = poolResourceNames(RELEASE, POOL, BUILD_B);
  const buildOldNames = poolResourceNames(RELEASE, POOL, BUILD_OLD);
  const obsoletePoolStable = stablePoolResourceNames(RELEASE, "legacy");
  const routingDeploy = routingServiceDeploymentName(RELEASE);
  const secretA = "secret-value-build-a";
  const secretB = "secret-value-build-b";
  const stateCmName = `${RELEASE}-adapter-state`;
  let retentionIndexJson: string | null = null;

  const stateJson = JSON.stringify({
    buildId: BUILD_A,
    previousBuildId: BUILD_OLD,
    poolTopologies: { [BUILD_A]: [POOL], [BUILD_OLD]: [POOL] },
    defaultPools: { [BUILD_A]: POOL, [BUILD_OLD]: POOL },
    targetPlatforms: { [BUILD_A]: "linux/amd64" },
    generation: 3,
  });

  const handle = async (
    fn: RecordedKubectlCall["fn"],
    cmd: string,
    args: string[],
    stdin?: string,
  ): Promise<ExecCaptureResult> => {
    if (cmd !== "kubectl") {
      throw new Error(`Unexpected non-kubectl command in forward job test: ${cmd}`);
    }
    calls.push({ fn, args: [...args], ...(stdin !== undefined ? { stdin } : {}) });

    const sub = args[0];
    if (sub === "get" && args[1] === "--raw") {
      const rawPath = args[2] ?? "";
      if (rawPath.includes("/httproutes/")) {
        return ok(
          JSON.stringify({
            metadata: { generation: 3 },
            status: {
              parents: [
                {
                  parentRef: { name: `${RELEASE}-gateway` },
                  conditions: [{ type: "Accepted", status: "True", observedGeneration: 3 }],
                },
              ],
            },
          }),
        );
      }
      if (rawPath.includes("/endpointslices")) {
        return ok(
          JSON.stringify({
            items: [{ endpoints: [{ addresses: ["10.0.0.2"], conditions: { ready: true } }] }],
          }),
        );
      }
      return fail(`unhandled raw path ${rawPath}`);
    }

    if (sub === "get" && args[1] === "configmap") {
      const name = args[2];
      if (name === stateCmName) {
        return ok(
          JSON.stringify({
            metadata: { name: stateCmName, resourceVersion: "15" },
            data: { "state.json": stateJson },
          }),
        );
      }
      if (name === compositionPlanConfigMapName(RELEASE, BUILD_B)) {
        return ok(makePlanConfigMap(BUILD_B));
      }
      if (name === retentionName(RELEASE, BUILD_B)) {
        return ok(opts.enableRetention ? makeRetentionInventoryCm(BUILD_B, secretB) : "");
      }
      if (name === retentionName(RELEASE, BUILD_A)) {
        return ok(opts.enableRetention ? makeRetentionInventoryCm(BUILD_A, secretA) : "");
      }
      if (name === retentionName(RELEASE)) {
        return ok(
          retentionIndexJson
            ? JSON.stringify({
                apiVersion: "v1",
                kind: "ConfigMap",
                metadata: {
                  name: retentionName(RELEASE),
                  namespace: NAMESPACE,
                  resourceVersion: "9",
                  labels: { "app.kubernetes.io/managed-by": "adapter-k8s" },
                },
                data: { "index.json": retentionIndexJson },
              })
            : "",
        );
      }
      return ok();
    }

    if (sub === "get" && args[1] === "configmaps") {
      const sel = args[args.indexOf("-l") + 1] ?? "";
      if (sel.includes("retained-build-inventory")) {
        return ok(
          JSON.stringify({
            items: [JSON.parse(makeRetentionInventoryCm(BUILD_OLD, "old-secret"))],
          }),
        );
      }
      if (sel.includes("routing-manifest-snapshot")) {
        return ok(`${routingManifestSnapshotName(RELEASE, BUILD_OLD)}\n`);
      }
      if (sel.includes("composition-plan")) {
        return ok(`${compositionPlanConfigMapName(RELEASE, BUILD_OLD)}\n`);
      }
      if (sel.includes("emit-metadata")) {
        return ok(`${RELEASE}-emit-meta-old-deadbeef\n`);
      }
      return ok();
    }

    if (sub === "get" && args[1] === "service") {
      const name = args[2];
      if (name === buildOldNames.deployment) {
        return ok(
          JSON.stringify({
            metadata: {
              name,
              labels: {
                [ADAPTER_RELEASE_LABEL]: RELEASE,
                "app.kubernetes.io/name": RELEASE,
                "app.kubernetes.io/component": POOL,
                "app.kubernetes.io/version": sanitizeK8sName(BUILD_OLD),
              },
            },
            spec: {
              selector: {
                "app.kubernetes.io/name": RELEASE,
                "app.kubernetes.io/component": POOL,
                "app.kubernetes.io/version": sanitizeK8sName(BUILD_OLD),
              },
            },
          }),
        );
      }
      if (args.includes("-l")) {
        return ok(
          JSON.stringify({
            items: [
              {
                metadata: {
                  name: obsoletePoolStable.service,
                  resourceVersion: "1",
                  labels: {
                    [ADAPTER_RELEASE_LABEL]: RELEASE,
                    [RETAINED_STABLE_POOL_LABEL]: RELEASE,
                    "app.kubernetes.io/name": RELEASE,
                    "app.kubernetes.io/component": "legacy",
                  },
                  annotations: {
                    "meta.helm.sh/release-name": RELEASE,
                    "meta.helm.sh/release-namespace": NAMESPACE,
                    "helm.sh/resource-policy": "keep",
                  },
                },
                spec: {
                  selector: {
                    "app.kubernetes.io/name": RELEASE,
                    "app.kubernetes.io/component": "legacy",
                  },
                },
              },
            ],
          }),
        );
      }
      return ok(
        JSON.stringify({
          kind: "Service",
          metadata: { name, annotations: {} },
          spec: {
            selector: {
              "app.kubernetes.io/name": RELEASE,
              "app.kubernetes.io/component": POOL,
              "app.kubernetes.io/version": sanitizeK8sName(BUILD_A),
            },
          },
        }),
      );
    }

    if (sub === "get" && args[1] === "networkpolicy") {
      return ok(
        JSON.stringify({
          items: [
            {
              metadata: {
                name: obsoletePoolStable.service,
                resourceVersion: "1",
                labels: {
                  [ADAPTER_RELEASE_LABEL]: RELEASE,
                  [RETAINED_STABLE_POOL_LABEL]: RELEASE,
                  "app.kubernetes.io/name": RELEASE,
                  "app.kubernetes.io/component": "legacy",
                },
                annotations: { "helm.sh/resource-policy": "keep" },
              },
              spec: {
                podSelector: {
                  matchLabels: {
                    "app.kubernetes.io/name": RELEASE,
                    "app.kubernetes.io/component": "legacy",
                  },
                },
              },
            },
          ],
        }),
      );
    }

    if (sub === "get" && args[1] === "poddisruptionbudget") {
      return ok(
        JSON.stringify({
          items: [
            {
              metadata: {
                name: obsoletePoolStable.pdb,
                resourceVersion: "1",
                labels: {
                  [ADAPTER_RELEASE_LABEL]: RELEASE,
                  [RETAINED_STABLE_POOL_LABEL]: RELEASE,
                  "app.kubernetes.io/name": RELEASE,
                  "app.kubernetes.io/component": "legacy",
                },
                annotations: {
                  "meta.helm.sh/release-name": RELEASE,
                  "meta.helm.sh/release-namespace": NAMESPACE,
                  "helm.sh/resource-policy": "keep",
                },
              },
              spec: {
                selector: {
                  matchLabels: {
                    "app.kubernetes.io/name": RELEASE,
                    "app.kubernetes.io/component": "legacy",
                  },
                },
              },
            },
          ],
        }),
      );
    }

    if (sub === "get" && args[1] === "healthcheckpolicy") {
      if (args.includes("-l")) {
        return ok(
          JSON.stringify({
            items: [
              {
                metadata: {
                  name: obsoletePoolStable.hcp,
                  resourceVersion: "1",
                  labels: {
                    [ADAPTER_RELEASE_LABEL]: RELEASE,
                    [RETAINED_STABLE_POOL_LABEL]: RELEASE,
                    "app.kubernetes.io/name": RELEASE,
                    "app.kubernetes.io/component": "legacy",
                  },
                  annotations: {
                    "meta.helm.sh/release-name": RELEASE,
                    "meta.helm.sh/release-namespace": NAMESPACE,
                    "helm.sh/resource-policy": "keep",
                  },
                },
                spec: {
                  targetRef: { group: "", kind: "Service", name: obsoletePoolStable.service },
                },
              },
            ],
          }),
        );
      }
      return ok(
        JSON.stringify({
          metadata: {
            name: buildOldNames.hcp,
            labels: {
              [ADAPTER_RELEASE_LABEL]: RELEASE,
              "app.kubernetes.io/name": RELEASE,
              "app.kubernetes.io/component": POOL,
              "app.kubernetes.io/version": sanitizeK8sName(BUILD_OLD),
            },
          },
          spec: { targetRef: { group: "", kind: "Service", name: buildOldNames.deployment } },
        }),
      );
    }

    if (sub === "get" && args[1] === "gcpbackendpolicy") {
      return ok(
        JSON.stringify({
          items: [
            {
              metadata: {
                name: obsoletePoolStable.bcp,
                resourceVersion: "1",
                labels: {
                  [ADAPTER_RELEASE_LABEL]: RELEASE,
                  [RETAINED_STABLE_POOL_LABEL]: RELEASE,
                  "app.kubernetes.io/name": RELEASE,
                  "app.kubernetes.io/component": "legacy",
                },
                annotations: {
                  "meta.helm.sh/release-name": RELEASE,
                  "meta.helm.sh/release-namespace": NAMESPACE,
                  "helm.sh/resource-policy": "keep",
                },
              },
              spec: {
                targetRef: { group: "", kind: "Service", name: obsoletePoolStable.service },
              },
            },
          ],
        }),
      );
    }

    if (sub === "get" && args[1] === "deployment") {
      const name = args[2];
      if (name === buildANames.deployment) {
        return ok(JSON.stringify({ spec: { replicas: 3 } }));
      }
      if (name === buildBNames.deployment) {
        return ok(`${name}|1`);
      }
      if (name === routingDeploy) {
        return ok(`${routingDeploy}|2|10|30`);
      }
      return ok();
    }

    if (sub === "get" && args[1] === "deployments") {
      if (args.includes("json")) {
        return ok(
          JSON.stringify({
            items: [
              {
                metadata: {
                  name: buildOldNames.deployment,
                  labels: {
                    [ADAPTER_RELEASE_LABEL]: RELEASE,
                    "app.kubernetes.io/name": RELEASE,
                    "app.kubernetes.io/component": POOL,
                    "app.kubernetes.io/version": sanitizeK8sName(BUILD_OLD),
                  },
                },
                spec: {
                  template: {
                    spec: {
                      containers: [
                        {
                          name: "pool-server",
                          env: [
                            { name: "RELEASE_NAME", value: RELEASE },
                            { name: "POOL_NAME", value: POOL },
                            { name: "NEXT_BUILD_ID", value: BUILD_OLD },
                          ],
                        },
                      ],
                    },
                  },
                },
              },
            ],
          }),
        );
      }
      return ok(`${buildBNames.deployment}\n`);
    }

    if (sub === "get" && args[1] === "hpa") {
      const name = args[2];
      if (name === buildBNames.hpa) {
        // min=1 < outgoing=3 so warmUpHpas patches HPA up to 3 and restores it back to 1!
        return ok(`${name}|1|5`);
      }
      return ok();
    }

    if (sub === "get" && args[1] === "pods") {
      if (args.includes("json")) {
        return ok(
          JSON.stringify({
            items: [
              {
                metadata: {
                  name: `${buildBNames.deployment}-pod-1`,
                  labels: { "app.kubernetes.io/version": sanitizeK8sName(BUILD_B) },
                },
                status: { conditions: [{ type: "Ready", status: "True" }] },
                spec: { containers: [{ name: "pool-server" }] },
              },
            ],
          }),
        );
      }
      if (args.some((a) => a.includes("terminationGracePeriodSeconds"))) {
        return ok("30\n");
      }
      // Return 3 ready pods for buildB so D7 capacity gate passes immediately!
      return ok(
        [
          `${buildBNames.deployment}-p1|True|${POOL}`,
          `${buildBNames.deployment}-p2|True|${POOL}`,
          `${buildBNames.deployment}-p3|True|${POOL}`,
        ].join("\n"),
      );
    }

    if (sub === "get" && args[1] === "jobs") {
      return ok(`${routeExtJobName(RELEASE, BUILD_OLD)}\n`);
    }

    if (sub === "get" && args[1] === "externalsecrets.external-secrets.io") {
      const oldSecret = internalSecretName(RELEASE, BUILD_OLD);
      return ok(
        JSON.stringify({
          items: [
            {
              metadata: { name: oldSecret },
              spec: { target: { name: oldSecret, creationPolicy: "Owner" } },
            },
          ],
        }),
      );
    }

    if (sub === "get" && args[1] === "secrets") {
      return ok(`${internalSecretName(RELEASE, BUILD_OLD)}\n`);
    }

    if (sub === "get" && args[1] === "secret") {
      const name = args[2];
      const val = name === internalSecretName(RELEASE, BUILD_A) ? secretA : secretB;
      return ok(
        JSON.stringify({
          metadata: { name },
          data: { [INTERNAL_SECRET_KEY]: Buffer.from(val).toString("base64") },
        }),
      );
    }

    if (sub === "create" || sub === "replace") {
      if (stdin) {
        const obj = JSON.parse(stdin) as {
          metadata?: { name?: string };
          data?: Record<string, string>;
        };
        if (obj.metadata?.name === retentionName(RELEASE) && obj.data?.["index.json"]) {
          retentionIndexJson = obj.data["index.json"];
        }
      }
      return ok("ok\n");
    }

    if (
      sub === "scale" ||
      sub === "patch" ||
      sub === "annotate" ||
      sub === "delete" ||
      sub === "rollout" ||
      sub === "wait" ||
      sub === "exec"
    ) {
      return ok("ok\n");
    }

    return fail(`Unhandled fake kubectl call: ${args.join(" ")}`);
  };

  vi.mocked(execCapture).mockImplementation((cmd, args) => handle("execCapture", cmd, args));
  vi.mocked(execOrThrow).mockImplementation(async (cmd, args) => {
    const res = await handle("execOrThrow", cmd, args);
    if (res.exitCode !== 0) throw new Error(res.stderr || `exit ${res.exitCode}`);
    return res.stdout;
  });
  vi.mocked(execCaptureStdin).mockImplementation((cmd, args, stdin) =>
    handle("execCaptureStdin", cmd, args, stdin),
  );
  return { calls };
}

describe("cutover Job RBAC vs recorded kubectl calls (unmocked runRevert and runCutover)", () => {
  it("authorizes EVERY kubectl call runRevert makes (HPA autoscale + EndpointSlice serving proof without pods/exec + routing snapshot + EnvoyExtensionPolicy + readiness) and proves the forward Role would reject rollback", async () => {
    const { calls } = setupRollbackFakeCluster({
      targetHpaExists: false,
      routingMountsSnapshot: true,
      enableRetention: false,
      includeCompositionPlan: true,
    });
    const readiness = makeCompositionPlan(BUILD_A).operations.resources.readiness;

    expect(await runJob("rollback")).toBe(0);

    // Sanity: ensure the critical rollback kubectl verbs actually executed — and WITHOUT pods/exec!
    for (const verb of [
      ["autoscale"],
      ["get", "endpointslices"],
      ["annotate", "configmap"],
      ["label", "configmap"],
      ["patch", ENVOY_POLICY],
      ["delete", "hpa"],
    ]) {
      expect(ran(calls, ...verb), verb.join(" ")).toBe(true);
    }
    expect(ran(calls, "exec")).toBe(false);

    const rollbackRbac = rollbackRole({
      readiness,
      hasPortableOrigin: true,
      hasEnvoyExtensionPolicy: true,
    });
    expect(rollbackRbac).not.toContain('resources: ["pods/exec"]');
    expect(findUnauthorizedCalls(rollbackRbac, calls)).toEqual([]);
    // P3-C: deterministic rollback Role refuses reading any Secret other than the two builds' dispatch Secrets.
    const secretRead = (name: string): RecordedKubectlCall => ({
      fn: "execCapture",
      args: ["get", "secret", name, "-n", NAMESPACE, "-o", "name"],
    });
    expect(
      findUnauthorizedCalls(rollbackRbac, [secretRead(`${RELEASE}-valkey-credentials`)]),
    ).toHaveLength(1);
    // External-secrets rollback Role stays unscoped for renamed external dispatch Secrets.
    const externalRollbackRbac = rollbackRole({
      readiness,
      hasPortableOrigin: true,
      hasExternalSecrets: true,
      hasEnvoyExtensionPolicy: true,
    });
    expect(
      findUnauthorizedCalls(externalRollbackRbac, [secretRead("custom-external-dispatch-a")]),
    ).toEqual([]);

    // Prove the old bug: build B's forward Role rejects autoscale (HPA create) and routing
    // snapshot annotate/label (and without plan-derived readiness it also lacks endpointslices).
    const deniedTriples = findUnauthorizedCalls(forwardRole({ readiness }), calls).map(
      (d) => `${d.request.apiGroup}/${d.request.resource}:${d.request.verb}`,
    );
    expect(deniedTriples).toContain("autoscaling/horizontalpodautoscalers:create");
    expect(deniedTriples).toContain("/configmaps:patch");
  });

  it("authorizes EVERY kubectl call runRevert makes when target HPA already exists (patch) and build retention is enabled", async () => {
    const { calls } = setupRollbackFakeCluster({
      targetHpaExists: true,
      routingMountsSnapshot: false, // exercises `kubectl apply -f -` snapshot creation!
      enableRetention: true,
      includeCompositionPlan: true,
    });
    const readiness = makeCompositionPlan(BUILD_A).operations.resources.readiness;

    expect(await runJob("rollback")).toBe(0);

    const targetHpa = poolResourceNames(RELEASE, POOL, BUILD_A).hpa;
    expect(ran(calls, "patch", "hpa", targetHpa)).toBe(true);
    expect(ran(calls, "apply")).toBe(true);

    const rollbackRbac = rollbackRole({
      readiness,
      hasPortableOrigin: true,
      hasRetention: true,
      hasEnvoyExtensionPolicy: true,
    });
    expect(findUnauthorizedCalls(rollbackRbac, calls)).toEqual([]);

    // Forward Role for build B names build B's HPA, NOT target build A's HPA!
    const denied = findUnauthorizedCalls(forwardRole({ readiness, hasRetention: true }), calls);
    expect(
      denied.some(
        (d) =>
          d.request.resource === "horizontalpodautoscalers" &&
          d.request.verb === "patch" &&
          d.request.name === targetHpa,
      ),
    ).toBe(true);
  });

  it("authorizes EVERY kubectl call the forward Job (runCutover + GC) makes against the forward Role", async () => {
    const { calls } = setupForwardFakeCluster({ enableRetention: false });
    const readiness = makeCompositionPlan(BUILD_B).operations.resources.readiness;

    expect(
      await runJob("forward", {
        secretsMode: "external",
        hasRouteExtJob: true,
        hasHealthCheckPolicy: true,
      }),
    ).toBe(0);

    // Sanity: ensure warmUpHpas, route-ext wait, GC deletes, and pending-annotation clear ran.
    for (const verb of [
      ["patch", "hpa"],
      ["wait"],
      ["delete", "deployment"],
      ["delete", "poddisruptionbudget"],
      ["delete", "networkpolicy"],
      ["delete", "externalsecrets.external-secrets.io"],
      ["delete", "secret"],
    ]) {
      expect(ran(calls, ...verb), verb.join(" ")).toBe(true);
    }
    // Forward Job without retention must NEVER call pods/exec.
    expect(ran(calls, "exec")).toBe(false);

    const forwardRbac = forwardRole({
      readiness,
      hasHealthCheckPolicy: true,
      hasExternalSecrets: true,
    });
    expect(findUnauthorizedCalls(forwardRbac, calls)).toEqual([]);
  });

  it("authorizes EVERY kubectl call the forward Job makes with build retention enabled", async () => {
    const { calls } = setupForwardFakeCluster({ enableRetention: true });
    const readiness = makeCompositionPlan(BUILD_B).operations.resources.readiness;

    expect(await runJob("forward")).toBe(0);
    expect(ran(calls, "exec")).toBe(true);

    expect(findUnauthorizedCalls(forwardRole({ readiness, hasRetention: true }), calls)).toEqual(
      [],
    );
  });

  it("M2 + RBAC: restores EnvoyExtensionPolicy fail-closed without a composition plan and stays within rollback RBAC", async () => {
    const { calls } = setupRollbackFakeCluster({
      targetHpaExists: false,
      routingMountsSnapshot: true,
      enableRetention: false,
      includeCompositionPlan: false,
    });

    expect(await runJob("rollback", { hasPortableOrigin: false })).toBe(0);

    // Without M2 (forwarding `hasEnvoyExtensionPolicy` into `runRevert`), no composition plan
    // meant `edgeFailurePolicy(...)` returned `undefined` and skipped restoring `failOpen: false`.
    const envoyPatch = calls.find((c) => c.args[0] === "patch" && c.args[1] === ENVOY_POLICY);
    expect(envoyPatch).toBeDefined();
    expect(envoyPatch!.args.join(" ")).toContain('"value":false');

    const rollbackRbac = rollbackRole({ hasPortableOrigin: false, hasEnvoyExtensionPolicy: true });
    expect(findUnauthorizedCalls(rollbackRbac, calls)).toEqual([]);
  });

  it("P3-B: authorizes GKE rollback branches (NEG warm-up pod label patches, hasRouteExtJob + projectId Traffic Extension restore, and cdnEnabled purge) and rejects them when GKE pod-patch RBAC is missing", async () => {
    const GKE_PROJECT = "my-gcp-project";
    const NEG_NAME = "k8s1-abc-apps-my-app-ssr-3000-1234";
    const BACKEND_NAME = `${RELEASE}-ssr-backend`;
    const OUTGOING_CDN_TAG = `build-${"b".repeat(64)}`;
    const compute = `https://compute.googleapis.com/compute/v1/projects/${GKE_PROJECT}`;
    const computeRef = `https://www.googleapis.com/compute/v1/projects/${GKE_PROJECT}`;
    const NEG_GROUP = `${computeRef}/zones/us-central1-a/networkEndpointGroups/${NEG_NAME}`;
    const trafficExtension = `https://networkservices.googleapis.com/v1/projects/${GKE_PROJECT}/locations/global/lbTrafficExtensions/${RELEASE}-traffic-ext`;
    const TOKEN_URL =
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

    const { calls } = setupRollbackFakeCluster({
      targetHpaExists: false,
      routingMountsSnapshot: true,
      enableRetention: false,
      includeCompositionPlan: false,
      gkeNegName: NEG_NAME,
      cdnTags: { [BUILD_B]: OUTGOING_CDN_TAG, [BUILD_A]: `build-${"a".repeat(64)}` },
    });

    // The GCP REST surface the in-cluster Job talks to, keyed by "<METHOD> <url>".
    const forwardingRules = {
      items: [
        {
          name: `${RELEASE}-https-rule`,
          IPAddress: "34.120.1.2",
          target: `${computeRef}/global/targetHttpsProxies/${RELEASE}-https-proxy`,
        },
      ],
    };
    const gcp: Record<string, unknown> = {
      [`GET ${trafficExtension}`]: {
        extensionChains: [
          {
            extensions: [
              {
                service: `projects/${GKE_PROJECT}/global/backendServices/${RELEASE}-routing-service`,
                failOpen: true,
              },
            ],
          },
        ],
      },
      [`PATCH ${trafficExtension}?updateMask=extensionChains`]: {
        name: `projects/${GKE_PROJECT}/locations/global/operations/op-te-1`,
        done: true,
      },
      [`GET ${compute}/aggregated/backendServices`]: {
        items: {
          global: { backendServices: [{ name: BACKEND_NAME, backends: [{ group: NEG_GROUP }] }] },
        },
      },
      [`GET ${compute}/global/backendServices/${BACKEND_NAME}`]: {
        connectionDraining: { drainingTimeoutSec: 60 },
        backends: [{ group: NEG_GROUP }],
      },
      [`POST ${compute}/global/backendServices/${BACKEND_NAME}/getHealth`]: {
        healthStatus: ["10.0.1.1", "10.0.1.2", "10.0.2.1", "10.0.2.2"].map((ipAddress) => ({
          ipAddress,
          port: 3000,
          healthState: "HEALTHY",
        })),
      },
      [`GET ${compute}/global/addresses/${RELEASE}-ip`]: { address: "34.120.1.2" },
      [`GET ${compute}/global/targetHttpsProxies/${RELEASE}-https-proxy`]: {
        urlMap: `${computeRef}/global/urlMaps/${RELEASE}-url-map`,
      },
      [`POST ${compute}/global/urlMaps/${RELEASE}-url-map/invalidateCache`]: {
        name: "op-cdn-1",
        status: "DONE",
      },
    };
    const recordedRestCalls: Array<{ method: string; url: string; body?: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        const body = typeof init?.body === "string" ? init.body : undefined;
        recordedRestCalls.push({ method, url, ...(body !== undefined ? { body } : {}) });
        const payload =
          url === TOKEN_URL
            ? { access_token: "fake-gke-wi-token", expires_in: 3600 }
            : method === "GET" && url.startsWith(`${compute}/global/forwardingRules?`)
              ? forwardingRules
              : gcp[`${method} ${url}`];
        if (payload === undefined) {
          throw new Error(`Unexpected GKE REST fetch in RBAC enforcement test: ${method} ${url}`);
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.96.0.1");
    vi.useFakeTimers();
    const jobPromise = runJob("rollback", {
      registry: "us-central1-docker.pkg.dev/my-gcp-project/nextjs",
      projectId: GKE_PROJECT,
      cdnTag: `build-${"a".repeat(64)}`,
      hasRouteExtJob: true,
      hasEnvoyExtensionPolicy: false,
      cdnEnabled: true,
      hasPortableOrigin: false,
      hasHealthCheckPolicy: true,
    });
    // Advance past replaceServiceSelector's 30s consecutive-healthy GKE NEG stability window.
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5000);
    expect(await jobPromise).toBe(0);

    // 1. NEG warm-up pod label patches (add + remove across incoming + outgoing pods) ran.
    const podPatches = calls.filter((c) => c.args[0] === "patch" && c.args[1] === "pod");
    expect(podPatches.length).toBeGreaterThanOrEqual(8);
    // Overlap stage + final selector flip both patched the stable pool Service.
    const svcPatches = calls.filter(
      (c) => c.args[0] === "patch" && c.args[1] === "service" && c.args[2] === `${RELEASE}-${POOL}`,
    );
    expect(svcPatches).toHaveLength(2);
    // Zero pods/exec calls (EndpointSlices proved serving without exec).
    expect(ran(calls, "exec")).toBe(false);

    // 2. hasRouteExtJob + projectId restored the GKE Traffic Extension failOpen=false over REST.
    const tePatch = recordedRestCalls.find(
      (r) => r.method === "PATCH" && r.url.includes(`/lbTrafficExtensions/${RELEASE}-traffic-ext`),
    );
    expect(tePatch).toBeDefined();
    expect(tePatch!.body).toContain('"failOpen":false');

    // 3. cdnEnabled purged the outgoing build's recorded CDN tag over REST (in-cluster, no gcloud).
    const cdnPurge = recordedRestCalls.find(
      (r) => r.method === "POST" && r.url.includes(`/urlMaps/${RELEASE}-url-map/invalidateCache`),
    );
    expect(cdnPurge).toBeDefined();
    expect(cdnPurge!.body).toContain(OUTGOING_CDN_TAG);

    // 4. Full GKE rollback Role authorizes every recorded kubectl call.
    const gkeRole = { hasPortableOrigin: false, hasEnvoyExtensionPolicy: false };
    expect(
      findUnauthorizedCalls(rollbackRole({ ...gkeRole, gkeProjectId: GKE_PROJECT }), calls),
    ).toEqual([]);

    // 5. Mutation proof: omitting gkeProjectId drops `pods` `patch` and MUST break the GKE NEG warmup.
    const deniedWithoutGke = findUnauthorizedCalls(rollbackRole(gkeRole), calls);
    expect(
      deniedWithoutGke.some((d) => d.request.resource === "pods" && d.request.verb === "patch"),
    ).toBe(true);
  });
});
