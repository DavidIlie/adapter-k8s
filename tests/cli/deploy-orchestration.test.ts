// tests/cli/deploy-orchestration.test.ts
// runDeploy orchestration tests: the whole blue/green flow with a scripted exec.js.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import path from "node:path";

vi.mock("../../src/cli/exec.js");
// Only the two state FUNCTIONS are mocked: deploy branches on the real
// StateUnavailableError family (N20), so those classes must stay real.
vi.mock("../../src/cli/state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/state.js")>();
  return { ...actual, readState: vi.fn(), writeState: vi.fn() };
});
vi.mock("../../src/cli/cdn-invalidate.js");
vi.mock("../../src/cutover/edge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cutover/edge.js")>();
  return {
    ...actual,
    retainLiveRoutingManifest: vi.fn(),
    revertRoutingServiceToBuild: vi.fn(),
  };
});
vi.mock("../../src/cli/doctor.js");
vi.mock("../../src/cli/provision-cache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/provision-cache.js")>();
  return { ...actual, provisionMemorystore: vi.fn() };
});
vi.mock("node:fs");

import { runDeploy, discoverServingBuildId } from "../../src/cli/deploy.js";
import { execCapture, execCaptureStdin, execOrThrow, EXEC_TIMEOUTS } from "../../src/cli/exec.js";
import {
  readState,
  writeState,
  ClusterStateReadError,
  StateDisagreementError,
} from "../../src/cli/state.js";
import { invalidateCdnBuildTag } from "../../src/cli/cdn-invalidate.js";
import { retainLiveRoutingManifest, revertRoutingServiceToBuild } from "../../src/cutover/edge.js";
import { READY_POLL_ATTEMPTS } from "../../src/cutover/gates.js";
import { runDomainChecks } from "../../src/cli/doctor.js";
import { provisionMemorystore } from "../../src/cli/provision-cache.js";
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { routingManifestSnapshotName } from "../../src/emit/templates/routing-manifest-configmap.js";
import { compositionPlanConfigMapName } from "../../src/emit/templates/composition-plan-configmap.js";
import { poolResourceNames, sanitizeK8sName } from "../../src/emit/templates/utils.js";
import { renderHPA } from "../../src/emit/templates/hpa.js";
import { cdnTagForBuildId } from "../../src/cdn-tags.js";
import {
  internalSecretName,
  legacyInternalSecretName,
} from "../../src/emit/templates/internal-secret.js";
import {
  fingerprintCompositionPlan,
  type CompositionPlan,
} from "../../src/composition-plan/index.js";
import { compileTarget, defineTarget, gkeCluster, manualExposure } from "../../src/target/index.js";

const PROJECT = "/proj";
const RELEASE = "rel";
// Retained routing-manifest snapshot names (hashed — derive, never hardcode).
const SNAP_PREV = routingManifestSnapshotName(RELEASE, "buildm");
const SNAP_STALE = routingManifestSnapshotName(RELEASE, "oldx");
const REGISTRY = "us-central1-docker.pkg.dev/my-project/nextjs";
const infraPath = path.join(PROJECT, ".k8s-adapter", "infrastructure.json");
const metaPath = path.join(PROJECT, ".k8s-adapter", "output", "build-metadata.json");
const cdnFilter = path.join(
  PROJECT,
  ".k8s-adapter",
  "output",
  "chart",
  "templates",
  "cdn-http-filter.yaml",
);
const routeExtJobYaml = path.join(
  PROJECT,
  ".k8s-adapter",
  "output",
  "chart",
  "templates",
  "route-ext-update-job.yaml",
);

function stablePoolObject(
  kind: "service" | "poddisruptionbudget" | "healthcheckpolicy" | "gcpbackendpolicy",
  pool: string,
  retained = false,
  legacyHcpLabels = false,
) {
  const base = `${RELEASE}-${pool}`;
  const name =
    kind === "service"
      ? base
      : kind === "poddisruptionbudget"
        ? `${base}-pdb`
        : kind === "gcpbackendpolicy"
          ? `${base}-bcp`
          : `${base}-hcp`;
  return {
    metadata: {
      name,
      resourceVersion: "123",
      labels: {
        "app.kubernetes.io/managed-by": "Helm",
        ...(retained
          ? {
              "adapter-k8s.dev/release": RELEASE,
              "adapter-k8s.dev/retained-stable-pool": RELEASE,
            }
          : {}),
        ...(kind === "healthcheckpolicy" && legacyHcpLabels
          ? {}
          : {
              "app.kubernetes.io/name": RELEASE,
              "app.kubernetes.io/component": pool,
            }),
      },
      annotations: {
        "meta.helm.sh/release-name": RELEASE,
        "meta.helm.sh/release-namespace": "default",
      },
    },
    spec:
      kind === "service"
        ? {
            selector: {
              "app.kubernetes.io/name": RELEASE,
              "app.kubernetes.io/component": pool,
              "app.kubernetes.io/version": "buildm",
            },
          }
        : kind === "poddisruptionbudget"
          ? {
              selector: {
                matchLabels: {
                  "app.kubernetes.io/name": RELEASE,
                  "app.kubernetes.io/component": pool,
                },
              },
            }
          : { targetRef: { group: "", kind: "Service", name: base } },
  };
}

const HELM_4_UPGRADE_HELP = `
      --create-namespace   if --install is set, create the release namespace
      --force-conflicts    if set server-side apply will force changes against conflicts
      --server-side string    must be "true", "false" or "auto"
`;

const HELM_3_UPGRADE_HELP = `
      --create-namespace   if --install is set, create the release namespace
`;

interface InfraFixture {
  projectId?: string;
  region?: string;
  containerRegistry?: string;
  cacheRegion?: string;
  cacheProjectId?: string;
  cacheProvisioningPending?: string;
  namespace?: string;
}

const BASE_INFRA: InfraFixture = {
  projectId: "my-project",
  region: "us-central1",
  containerRegistry: REGISTRY,
};

// The pool set the scripted cluster answers for (pods, per-pool readiness). Recorded by
// setupFs from the build metadata so every call site stays a one-liner — N64's gate is
// per-pool, so the pods listing has to mirror the pools under test.
let fixturePools: string[] = ["ssr"];

function setupFs({
  infra = BASE_INFRA,
  metadata: metadataOverrides = {},
  compositionPlan,
  cdn = true,
  routing = true,
  httpRoute = false,
  outputName = "output",
  infrastructureName = "infrastructure.json",
}: {
  infra?: InfraFixture;
  metadata?: Record<string, unknown>;
  compositionPlan?: CompositionPlan;
  cdn?: boolean;
  routing?: boolean;
  httpRoute?: boolean;
  outputName?: string;
  infrastructureName?: string;
} = {}) {
  // Every fixture is the same legacy single-pool build unless a test says otherwise.
  const metadata = { buildId: "buildn", pools: ["ssr"], cacheEnabled: false, ...metadataOverrides };
  const effectiveMetadata = compositionPlan
    ? {
        ...metadata,
        compositionPlan: {
          digest: fingerprintCompositionPlan(compositionPlan),
          targetFingerprint: compositionPlan.target.fingerprint,
        },
      }
    : metadata;
  fixturePools = Array.isArray(effectiveMetadata.pools)
    ? (effectiveMetadata.pools as string[])
    : ["ssr"];
  const fixtureInfraPath = path.join(PROJECT, ".k8s-adapter", infrastructureName);
  const fixtureOutput = path.join(PROJECT, ".k8s-adapter", outputName);
  const fixtureMetaPath = path.join(fixtureOutput, "build-metadata.json");
  const fixturePlanPath = path.join(fixtureOutput, "composition-plan.json");
  const fixtureCdnFilter = path.join(fixtureOutput, "chart", "templates", "cdn-http-filter.yaml");
  const fixtureHttpRoute = path.join(fixtureOutput, "chart", "templates", "http-route.yaml");
  const fixtureRouteExtJobYaml = path.join(
    fixtureOutput,
    "chart",
    "templates",
    "route-ext-update-job.yaml",
  );
  const fixtureRoutingDeployment = path.join(
    fixtureOutput,
    "chart",
    "templates",
    "routing-service-deployment.yaml",
  );
  vi.mocked(existsSync).mockImplementation(
    (p) =>
      p === fixtureInfraPath ||
      p === fixtureMetaPath ||
      (compositionPlan !== undefined && p === fixturePlanPath) ||
      (cdn && p === fixtureCdnFilter) ||
      (httpRoute && p === fixtureHttpRoute) ||
      (routing && p === fixtureRoutingDeployment) ||
      p === fixtureRouteExtJobYaml,
  );
  vi.mocked(readFileSync).mockImplementation((p) => {
    if (p === fixtureInfraPath) return JSON.stringify(infra);
    if (p === fixtureMetaPath) return JSON.stringify(effectiveMetadata);
    if (p === fixturePlanPath && compositionPlan) return JSON.stringify(compositionPlan);
    return "";
  });
}

function gkeCompositionPlan(options: {
  buildId?: string;
  cache:
    | "none"
    | "external"
    | {
        kind: "managed";
        region?: string;
        sizeGb: number;
        tier: "BASIC" | "STANDARD_HA";
        auth: boolean;
      };
}): CompositionPlan {
  return compileTarget(
    defineTarget({
      cluster: gkeCluster({ projectId: "my-project", region: "us-central1" }),
      exposure: manualExposure({
        hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
      }),
    }),
    {
      releaseName: RELEASE,
      namespace: "default",
      buildId: options.buildId ?? "buildn",
      imageRegistry: REGISTRY,
      pools: ["ssr"],
      defaultPool: "ssr",
      failurePolicy: "closed",
      cache: options.cache,
    },
  ).plan;
}

/** What the previous build's LIVE Deployment reports to the capacity gate. */
const DEFAULT_PREV_LIVE = {
  replicas: 2,
  image: `${REGISTRY}/nextjs-app-ssr:buildm`,
  internalSecretRef: legacyInternalSecretName(RELEASE),
};

// Deliberately richer than the current emitter. Retention must preserve unknown/custom pod
// fields as well as every env form because it must not serialize this template at all.
const DEFAULT_PREV_POD_TEMPLATE = {
  metadata: {
    labels: { "app.kubernetes.io/version": "buildm", "example.com/variant": "legacy" },
    annotations: { "example.com/injected": "kept" },
  },
  spec: {
    serviceAccountName: "legacy-runtime",
    nodeSelector: { "kubernetes.io/arch": "arm64" },
    tolerations: [{ key: "dedicated", operator: "Equal", value: "nextjs", effect: "NoSchedule" }],
    containers: [
      {
        name: "pool-server",
        image: DEFAULT_PREV_LIVE.image,
        env: [
          { name: "APP_VARIANT", value: "catalog" },
          { name: "POOL_ROLE", value: "legacy-pages" },
          {
            name: "INTERNAL_HEADER_SECRET",
            valueFrom: {
              secretKeyRef: { name: DEFAULT_PREV_LIVE.internalSecretRef, key: "secret" },
            },
          },
          {
            name: "DATABASE_URL",
            valueFrom: { secretKeyRef: { name: "runtime-database", key: "url", optional: false } },
          },
          {
            name: "POD_NAME",
            valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: "metadata.name" } },
          },
        ],
        envFrom: [
          { configMapRef: { name: "runtime-config", optional: true } },
          { secretRef: { name: "runtime-secrets", optional: false } },
        ],
        volumeMounts: [{ name: "runtime", mountPath: "/runtime", readOnly: true }],
      },
      { name: "telemetry-sidecar", image: "example.invalid/telemetry@sha256:abc" },
    ],
    volumes: [{ name: "runtime", secret: { secretName: "runtime-files" } }],
  },
};

/**
 * Scripted cluster for a deploy where build "buildm" is serving and "buildn" lands.
 * `overrides` tweaks individual responses per test.
 */
function happyCluster(
  overrides: {
    replicasProbeGone?: boolean; // NotFound: previous Deployment was deleted manually
    poolServiceMissing?: boolean; // N31: the pool is NEW in this build
    poolServiceProbeFails?: boolean;
    patchFailsFor?: string; // service name whose selector patch fails
    activeSelectorByPool?: Record<string, Record<string, string>>;
    activeSelectorReadFailsFor?: string;
    podsNeverReady?: boolean;
    // N20: active-Service discovery (used only when deploy state is unavailable).
    activeServices?: string; // jsonpath rows: name|component|versionSelector
    activeServicesFail?: boolean;
    servingImages?: string; // jsonpath rows: name|image
    // The previous build's live replica count; its pod template is never re-rendered.
    prevLive?: Partial<typeof DEFAULT_PREV_LIVE>;
    // N64: the new build's rendered replica count, and how many of its pods are Ready.
    newBuildReplicas?: number;
    newBuildReplicasProbeFails?: boolean;
    // A2-repair: `.spec.replicas` the D2 probe reads off the ROUTING Deployment — its own
    // HPA's number, which is what D2's rollout budget is derived from.
    routingReplicas?: number;
    podReplicas?: number;
    readyPerPool?: Record<string, number>;
    // N67: the chart-rendered HPA the new build's Deployment is bound to. `null` simulates
    // a partial Helm apply where that required object is missing. Default min 1 / max 3
    // mirrors renderValuesYaml and covers DEFAULT_PREV_LIVE.replicas, so the common case
    // needs no widening at all.
    newBuildHpa?: { min?: number | "unknown"; max: number } | null;
    newBuildHpaReadFails?: boolean;
    newBuildHpaPatchFails?: boolean;
    // The outgoing HPA may have been created imperatively by rollback rather than by the
    // current Helm revision. Deploy protects either shape by probing the live object by name,
    // transferring it to `keep`, then deleting it only after cutover is durable.
    outgoingHpaPresent?: boolean;
    outgoingHpaProbeFails?: boolean;
    outgoingHpaMetadataPatchFails?: boolean;
    outgoingHpaDeleteFails?: boolean;
    outgoingDeploymentMetadataPatchFails?: boolean;
    // N87: internal dispatch Secret lifecycle. The legacy stable-named Secret (migrated past
    // helm upgrade), and the per-build ones the post-cutover sweep prunes.
    legacySecretPresent?: boolean;
    legacySecretProbeFails?: boolean;
    legacyAnnotateFails?: boolean;
    /** Names the `component=internal-secret` listing reports. */
    internalSecretsInCluster?: string[];
    /** Secret names the release's Deployments reference; `"invalid"` = unparseable output. */
    referencedSecrets?: string[] | "invalid" | "unreadable";
  } = {},
) {
  return vi.fn(async (_cmd: string, args: string[]) => {
    const j = args.join(" ");
    if (_cmd === "helm" && args[0] === "upgrade" && args.includes("--help")) {
      return ok(HELM_4_UPGRADE_HELP);
    }
    // N87 (before the generic `secret` branch below, which answers the cache-Secret delete).
    if (args[0] === "get" && args[1] === "secret" && args.includes("--ignore-not-found")) {
      if (args[2] === `${RELEASE}-valkey`) return ok();
      if (overrides.legacySecretProbeFails) {
        return fail("Unable to connect to the server");
      }
      const name = args[2]!;
      return overrides.legacySecretPresent ? ok(`secret/${name}\n`) : ok("");
    }
    if (args[0] === "annotate" && args[1] === "secret") {
      events.push(`annotate:${args[2]}:${args.find((a) => a.includes("resource-policy"))}`);
      if (overrides.legacyAnnotateFails) {
        return fail("secrets is forbidden");
      }
      return ok();
    }
    if (args[0] === "delete" && args[1] === "secret") {
      events.push(`delete-secret:${args[2]}`);
      return ok();
    }
    if (args.includes("secrets")) {
      return ok(`${(overrides.internalSecretsInCluster ?? []).join("\n")}\n`);
    }
    // N70: legacy-state pool-topology migration reads build-scoped Deployments as JSON.
    if (
      args.includes("deployments") &&
      args.includes("json") &&
      j.includes("app.kubernetes.io/version=buildm")
    ) {
      return ok(
        JSON.stringify({
          items: fixturePools.map((pool) => ({
            metadata: {
              name: `rel-${pool}-buildm`,
              labels: {
                "app.kubernetes.io/component": pool,
                "app.kubernetes.io/version": "buildm",
              },
            },
          })),
        }),
      );
    }
    if (args.includes("deployments") && args.includes("json")) {
      if (overrides.referencedSecrets === "unreadable") {
        return fail("Unable to connect to the server");
      }
      if (overrides.referencedSecrets === "invalid") return ok("not json at all");
      const refs = overrides.referencedSecrets ?? [];
      return ok(
        JSON.stringify({
          items: [
            {
              spec: {
                template: {
                  spec: {
                    containers: [
                      {
                        env: [
                          { name: "NEXT_BUILD_ID", value: "buildn" },
                          ...refs.map((name) => ({
                            name: "INTERNAL_HEADER_SECRET",
                            valueFrom: { secretKeyRef: { name, key: "secret" } },
                          })),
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
    if (args.includes("get-credentials")) {
      events.push("get-credentials");
      return ok();
    }
    // S23: image-digest pinning is fail-closed, so the harness must answer for it. Local
    // daemon knows the digest; the registry fallback is never reached on the happy path.
    if (args.includes("inspect") && j.includes("RepoDigests")) {
      const ref = args[args.length - 1]!;
      return ok(`linux/amd64\n${ref.slice(0, ref.lastIndexOf(":"))}@sha256:${"a".repeat(64)}\n`);
    }
    if (j.includes("clusterIpv4Cidr")) return ok("10.4.0.0/14\n");
    // S22: strict-posture node-range discovery — cluster subnetwork, then its primary
    // range, then any extra node-pool subnets (empty here: one subnet, like Autopilot).
    if (j.includes("value(subnetwork)")) return ok("default\n");
    if (j.includes("ipCidrRange")) return ok("10.128.0.0/20\n");
    if (args.includes("node-pools")) return ok("\n");
    if (args.includes("addresses") && args.includes("describe")) {
      return fail("not found"); // → create via execOrThrow
    }
    if (args.includes("crd")) return ok("gcphttpfilters.networking.gke.io\n");
    if (args.includes("secret")) return ok(""); // cache-disabled secret delete
    // N20: active-Service discovery for the unreadable-state recovery path.
    if (args.includes("svc")) {
      if (overrides.activeServicesFail) {
        return fail("Unable to connect to the server");
      }
      return ok(overrides.activeServices ?? "rel-ssr|ssr|buildm\n");
    }
    // N20: the serving build's raw id comes from the selected Deployment's image tag.
    if (args.includes("deployments") && j.includes("containers[0].image")) {
      return ok(overrides.servingImages ?? `rel-ssr-buildm|${REGISTRY}/nextjs-app-ssr:buildm\n`);
    }
    // Complete outgoing Deployment read. Deploy extracts only replicas; the pod template is
    // deliberately unknown to it and must never be re-rendered into the incoming chart.
    if (
      args[0] === "get" &&
      args[1] === "deployment" &&
      args.includes("--ignore-not-found") &&
      args[args.indexOf("-o") + 1] === "json"
    ) {
      if (overrides.replicasProbeGone) return ok("");
      const name = args[args.indexOf("deployment") + 1]!;
      const live = { ...DEFAULT_PREV_LIVE, ...overrides.prevLive };
      return ok(
        JSON.stringify({
          apiVersion: "apps/v1",
          kind: "Deployment",
          metadata: { name, namespace: "default", annotations: { "example.com/live": "yes" } },
          spec: { replicas: live.replicas, template: DEFAULT_PREV_POD_TEMPLATE },
        }),
      );
    }
    if (args[0] === "patch" && args[1] === "deployment") {
      const body = JSON.parse(args[args.length - 1]!) as {
        metadata?: { annotations?: Record<string, string>; labels?: Record<string, string> };
      };
      events.push(
        `preserve-deployment:${args[2]}:${body.metadata?.labels?.["adapter-k8s.dev/release"]}`,
      );
      if (overrides.outgoingDeploymentMetadataPatchFails) {
        return fail("deployment metadata patch denied");
      }
      return ok();
    }
    // 7a-bis (D2) existence probe on the routing tier, which also carries that tier's OWN
    // replica count — the number D2's rollout budget is derived from (A2-repair). 4 replicas
    // is where its HPA sits under load; the pool tier's count is irrelevant to it. MUST come
    // before the N64 branch below: the two probes read the same jsonpath and differ only in
    // which Deployment they name.
    if (args[0] === "get" && args[1] === "deployment" && args[2] === "rel-routing-service") {
      return ok(`rel-routing-service|${overrides.routingReplicas ?? 4}`);
    }
    // N64: pre-cutover capacity probe on the NEW build's Deployment (short jsonpath).
    if (j.includes("jsonpath={.metadata.name}|{.spec.replicas}")) {
      if (overrides.newBuildReplicasProbeFails) {
        return fail("connection refused");
      }
      const name = args[args.indexOf("deployment") + 1]!;
      return ok(`${name}|${overrides.newBuildReplicas ?? 1}`);
    }
    // N31: pool-existed-before probe (stable active Service).
    if (args.includes("service") && args.includes("--ignore-not-found")) {
      if (overrides.poolServiceProbeFails) {
        return fail("Unable to connect to the server");
      }
      const svcName = args[args.indexOf("service") + 1]!;
      if (overrides.poolServiceMissing) return ok("");
      if (args[args.indexOf("-o") + 1] === "json") {
        const pool = svcName.slice(`${RELEASE}-`.length);
        return ok(
          JSON.stringify({
            kind: "Service",
            metadata: {
              name: svcName,
              resourceVersion: "123",
              labels: {
                "app.kubernetes.io/name": RELEASE,
                "app.kubernetes.io/component": pool,
                "app.kubernetes.io/managed-by": "Helm",
              },
              annotations: {
                "meta.helm.sh/release-name": RELEASE,
                "meta.helm.sh/release-namespace": "default",
              },
            },
            spec: {
              selector: {
                "app.kubernetes.io/name": RELEASE,
                "app.kubernetes.io/component": pool,
                "app.kubernetes.io/version": "buildm",
              },
            },
          }),
        );
      }
      return ok(`service/${svcName}\n`);
    }
    if (args[0] === "get" && args[1] === "service" && args.includes("json")) {
      const svcName = args[2]!;
      if (svcName === overrides.activeSelectorReadFailsFor) {
        return fail("services is forbidden");
      }
      const pool = svcName.slice(`${RELEASE}-`.length);
      return ok(
        JSON.stringify({
          metadata: { name: svcName },
          spec: {
            selector: overrides.activeSelectorByPool?.[pool] ?? {
              "app.kubernetes.io/name": RELEASE,
              "app.kubernetes.io/component": pool,
              "app.kubernetes.io/version": "buildm",
            },
          },
        }),
      );
    }
    if (args.includes("configmaps")) {
      // The GC sweeps are label-scoped per component; answer each listing with its own
      // kind only (an imperative release has no emit-metadata ConfigMaps at all).
      if (j.includes("component=emit-metadata")) return ok("");
      // Snapshot-pruning listing: previous build's snapshot + a stale one.
      return ok(`${SNAP_PREV}\n${SNAP_STALE}\n`);
    }
    if (args.includes("httproute")) return ok("GCPHTTPFilter");
    if (args.includes("wait")) return ok(""); // route-ext job
    if (args.includes("rollout")) {
      events.push(`rollout:${args.find((a) => a.startsWith("deployment/"))}`);
      return ok();
    }
    if (args.includes("pods")) {
      // Health gate + diagnostics. The gate's jsonpath asks for name|Ready|component
      // (N64 counts ready pods PER POOL); the diagnostics one asks name|phase.
      // NOTE: the real jsonpath escapes the dots (`app\.kubernetes\.io/component`).
      const wantsComponent = j.includes("/component}");
      const ready = overrides.podsNeverReady ? "False" : "True";
      const rows = fixturePools.flatMap((pool) => {
        // Default: the count deploy asks for at 7a-ter — the outgoing build's live
        // replicas (N64 scales the new build up to match before the gate).
        const count =
          overrides.readyPerPool?.[pool] ?? overrides.podReplicas ?? DEFAULT_PREV_LIVE.replicas;
        return Array.from({ length: count }, (_, i) =>
          wantsComponent
            ? `rel-${pool}-buildn-abc${i}|${ready}|${pool}`
            : `rel-${pool}-buildn-abc${i}|${overrides.podsNeverReady ? "Pending" : "Running"}`,
        );
      });
      return ok(`${rows.join("\n")}\n`);
    }
    // The outgoing HPA is deliberately omitted from the new Helm manifest, but must stay live
    // while its build serves. Its by-name read/keep/delete lifecycle is separate from N67's
    // new-build HPA read/patch lifecycle below.
    if (args.includes("hpa")) {
      const hpaName = args[args.indexOf("hpa") + 1]!;
      if (args[0] === "get" && args.includes("-o") && args[args.indexOf("-o") + 1] === "name") {
        if (overrides.outgoingHpaProbeFails) {
          return fail("horizontalpodautoscalers is forbidden");
        }
        return overrides.outgoingHpaPresent === false
          ? ok("")
          : ok(`horizontalpodautoscaler.autoscaling/${hpaName}\n`);
      }
      if (args[0] === "patch") {
        const body = JSON.parse(args[args.length - 1]!) as {
          metadata?: { annotations?: Record<string, string>; labels?: Record<string, string> };
          spec?: { maxReplicas?: number; minReplicas?: number };
        };
        if (body.metadata?.annotations?.["helm.sh/resource-policy"] === "keep") {
          events.push(
            `preserve-hpa:${hpaName}:${body.metadata.labels?.["adapter-k8s.dev/release"]}`,
          );
          if (overrides.outgoingHpaMetadataPatchFails) {
            return fail("hpa metadata patch denied");
          }
          return ok();
        }
      }
      if (args.includes("delete")) {
        events.push(`delete-hpa:${hpaName}`);
        if (overrides.outgoingHpaDeleteFails) {
          return fail("hpa deletion denied");
        }
        return ok("");
      }
      // N67: the new build's HPA — read (min|max), raised for the warm-up, restored after.
      // MUST come before the generic `patch` branch below, which assumes a Service.
      if (args.includes("patch")) {
        const body = JSON.parse(args[args.length - 1]!) as {
          spec: { maxReplicas?: number; minReplicas?: number };
        };
        events.push(`hpa-bounds:${hpaName}:${body.spec.minReplicas}:${body.spec.maxReplicas}`);
        if (overrides.newBuildHpaPatchFails) {
          return fail("hpa patch denied by webhook");
        }
        return ok();
      }
      if (overrides.newBuildHpaReadFails) {
        return fail("connection refused");
      }
      if (overrides.newBuildHpa === null) return ok(""); // --ignore-not-found: absent
      const min = overrides.newBuildHpa?.min ?? 1;
      const max = overrides.newBuildHpa?.max ?? 3;
      return ok(`${hpaName}|${min}|${max}`);
    }
    if (args.includes("patch")) {
      if (args.includes("--type=merge") && args[args.length - 1]?.includes("resourceVersion")) {
        events.push(`retain-stable:${args[1]}:${args[2]}`);
        return ok();
      }
      const svc = args[args.indexOf("service") + 1]!;
      events.push(`patch:${svc}`);
      if (svc === overrides.patchFailsFor) {
        return fail("denied by webhook");
      }
      return ok();
    }
    if (args.includes("scale")) {
      // Two different scales exist now: N64's pre-cutover capacity match on the NEW build,
      // and 7f's park-the-previous-build-at-zero. Event names keep them apart so the
      // "nothing was scaled down" assertions on abort paths stay meaningful.
      const target = args.find((a) => a.startsWith("deployment/"));
      events.push(args.includes("--replicas=0") ? `scale:${target}` : `scaleup:${target}`);
      return ok();
    }
    if (args.includes("deployments")) {
      // New-build discovery has a version= label; the cleanup list does not.
      if (j.includes("version=")) return ok("rel-ssr-buildn\nrel-routing-service\n");
      return ok("rel-ssr-buildn\nrel-ssr-buildm\nrel-routing-service\n");
    }
    if (args.includes("jobs")) return ok("");
    if (args.includes("exec")) return ok("200 OK");
    if (args.includes("logs")) return ok("");
    return ok();
  });
}

function happyCompositionCluster(deployedPlans: Record<string, CompositionPlan> = {}) {
  const cluster = happyCluster();
  return vi.fn(async (cmd: string, args: string[]) => {
    const raw = args.at(-1);
    if (cmd === "kubectl" && args.includes("--raw") && raw === "/version") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ gitVersion: "v1.35.2-gke.10" }),
        stderr: "",
      };
    }
    if (
      cmd === "kubectl" &&
      args.includes("--raw") &&
      raw?.startsWith("/apis/discovery.k8s.io/v1/namespaces/")
    ) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ items: [{ endpoints: [{ conditions: { ready: true } }] }] }),
        stderr: "",
      };
    }
    if (cmd === "kubectl" && args.includes("--raw")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          resources: [
            { name: "services", kind: "Service" },
            { name: "deployments", kind: "Deployment" },
            { name: "horizontalpodautoscalers", kind: "HorizontalPodAutoscaler" },
            { name: "poddisruptionbudgets", kind: "PodDisruptionBudget" },
            { name: "networkpolicies", kind: "NetworkPolicy" },
            { name: "endpointslices", kind: "EndpointSlice" },
          ],
        }),
        stderr: "",
      };
    }
    if (cmd === "kubectl" && args[0] === "get" && args[1] === "configmap") {
      const plan = Object.values(deployedPlans).find(
        (entry) => compositionPlanConfigMapName(RELEASE, entry.metadata.buildId) === args[2],
      );
      if (plan) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            metadata: {
              annotations: {
                "adapter-k8s.dev/composition-digest": fingerprintCompositionPlan(plan),
              },
            },
            data: { "plan.json": JSON.stringify(plan) },
          }),
          stderr: "",
        };
      }
    }
    if (cmd === "gcloud" && args.includes("delete") && args.includes("rel-cache")) {
      events.push("cache-delete");
    }
    return cluster(cmd, args);
  });
}

const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });
type ExecResult = ReturnType<typeof ok>;
/** Answers one kubectl/gcloud/helm call, or returns nothing to fall through to the scripted cluster. */
type Intercept = (cmd: string, args: string[]) => ExecResult | undefined | void;

// One event log per test: every scripted mutation appends to it, so ordering invariants
// (keep BEFORE helm, selector patch AFTER the gate, state commit BEFORE cleanup) are assertable.
let events: string[];

function withIntercept(
  cluster: (cmd: string, args: string[]) => Promise<ExecResult>,
  intercept?: Intercept,
): void {
  vi.mocked(execCapture).mockImplementation((async (cmd: string, args: string[]) => {
    return intercept?.(cmd, args) ?? cluster(cmd, args);
  }) as never);
}
const useCluster = (overrides: Parameters<typeof happyCluster>[0] = {}, intercept?: Intercept) =>
  withIntercept(happyCluster(overrides), intercept);
const useCompositionCluster = (
  deployedPlans: Record<string, CompositionPlan> = {},
  intercept?: Intercept,
) => withIntercept(happyCompositionCluster(deployedPlans), intercept);

const deploy = (extra: Partial<Parameters<typeof runDeploy>[0]> = {}) =>
  runDeploy({ projectDir: PROJECT, releaseName: RELEASE, skipBuild: true, ...extra });

/** Runs a deploy whose readiness/capacity gate never passes, through the full poll budget. */
async function deployUntilGateExpires(): Promise<void> {
  vi.useFakeTimers();
  const assertion = expect(deploy()).rejects.toThrow(/process\.exit:1/);
  for (let i = 0; i < READY_POLL_ATTEMPTS + 6; i++) await vi.advanceTimersByTimeAsync(5000);
  await assertion;
}

/** Deploy state with "buildm" serving `pools` (and, unless `previous` is null, an older build). */
function servingState(
  pools: string[],
  previous: string | null = "buildm0",
  extra: Record<string, unknown> = {},
): void {
  vi.mocked(readState).mockResolvedValue({
    buildId: "buildm",
    previousBuildId: previous,
    poolTopologies: { buildm: pools, ...(previous ? { [previous]: pools } : {}) },
    ...extra,
  } as never);
}
const planAnchor = (plan: CompositionPlan) => ({
  digest: fingerprintCompositionPlan(plan),
  targetFingerprint: plan.target.fingerprint,
});

// Managed-cache fixtures. `cacheInfra` is infrastructure.json after a managed cache was provisioned;
// BYO_CACHE is build metadata for a bring-your-own (external) cache.
const cacheInfra = (cacheRegion = "us-central1", extra: InfraFixture = {}): InfraFixture => ({
  ...BASE_INFRA,
  cacheRegion,
  cacheProjectId: "my-project",
  ...extra,
});
const BYO_CACHE = { cacheEnabled: true, cacheManaged: false };
const managedCache = (
  extra: { region?: string; sizeGb?: number; tier?: "BASIC" | "STANDARD_HA"; auth?: boolean } = {},
) => ({ kind: "managed", sizeGb: 1, tier: "BASIC", auth: true, ...extra }) as const;
/**
 * A composed build "buildm" with `outgoingCache` is serving and a composed external-cache build
 * lands. Returns the outgoing plan so a test can publish (or withhold) its cluster anchor.
 */
function composedTransitionToExternal(
  outgoingCache: Parameters<typeof gkeCompositionPlan>[0]["cache"],
  infra?: InfraFixture,
): CompositionPlan {
  const outgoing = gkeCompositionPlan({ buildId: "buildm", cache: outgoingCache });
  setupFs({
    compositionPlan: gkeCompositionPlan({ cache: "external" }),
    ...(infra ? { infra } : {}),
    metadata: BYO_CACHE,
  });
  servingState(["ssr"], "buildm0", { compositionPlans: { buildm: planAnchor(outgoing) } });
  return outgoing;
}
const infraWrites = (): string[] =>
  vi
    .mocked(writeFileSync)
    .mock.calls.filter(([p]) => p === infraPath)
    .map(([, content]) => String(content));
const cacheInstanceDeleted = (): boolean =>
  kubectlLines().some((line) => line.includes("redis instances delete rel-cache"));

/** The chart-rendered HPA the new build's "ssr" Deployment is bound to (N67 warm-up target). */
const NEW_HPA = poolResourceNames(RELEASE, "ssr", "buildn").hpa;

/** The state a plain buildm -> buildn cutover commits. */
const COMMITTED_STATE = {
  buildId: "buildn",
  previousBuildId: "buildm",
  poolTopologies: { buildm: ["ssr"], buildn: ["ssr"] },
  cdnTags: { buildn: cdnTagForBuildId("buildn") },
  // The build just installed serves /readyz, so the NEXT deploy may flip the load
  // balancer's HealthCheckPolicy to readiness without stranding it.
  readinessPathSupported: true,
  // S23: the routing image is now pinned to its digest on every path (the harness's
  // `docker inspect` answers, as a real daemon does after a push), so state records it.
  routingImageDigests: { buildn: `sha256:${"a".repeat(64)}` },
  targetPlatforms: { buildn: "linux/amd64" },
  // N69: the floor writeState stamps above — the prior state carried no generation.
  basedOnGeneration: null,
};
const expectCommitted = (state: unknown, namespace = "default") =>
  expect(writeState).toHaveBeenCalledWith(PROJECT, state, RELEASE, namespace, {
    clusterOnly: false,
  });

const printed = (stream: "log" | "warn" | "error") => (): string =>
  vi
    .mocked(console[stream])
    .mock.calls.map((c) => String(c[0]))
    .join("\n");
const printedLogs = printed("log");
const printedWarnings = printed("warn");
const printedErrors = printed("error");
const kubectlLines = (): string[] =>
  vi.mocked(execCapture).mock.calls.map(([, args]) => args.join(" "));
const helmUpgradeArgs = (): string[] =>
  vi
    .mocked(execOrThrow)
    .mock.calls.find(([cmd, args]) => cmd === "helm" && args[0] === "upgrade")?.[1] ?? [];
const helmArgLine = (): string => helmUpgradeArgs().join(" ");
/** The JSON body (last argv element) of the first kubectl call matching `match`. */
const patchBody = (match: (args: string[]) => boolean) =>
  JSON.parse(
    vi
      .mocked(execCapture)
      .mock.calls.find(([, args]) => match(args))![1]
      .at(-1)!,
  );
const retainedChartFiles = (): string[] =>
  vi
    .mocked(writeFileSync)
    .mock.calls.map(([p]) => path.basename(String(p)))
    .filter((name) => name.includes("-prev-"));

beforeEach(() => {
  vi.clearAllMocks();
  events = [];
  setupFs();
  vi.mocked(execOrThrow).mockImplementation((async (cmd: string, args: string[]) => {
    if (cmd === "helm") events.push("helm");
    if (args.includes("get-credentials")) events.push("get-credentials");
    return ok();
  }) as never);
  vi.mocked(execCaptureStdin).mockResolvedValue(ok() as never);
  servingState(["ssr"]);
  vi.mocked(writeState).mockImplementation((async () => {
    events.push("writeState");
  }) as never);
  vi.mocked(invalidateCdnBuildTag).mockImplementation((async () => {
    events.push("cdn-invalidate");
  }) as never);
  vi.mocked(retainLiveRoutingManifest).mockImplementation((async () => {
    events.push("retain-routing-manifest");
    return { status: "retained", snapshotName: SNAP_PREV };
  }) as never);
  vi.mocked(revertRoutingServiceToBuild).mockImplementation((async () => {
    events.push("revert-edge");
  }) as never);
  vi.mocked(runDomainChecks).mockResolvedValue(undefined as never);
  vi.mocked(provisionMemorystore).mockResolvedValue({ host: "10.0.0.1", port: 6379 } as never);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("runDeploy — orchestration", () => {
  // The lifecycle stack probes Helm capabilities before reading skipped-build metadata; that
  // probe is read-only and still precedes every build/push/credential/cluster mutation.
  it.each([
    ["an arm64 build", { targetPlatform: "linux/arm64" }, "linux/amd64"],
    // Pre-platform metadata is amd64: relabeling it would mislabel its x64 Sharp staging.
    ["pre-platform (amd64) metadata", {}, "linux/arm64"],
  ])(
    "rejects a deploy-time platform override that differs from %s",
    async (_name, metadata, requested) => {
      const built = requested === "linux/amd64" ? "linux/arm64" : "linux/amd64";
      setupFs({ metadata });
      vi.stubEnv("ADAPTER_K8S_TARGET_PLATFORM", requested);
      useCluster();

      await expect(deploy()).rejects.toThrow(
        `targets "${built}", but this deploy requested "${requested}"`,
      );
      expect(execCapture).toHaveBeenCalledOnce();
      expect(execCapture).toHaveBeenCalledWith("helm", ["upgrade", "--help"], {
        timeoutMs: EXEC_TIMEOUTS.kubectl,
      });
    },
  );

  it("happy path: build → push → helm → rollout → health → selector patch → state commit → CDN invalidate → previous scaled down, in that order", async () => {
    useCluster();

    await deploy();

    const order = [
      "get-credentials",
      "retain-routing-manifest",
      "helm",
      "rollout:deployment/rel-ssr-buildn",
      "rollout:deployment/rel-routing-service",
      "patch:rel-ssr",
      "writeState",
      "cdn-invalidate",
      "scale:deployment/rel-ssr-buildm",
    ];
    const positions = order.map((e) => events.indexOf(e));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));

    // State committed with the swapped builds, recording the new build's CDN tag (M13).
    expectCommitted(COMMITTED_STATE);
    // CDN invalidated for the OUTGOING build. Prior state (legacy) recorded no tag for
    // it, so no recordedTag is passed — cdn-invalidate falls back to the full purge (M13).
    expect(invalidateCdnBuildTag).toHaveBeenCalledWith(
      expect.objectContaining({
        buildId: "buildm",
        releaseName: RELEASE,
        projectId: "my-project",
        recordedTag: undefined,
      }),
    );
    // Helm pinned to the namespace init binds Workload Identity to.
    expect(helmArgLine()).toContain("--namespace default --create-namespace");
    expect(helmUpgradeArgs()).not.toContain("--take-ownership");
    expect(helmUpgradeArgs()).toEqual(
      expect.arrayContaining(["--server-side=true", "--force-conflicts"]),
    );
    // Docker push happened for the pool and the routing service (legacy fixture omits
    // imageRepositories, so deploy agrees with the pre-upgrade staged chart's names).
    const dockerCalls = vi
      .mocked(execOrThrow)
      .mock.calls.filter(([cmd]) => cmd === "docker")
      .map(([, a]) => a.join(" "));
    expect(dockerCalls.some((a) => a.includes(`nextjs-app-ssr:buildn`))).toBe(true);
    expect(dockerCalls.some((a) => a.includes(`routing-service:buildn`))).toBe(true);
    // Health gate scoped pool pods by exact component label, not a name substring.
    const podsQuery = vi
      .mocked(execCapture)
      .mock.calls.find(([, a]) => a.includes("pods") && a.some((x) => x.includes("version=")));
    expect(podsQuery?.[1].join(" ")).toContain("app.kubernetes.io/component!=routing-service");
    // The routing deployment was NOT rollout-waited by the POOL loop (exact-name exclusion):
    // it appears exactly once — from the dedicated 7a-bis check.
    expect(events.filter((e) => e === "rollout:deployment/rel-routing-service")).toHaveLength(1);
    // A2-repair, through the CLI entrypoint: the two rollout gates carry DIFFERENT budgets.
    // D1 awaits per-build Deployments that are being created, so its pods come up in parallel
    // (600s, fixed); D2 awaits the one Deployment helm patches in place, so it surges serially
    // and derives its wait from its own tier's live replica count (4 x 285s here). A2 shipped
    // with one budget for both, taken from the POOL replica counts.
    const rolloutWaits = Object.fromEntries(
      vi
        .mocked(execCapture)
        .mock.calls.filter(([, a]) => a[0] === "rollout")
        .map(([, a]) => [
          a.find((x) => x.startsWith("deployment/"))!,
          a.find((x) => x.startsWith("--timeout=")),
        ]),
    );
    expect(rolloutWaits["deployment/rel-ssr-buildn"]).toBe("--timeout=600s");
    expect(rolloutWaits["deployment/rel-routing-service"]).toBe("--timeout=1140s");
    // Cleanup never deletes the routing deployment.
    const deletes = vi
      .mocked(execCapture)
      .mock.calls.filter(([, a]) => a.includes("delete"))
      .map(([, a]) => a.join(" "));
    expect(deletes.some((a) => a.includes("deployment rel-routing-service"))).toBe(false);
    // N87: a release already on per-build internal Secret names has nothing to migrate.
    expect(events.filter((e) => e.startsWith("annotate:"))).toEqual([]);
    // Post-deploy health checks ran.
    expect(runDomainChecks).toHaveBeenCalledWith({
      projectDir: PROJECT,
      releaseName: RELEASE,
    });
  });

  it("builds every container from the selected variant output", async () => {
    vi.stubEnv("ADAPTER_K8S_CONFIG", "staging");
    setupFs({ outputName: "output.staging", infrastructureName: "infrastructure.staging.json" });
    useCluster();

    await deploy();

    const dockerBuilds = vi
      .mocked(execOrThrow)
      .mock.calls.filter(([cmd, args]) => cmd === "docker" && args.includes("build"))
      .map(([, args]) => args.join(" "));
    expect(dockerBuilds).toEqual([
      expect.stringContaining(".k8s-adapter/output.staging/pools/ssr"),
      expect.stringContaining(".k8s-adapter/output.staging/routing-service"),
    ]);
  });

  it("keeps a rollback-created HPA active through warm-up, then deletes it before parking", async () => {
    useCluster({
      prevLive: { replicas: 5 },
      readyPerPool: { ssr: 5 },
      // The object exists only in the cluster, as after rollback's `kubectl autoscale`.
      // It is intentionally absent from the retained files asserted below.
      outgoingHpaPresent: true,
    });

    await deploy();

    expect(retainedChartFiles()).toEqual(["ssr-prev-service.yaml"]);
    const keepHpa = events.indexOf("preserve-hpa:rel-ssr-buildm-hpa:rel");
    expect(keepHpa).toBeGreaterThanOrEqual(0);
    expect(keepHpa).toBeLessThan(events.indexOf("helm"));
    const hpaMetadata = patchBody(
      (args) => args[0] === "patch" && args[1] === "hpa" && args[2] === "rel-ssr-buildm-hpa",
    ).metadata;
    expect(hpaMetadata).toMatchObject({
      annotations: { "helm.sh/resource-policy": "keep" },
      labels: {
        "adapter-k8s.dev/release": "rel",
        "app.kubernetes.io/name": "rel",
        "app.kubernetes.io/component": "ssr",
        "app.kubernetes.io/version": "buildm",
      },
    });
    expect(hpaMetadata.labels).not.toHaveProperty("app.kubernetes.io/managed-by");

    const stateCommit = events.indexOf("writeState");
    const deleteHpa = events.indexOf("delete-hpa:rel-ssr-buildm-hpa");
    expect(stateCommit).toBeGreaterThanOrEqual(0);
    expect(deleteHpa).toBeGreaterThan(stateCommit);
    expect(events.indexOf("scale:deployment/rel-ssr-buildm")).toBeGreaterThan(deleteHpa);
  });

  it("leaves the rollback Deployment running when its outgoing HPA cannot be deleted", async () => {
    useCluster({ outgoingHpaDeleteFails: true });

    await deploy();

    expect(events).toContain("writeState");
    expect(events).toContain("delete-hpa:rel-ssr-buildm-hpa");
    expect(events).not.toContain("scale:deployment/rel-ssr-buildm");
    expect(printedWarnings()).toContain("could immediately undo the standby replica count");
  });

  it("uses Helm 3's client-side upgrade without passing Helm 4-only flags", async () => {
    useCluster({}, (cmd, args) =>
      cmd === "helm" && args[0] === "upgrade" && args.includes("--help")
        ? { exitCode: 0, stdout: HELM_3_UPGRADE_HELP, stderr: "" }
        : undefined,
    );

    await deploy();

    for (const flag of ["--take-ownership", "--server-side=true", "--force-conflicts"]) {
      expect(helmUpgradeArgs()).not.toContain(flag);
    }
  });

  it("rejects Helm older than 3.2 before any deployment mutation", async () => {
    vi.mocked(execCapture).mockResolvedValue(ok("Usage: helm upgrade [RELEASE] [CHART]") as never);

    await expect(runDeploy({ projectDir: PROJECT, releaseName: RELEASE })).rejects.toThrow(
      /does not support --create-namespace/,
    );

    expect(execOrThrow).not.toHaveBeenCalled();
    expect(execCaptureStdin).not.toHaveBeenCalled();
    expect(writeState).not.toHaveBeenCalled();
  });

  it("new build never healthy: no selector patch, no state commit, edge reverted, previous keeps serving", async () => {
    useCluster({ podsNeverReady: true });

    await deployUntilGateExpires();

    expect(events.some((e) => e.startsWith("patch:") || e.startsWith("scale:"))).toBe(false);
    expect(events).not.toContain("cdn-invalidate");
    expect(writeState).not.toHaveBeenCalled();
    // The outgoing autoscaler was transferred out of Helm before the upgrade and is never
    // deleted on this abort, so the build that still carries traffic keeps autoscaling.
    const keepHpa = events.indexOf("preserve-hpa:rel-ssr-buildm-hpa:rel");
    expect(keepHpa).toBeGreaterThanOrEqual(0);
    expect(keepHpa).toBeLessThan(events.indexOf("helm"));
    expect(events).not.toContain("delete-hpa:rel-ssr-buildm-hpa");
    // N25: helm overwrites the stable <release>-routing-manifest ConfigMap the routing
    // Deployment mounts BY NAME, so after helm the edge runs the NEW build's middleware/manifest
    // even if no routing pod rolled. The old message asserted the opposite ("No cutover
    // performed") and left the skew in place indefinitely; the abort now puts the edge back.
    expect(revertRoutingServiceToBuild).toHaveBeenCalledWith({
      releaseName: RELEASE,
      namespace: "default",
      targetBuildId: "buildm",
      registry: REGISTRY,
      targetImageDigest: undefined,
      failurePolicy: { kind: "gke", projectId: "my-project", extensionName: "rel-traffic-ext" },
      retainCurrentManifest: false,
    });
    const out = printedErrors();
    expect(out).toContain("did not become healthy within 10 minutes");
    // The claim is scoped to the POOLS; the edge is reported separately.
    expect(out).toContain("previous build's pools are still serving");
    expect(out).toContain("reverted to build buildm");
  });

  it.each([
    [
      "HPA cannot be read",
      { outgoingHpaProbeFails: true },
      /outgoing HPA.*Refusing to run `helm upgrade`/s,
    ],
    [
      "HPA cannot be transferred to keep",
      { outgoingHpaMetadataPatchFails: true },
      /preserve the outgoing HPA.*serving build must keep autoscaling/s,
    ],
    [
      "Deployment cannot be transferred to keep",
      { outgoingDeploymentMetadataPatchFails: true },
      /Could not preserve the outgoing Deployment.*Refusing to run `helm upgrade`/s,
    ],
  ])("aborts before Helm when the outgoing %s", async (_name, overrides, message) => {
    useCluster(overrides);

    await expect(deploy()).rejects.toThrow(message);

    expect(events).not.toContain("helm");
    expect(events.some((e) => e.startsWith("scale:"))).toBe(false);
  });

  it("selector patch failure: reverts the successful patches, no state commit, non-zero exit", async () => {
    setupFs({ metadata: { pools: ["ssr", "api"] } });
    servingState(["ssr", "api"]);
    useCluster({
      patchFailsFor: "rel-api",
      activeSelectorByPool: {
        ssr: {
          "app.kubernetes.io/name": "rel",
          "app.kubernetes.io/component": "legacy-fallback",
          "app.kubernetes.io/version": "buildm",
          "example.com/custom": "kept",
        },
      },
    });

    await expect(deploy()).rejects.toThrow(/process\.exit:1/);

    // rel-ssr was patched to its canonical pool/build, then restored byte-for-byte after the
    // rel-api patch failed.
    const patchCalls = vi
      .mocked(execCapture)
      .mock.calls.filter(
        ([, a]) => a.includes("patch") && a.includes("service") && a.includes("rel-ssr"),
      );
    expect(patchCalls).toHaveLength(2);
    const forward = JSON.parse(patchCalls[0]![1].at(-1)!)[1].value;
    expect(forward).toMatchObject({
      "app.kubernetes.io/component": "ssr",
      "app.kubernetes.io/version": "buildn",
      "example.com/custom": "kept",
    });
    const restored = JSON.parse(patchCalls[1]![1].at(-1)!)[1].value;
    expect(restored).toEqual({
      "app.kubernetes.io/name": "rel",
      "app.kubernetes.io/component": "legacy-fallback",
      "app.kubernetes.io/version": "buildm",
      "example.com/custom": "kept",
    });
    expect(writeState).not.toHaveBeenCalled();
    expect(invalidateCdnBuildTag).not.toHaveBeenCalled();
    expect(events.some((e) => e.startsWith("scale:"))).toBe(false);
    // N25: the Services are restored FIRST, then the edge.
    expect(events.indexOf("revert-edge")).toBeGreaterThan(events.lastIndexOf("patch:rel-ssr"));
    // Both outgoing autoscalers remain active after the partial selector flip is reverted.
    expect(events).toContain("preserve-hpa:rel-ssr-buildm-hpa:rel");
    expect(events).toContain("preserve-hpa:rel-api-buildm-hpa:rel");
    expect(events.some((e) => e.startsWith("delete-hpa:"))).toBe(false);
  });

  it("restores a re-added pool's component selector after topology rollback redirection", async () => {
    setupFs({ metadata: { pools: ["ssr", "api"] } });
    vi.mocked(readState).mockResolvedValue({
      buildId: "buildm",
      previousBuildId: "buildm0",
      poolTopologies: { buildm: ["ssr"], buildm0: ["ssr", "api"] },
    } as never);
    useCluster({
      activeSelectorByPool: {
        api: {
          "app.kubernetes.io/name": "rel",
          "app.kubernetes.io/component": "ssr",
          "app.kubernetes.io/version": "buildm",
        },
      },
    });

    await deploy();

    const apiPatch = vi
      .mocked(execCapture)
      .mock.calls.find(
        ([, args]) => args[0] === "patch" && args[1] === "service" && args[2] === "rel-api",
      );
    const selector = JSON.parse(apiPatch![1].at(-1)!)[1].value;
    expect(selector).toEqual({
      "app.kubernetes.io/name": "rel",
      "app.kubernetes.io/component": "api",
      "app.kubernetes.io/version": "buildn",
    });
  });

  it("dry-run: prints the plan and mutates nothing", async () => {
    useCluster();

    await deploy({ dryRun: true });

    expect(execCapture).not.toHaveBeenCalled();
    expect(execOrThrow).not.toHaveBeenCalled();
    expect(execCaptureStdin).not.toHaveBeenCalled();
    expect(writeState).not.toHaveBeenCalled();
    expect(invalidateCdnBuildTag).not.toHaveBeenCalled();
    expect(retainLiveRoutingManifest).not.toHaveBeenCalled();
    // Local state only (no cluster ConfigMap read) — no releaseName passed.
    expect(readState).toHaveBeenCalledWith(PROJECT);
    const printed = printedLogs();
    expect(printed).toContain("[dry-run] helm upgrade");
    expect(printed).toContain("[dry-run] Deploy plan complete");
    expect(printed).not.toContain("✓ Deploy complete");
    expect(printed).toContain("--namespace default --create-namespace");
    const helmPlans = printed.split("\n").filter((line) => line.includes("[dry-run] helm upgrade"));
    expect(helmPlans).toHaveLength(2);
    expect(helmPlans[0]).toContain("Helm 3.2–3.x, client-side upgrade");
    expect(helmPlans[0]).not.toContain("--server-side=true");
    expect(helmPlans[0]).not.toContain("--force-conflicts");
    expect(helmPlans[0]).not.toContain("global.networkPolicy.strict=false");
    expect(helmPlans[0]).toContain("global.networkPolicy.nodeCidrs={<discovered at deploy time>}");
    expect(helmPlans[0]).toContain("global.networkPolicy.podCidrs={<discovered at deploy time>}");
    expect(helmPlans[1]).toContain("Helm 4+, server-side upgrade");
    expect(helmPlans[1]).toContain("--server-side=true");
    expect(helmPlans[1]).toContain("--force-conflicts");
    expect(helmPlans[1]).not.toContain("global.networkPolicy.strict=false");
    expect(printed).toContain(
      "NetworkPolicy strict mode stays enabled; cluster CIDRs are discovered at deploy time.",
    );
  });

  it("dry-run: shows configured static CIDRs directly and only prints strict=false with --allow-no-network-policy", async () => {
    useCluster();
    setupFs({
      metadata: { nodeCidrs: ["10.0.0.0/16"], podCidrs: ["10.244.0.0/16"] },
    });

    await deploy({ dryRun: true });
    const withStatic = printedLogs();
    expect(withStatic).toContain("global.networkPolicy.nodeCidrs={10.0.0.0/16}");
    expect(withStatic).toContain("global.networkPolicy.podCidrs={10.244.0.0/16}");
    expect(withStatic).not.toContain("global.networkPolicy.strict=false");
    expect(withStatic).not.toContain("<discovered at deploy time>");

    vi.mocked(console.log).mockClear();
    setupFs();
    await deploy({ dryRun: true, allowNoNetworkPolicy: true });
    const withOptOut = printedLogs();
    expect(withOptOut).toContain("global.networkPolicy.strict=false");
  });
});

describe("runDeploy — guards and teardown", () => {
  // Deploy reads pool names from build-metadata.json and puts them in chart file paths, so the
  // message names that file while the CHARSET comes from the shared validator (emit and deploy
  // can never disagree). YAML-boolean names like "on" are legal and handled by QUOTING in the
  // templates — see N61 in deployment.ts.
  it.each([
    ["routing-service", /reserved for the routing tier/],
    ["SSR_Pool", /from build-metadata\.json/],
    ["ssr-", /Invalid pool name "ssr-"/],
  ])("rejects pool name %j before Helm", async (pool, message) => {
    setupFs({ metadata: { pools: [pool] } });
    useCluster();

    await expect(deploy()).rejects.toThrow(message);
    expect(events).not.toContain("helm");
  });

  it("exact-name filtering: a pool named routing-service-extra is rollout-waited like any pool", async () => {
    setupFs({
      metadata: { pools: ["ssr", "routing-service-extra"] },
    });
    useCluster({}, (_cmd, args) => {
      const j = args.join(" ");
      if (args.includes("deployments") && j.includes("version=")) {
        return ok("rel-ssr-buildn\nrel-routing-service-extra-buildn\nrel-routing-service\n");
      }
      return undefined;
    });

    await deploy();

    // The old substring filter would have skipped this pool's rollout wait entirely.
    expect(events).toContain("rollout:deployment/rel-routing-service-extra-buildn");
    expect(events).toContain("rollout:deployment/rel-ssr-buildn");
    expect(events).toContain("patch:rel-routing-service-extra");
  });

  it("fails closed when a recorded rollback Deployment is missing", async () => {
    useCluster({ replicasProbeGone: true });

    await expect(deploy()).rejects.toThrow(
      /recorded pool topology.*versioned Deployment.*missing/s,
    );
    expect(events).not.toContain("helm");
    expect(writeState).not.toHaveBeenCalled();
  });

  it("aborts when COMPOSED truncated names collide even though the bare build ids differ", async () => {
    // A long release+pool prefix pushes the differing tail of the build id past the
    // 63-char boundary: sanitizeK8sName(buildId) differs, but every composed resource
    // name is identical — the old bare-build-id guard waved this through.
    const longRelease = "a".repeat(40);
    const longPool = "p".repeat(20);
    setupFs({ metadata: { buildId: "build-one", pools: [longPool], cacheEnabled: false } });
    vi.mocked(readState).mockResolvedValue({
      buildId: "build-two",
      previousBuildId: null,
      poolTopologies: { "build-two": [longPool] },
    } as never);
    useCluster();

    await expect(
      runDeploy({ projectDir: PROJECT, releaseName: longRelease, skipBuild: true }),
    ).rejects.toThrow(/collides with the currently-serving build/);
    expect(events).not.toContain("helm");
    expect(writeState).not.toHaveBeenCalled();
  });

  it("--skip-build with pre-cacheManaged artifacts: cacheEnabled without cacheManaged is treated as MANAGED (no teardown)", async () => {
    // Regression: metadata from an older adapter version carries cacheEnabled but no
    // cacheManaged flag; the teardown branch then deleted a LIVE managed Memorystore.
    setupFs({
      infra: {
        ...BASE_INFRA,
        cacheRegion: "us-central1",
        cacheProjectId: "my-project",
      },
      metadata: { cacheEnabled: true },
    });
    useCluster();

    await deploy();

    const calls = kubectlLines();
    expect(calls.some((a) => a.includes("redis instances delete"))).toBe(false);
    expect(calls.some((a) => a.includes("delete secret"))).toBe(false);
    // Managed path taken instead (idempotent re-provision of the existing instance).
    expect(provisionMemorystore).toHaveBeenCalled();
  });

  it("prunes routing-manifest snapshots that belong to neither the current nor previous build", async () => {
    useCluster();

    await deploy();

    const deletes = vi
      .mocked(execCapture)
      .mock.calls.filter(([, a]) => a.includes("delete") && a.includes("configmap"))
      .map(([, a]) => a.join(" "));
    // Stale snapshot deleted; the previous build's (rollback target) kept.
    expect(deletes.some((a) => a.includes(SNAP_STALE))).toBe(true);
    expect(deletes.some((a) => a.includes(SNAP_PREV))).toBe(false);
    // The listing was scoped to this release's snapshot ConfigMaps.
    const listing = vi
      .mocked(execCapture)
      .mock.calls.find(
        ([, a]) =>
          a.includes("configmaps") &&
          a.some((value) => value.includes("component=routing-manifest-snapshot")),
      )![1]
      .join(" ");
    expect(listing).toContain("app.kubernetes.io/component=routing-manifest-snapshot");
    expect(listing).toContain(`app.kubernetes.io/name=${RELEASE}`);
    expect(listing).not.toContain("app.kubernetes.io/managed-by=adapter-k8s");
  });

  it("fails fast when a pool rollout status fails, leaving the pools alone and reverting the edge", async () => {
    useCluster({}, (_cmd, args) =>
      args.includes("rollout") && args.includes("deployment/rel-ssr-buildn")
        ? fail("error: deployment exceeded its progress deadline")
        : undefined,
    );

    const error: Error = await deploy().then(
      () => new Error("deploy unexpectedly succeeded"),
      (e) => e,
    );
    // A2: the message quotes the budget the gate actually waited, not the "120s" it
    // hardcoded for two rollout-budget revisions after the wait stopped being 120s. This is
    // the POOL gate (D1), whose Deployments are created fresh per build and whose pods
    // therefore come up in parallel — 600s, not a per-replica derivation.
    expect(error.message).toMatch(/did not finish rolling out within 600s/);
    // N25: the claim is scoped to the pools, and the edge is put back.
    expect(error.message).toMatch(
      /previous build's pools are still serving[\s\S]*reverted to build buildm/,
    );
    expect(events).toContain("revert-edge");
    // No selector patch, no state commit — the previous build keeps serving.
    expect(events.some((e) => e.startsWith("patch:"))).toBe(false);
    expect(writeState).not.toHaveBeenCalled();
  });

  it("aborts on a sanitized build-id collision with the serving build", async () => {
    setupFs({ metadata: { buildId: "abc", pools: ["ssr"], cacheEnabled: false } });
    vi.mocked(readState).mockResolvedValue({
      buildId: "abc-", // sanitizes to "abc" — identical to the new build's label
      previousBuildId: "abc0",
      poolTopologies: { "abc-": ["ssr"], abc0: ["ssr"] },
    } as never);
    useCluster();

    await expect(deploy()).rejects.toThrow(/collides with the currently-serving build/);
    expect(events).not.toContain("helm");
  });

  it("bootstraps a fresh namespace before claiming and provisioning managed cache", async () => {
    vi.mocked(execOrThrow).mockImplementation(async (cmd, args) => {
      if (cmd === "helm") events.push("helm");
      if (args.includes("get-credentials")) events.push("get-credentials");
      return ok();
    });
    vi.mocked(provisionMemorystore).mockImplementation(async () => {
      events.push("provision-cache");
      return { host: "10.0.0.1", port: 6379 };
    });
    setupFs({
      infra: { ...BASE_INFRA, namespace: "prod" },
      metadata: { cacheEnabled: true, cacheManaged: true, namespace: "prod" },
    });
    vi.mocked(readState).mockResolvedValue(null);
    const cluster = happyCluster();
    vi.mocked(execCapture).mockImplementation(async (cmd, args) => {
      if (cmd === "kubectl" && args[0] === "create" && args[1] === "namespace") {
        expect(args[2]).toBe("prod");
        events.push("create-namespace");
        return ok("namespace/prod created");
      }
      return cluster(cmd, args);
    });
    vi.mocked(execCaptureStdin).mockImplementation(async (_cmd, _args, input) => {
      const object = JSON.parse(input);
      if (object.kind === "ConfigMap" && object.metadata.namespace === "prod") {
        if (!events.includes("create-namespace")) {
          return fail('Error from server (NotFound): namespaces "prod" not found');
        }
        events.push("claim-cache");
      }
      return ok();
    });
    await expect(deploy()).resolves.toBeUndefined();
    expect(events.indexOf("get-credentials")).toBeLessThan(events.indexOf("create-namespace"));
    expect(events.indexOf("create-namespace")).toBeLessThan(events.indexOf("claim-cache"));
    expect(events.indexOf("claim-cache")).toBeLessThan(events.indexOf("provision-cache"));
    expect(events.indexOf("provision-cache")).toBeLessThan(events.indexOf("helm"));
  });

  it("threads a custom namespace through Helm, state, retention and every per-object kubectl call", async () => {
    setupFs({ infra: { ...BASE_INFRA, namespace: "prod" }, metadata: { namespace: "prod" } });
    // Outgoing capacity above the chart's HPA bounds, so the N67 warm-up read/patch/restore run.
    useCluster({
      prevLive: { replicas: 6 },
      newBuildHpa: { min: 1, max: 3 },
      readyPerPool: { ssr: 6 },
    });

    await deploy();

    expect(helmArgLine()).toContain("--namespace prod --create-namespace");
    expect(readState).toHaveBeenCalledWith(PROJECT, RELEASE, { namespace: "prod" });
    expect(retainLiveRoutingManifest).toHaveBeenCalledWith(RELEASE, "prod");
    expectCommitted(
      expect.objectContaining({ buildId: "buildn", previousBuildId: "buildm" }),
      "prod",
    );
    const callsNaming = (...names: string[]) =>
      vi
        .mocked(execCapture)
        .mock.calls.map(([, args]) => args)
        .filter((args) => names.every((name) => args.includes(name)));
    const outgoingHpa = callsNaming("hpa", "rel-ssr-buildm-hpa");
    const outgoingDeployment = callsNaming("deployment", "rel-ssr-buildm"); // N66: read + keep
    const warmUpHpa = callsNaming("hpa", NEW_HPA); // N67: read, temporary bounds, exact restore
    expect(outgoingHpa).not.toHaveLength(0);
    expect(outgoingDeployment).toHaveLength(2);
    expect(warmUpHpa).toHaveLength(3);
    for (const args of [...outgoingHpa, ...outgoingDeployment, ...warmUpHpa]) {
      expect(args.slice(args.indexOf("-n"), args.indexOf("-n") + 2)).toEqual(["-n", "prod"]);
    }
  });

  it.each([
    [
      "a different namespace",
      { namespace: "staging" },
      /emitted for namespace "staging".*targets "prod"/s,
    ],
    [
      "no namespace (legacy output means default)",
      {},
      /emitted for namespace "default".*targets "prod"/s,
    ],
    // A malformed value must fail, not bypass the fingerprint.
    ["a malformed namespace", { namespace: 123 }, /Invalid namespace/],
  ])("refuses build output emitted for %s", async (_name, metadata, message) => {
    setupFs({ infra: { ...BASE_INFRA, namespace: "prod" }, metadata });

    await expect(deploy()).rejects.toThrow(message);
    expect(events).not.toContain("helm");
  });

  it('accepts an explicit namespace of "default" in infrastructure.json', async () => {
    setupFs({ infra: { ...BASE_INFRA, namespace: "default" } });
    useCluster();

    await deploy();

    expectCommitted(COMMITTED_STATE);
  });

  it("M13: passes the outgoing build's RECORDED tag to invalidation and carries it in state", async () => {
    // Prior state recorded the tag buildm's pods actually stamp (possibly under an older
    // derivation — deliberately not cdnTagForBuildId("buildm")). Cutover must hand that
    // exact value to cdn-invalidate and keep it recorded while buildm remains the
    // rollback target.
    const recordedPrev = `build-${"cd".repeat(32)}`;
    servingState(["ssr"], "buildm0", {
      cdnTags: { buildm: recordedPrev },
      targetPlatforms: { buildm: "linux/arm64", buildm0: "linux/amd64" },
    });
    useCluster();

    await deploy();

    expect(invalidateCdnBuildTag).toHaveBeenCalledWith(
      expect.objectContaining({ buildId: "buildm", recordedTag: recordedPrev }),
    );
    expectCommitted({
      ...COMMITTED_STATE,
      // Carried verbatim + the new build's own recording; buildm0 pruned (out of play).
      cdnTags: { buildm: recordedPrev, buildn: cdnTagForBuildId("buildn") },
      // The outgoing rollback target is carried; the older, out-of-play build is pruned.
      targetPlatforms: { buildm: "linux/arm64", buildn: "linux/amd64" },
    });
  });

  it("scale-down deletes the TEMPLATE-named HPA when the composed base exceeds the 59-char boundary", async () => {
    // 30-char release + "-ssr-" + 30-char build ids: deployment names truncate at 63,
    // HPA names at 59 (suffix reserved inside the cap, hpa.ts). The old
    // `${deployment}-hpa` reconstruction produced an invalid 67-char name, the delete
    // silently missed the real HPA, and the autoscaler rescaled the parked build.
    const longRelease = "r".repeat(30);
    const prevBuild = "buildm" + "x".repeat(24);
    const newBuild = "buildn" + "x".repeat(24);
    setupFs({ metadata: { buildId: newBuild, pools: ["ssr"], cacheEnabled: false } });
    vi.mocked(readState).mockResolvedValue({
      buildId: prevBuild,
      previousBuildId: null,
      poolTopologies: { [prevBuild]: ["ssr"] },
    } as never);
    useCluster({
      activeSelectorByPool: {
        [`${longRelease}-ssr`.slice(`${RELEASE}-`.length)]: {
          "app.kubernetes.io/name": longRelease,
          "app.kubernetes.io/component": "ssr",
          "app.kubernetes.io/version": sanitizeK8sName(prevBuild),
        },
      },
    });

    await runDeploy({ projectDir: PROJECT, releaseName: longRelease, skipBuild: true });

    const prevNames = poolResourceNames(longRelease, "ssr", prevBuild);
    // Guard the fixture's premise: this IS the divergent long-name case.
    expect(`${prevNames.deployment}-hpa`).not.toBe(prevNames.hpa);
    const hpaDeletes = vi
      .mocked(execCapture)
      .mock.calls.filter(([, a]) => a.includes("delete") && a.includes("hpa"))
      .map(([, a]) => a as string[]);
    // The delete targeted the name renderHPA stamped — cross-checked against the
    // actual template output, not just the helper.
    const renderedHpaName = renderHPA({
      poolName: "ssr",
      buildId: prevBuild,
      releaseName: longRelease,
    }).match(/^\s*name: (\S+)/m)![1];
    expect(prevNames.hpa).toBe(renderedHpaName);
    expect(hpaDeletes.some((a) => a.includes(prevNames.hpa))).toBe(true);
    // No call anywhere used the invalid 67-char concatenation.
    const allArgs = vi.mocked(execCapture).mock.calls.flatMap(([, a]) => a as string[]);
    expect(allArgs).not.toContain(`${prevNames.deployment}-hpa`);
    // The deployment itself was still scaled to 0 under its own (63-char) name.
    expect(events).toContain(`scale:deployment/${prevNames.deployment}`);
  });

  it("fails with an actionable message when containerRegistry is missing", async () => {
    setupFs({ infra: { projectId: "my-project", region: "us-central1" } });
    useCluster();

    await expect(deploy()).rejects.toThrow(/missing containerRegistry.*adapter-k8s init/s);
  });

  it("names the file when infrastructure.json is malformed", async () => {
    vi.mocked(readFileSync).mockImplementation((p) => {
      if (p === infraPath) return "{not json";
      if (p === metaPath) return '{"buildId":"buildn","pools":["ssr"]}';
      return "";
    });
    await expect(deploy()).rejects.toThrow(
      new RegExp(`Failed to parse ${infraPath.replace(/[/.]/g, "\\$&")}`),
    );
  });

  it("refuses a legacy managed→BYO transition before Kubernetes or GCP changes", async () => {
    setupFs({ infra: cacheInfra(), metadata: BYO_CACHE });
    useCluster();

    await expect(deploy()).rejects.toThrow(
      /outgoing legacy build.*bring-your-own.*composition plan/s,
    );

    expect(cacheInstanceDeleted()).toBe(false);
    expect(kubectlLines().some((line) => line.includes("delete secret"))).toBe(false);
    expect(events).not.toContain("helm");
    expect(writeState).not.toHaveBeenCalled();
    expect(provisionMemorystore).not.toHaveBeenCalled();
  });

  it("refuses a composed transition when the outgoing managed build has no plan anchor", async () => {
    setupFs({ compositionPlan: gkeCompositionPlan({ cache: "external" }), metadata: BYO_CACHE });
    useCompositionCluster();

    await expect(deploy()).rejects.toThrow(/outgoing legacy build buildm.*bring-your-own/s);

    expect(events).not.toContain("helm");
    expect(provisionMemorystore).not.toHaveBeenCalled();
    expect(cacheInstanceDeleted()).toBe(false);
  });

  it("provisions the authenticated composition plan's managed Memorystore operation", async () => {
    const memorystore = {
      region: "europe-west1",
      sizeGb: 5,
      tier: "STANDARD_HA",
      auth: false,
    } as const;
    setupFs({
      compositionPlan: gkeCompositionPlan({ cache: managedCache(memorystore) }),
      metadata: { cacheEnabled: true, cacheManaged: true, cacheMemorystore: memorystore },
    });
    useCompositionCluster();

    await deploy();

    expect(provisionMemorystore).toHaveBeenCalledWith({
      ...memorystore,
      projectId: "my-project",
      releaseName: RELEASE,
      namespace: "default",
      network: "default",
      log: expect.any(Function),
    });
    // The coordinates are recorded as pending BEFORE the paid operation and settled after it.
    const pending = infraWrites().find((content) => content.includes("cacheProvisioningPending"));
    expect(pending).toContain('"cacheRegion": "europe-west1"');
    expect(pending).toContain('"cacheProjectId": "my-project"');
    expect(pending).toContain('"cacheProvisioningPending": "true"');
    expect(infraWrites().at(-1)).not.toContain("cacheProvisioningPending");
  });

  it("records pending cache coordinates before provisioning can fail", async () => {
    setupFs({
      compositionPlan: gkeCompositionPlan({ cache: managedCache() }),
      metadata: { cacheEnabled: true, cacheManaged: true },
    });
    useCompositionCluster();
    vi.mocked(provisionMemorystore).mockRejectedValueOnce(new Error("AUTH string unavailable"));

    await expect(deploy()).rejects.toThrow(/AUTH string unavailable/);

    const lastWrite = infraWrites().at(-1);
    expect(lastWrite).toContain('"cacheRegion": "us-central1"');
    expect(lastWrite).toContain('"cacheProjectId": "my-project"');
    expect(lastWrite).toContain('"cacheProvisioningPending": "true"');
    expect(events).not.toContain("helm");
  });

  it("requires a managed retry while a paid cache operation is pending", async () => {
    setupFs({
      compositionPlan: gkeCompositionPlan({ cache: "external" }),
      infra: cacheInfra("us-central1", { cacheProvisioningPending: "true" }),
      metadata: BYO_CACHE,
    });

    await expect(deploy()).rejects.toThrow(
      /managed-cache provision is pending.*Retry the same managed-cache plan/s,
    );

    expect(provisionMemorystore).not.toHaveBeenCalled();
    expect(events).not.toContain("helm");
  });

  it("refuses to infer a legacy cache project from mutable cluster coordinates", async () => {
    setupFs({
      compositionPlan: gkeCompositionPlan({ cache: managedCache() }),
      infra: { ...BASE_INFRA, cacheRegion: "us-central1" },
      metadata: { cacheEnabled: true, cacheManaged: true },
    });
    useCompositionCluster();

    await expect(deploy()).rejects.toThrow(
      /incomplete managed-cache identity.*cacheProjectId=undefined/s,
    );

    expect(provisionMemorystore).not.toHaveBeenCalled();
    expect(events).not.toContain("helm");
  });

  it("re-reads deploy state before Helm after paid-resource preparation", async () => {
    setupFs();
    vi.mocked(readState)
      .mockResolvedValueOnce({
        buildId: "buildm",
        previousBuildId: null,
        poolTopologies: { buildm: ["ssr"] },
      } as never)
      .mockResolvedValueOnce({
        buildId: "buildn",
        previousBuildId: "buildm",
        poolTopologies: { buildn: ["ssr"], buildm: ["ssr"] },
      } as never);
    useCluster();

    await expect(deploy()).rejects.toThrow(
      /state changed during release preparation.*stale state/s,
    );

    expect(readState).toHaveBeenCalledTimes(2);
    expect(events).not.toContain("helm");
  });

  it("refuses to orphan a managed cache when its project or region changes", async () => {
    const memorystore = {
      region: "europe-west1",
      sizeGb: 5,
      tier: "STANDARD_HA",
      auth: true,
    } as const;
    setupFs({
      compositionPlan: gkeCompositionPlan({ cache: managedCache(memorystore) }),
      infra: cacheInfra("us-central1"),
      metadata: { cacheEnabled: true, cacheManaged: true, cacheMemorystore: memorystore },
    });
    useCompositionCluster();

    await expect(deploy()).rejects.toThrow(
      /Cannot replace the managed cache.*us-central1.*europe-west1/s,
    );

    expect(provisionMemorystore).not.toHaveBeenCalled();
    expect(events).not.toContain("helm");
  });

  it("cleans a composed managed cache only after cutover using the outgoing plan's state anchor", async () => {
    const outgoing = composedTransitionToExternal(
      managedCache({ region: "europe-west1", sizeGb: 3 }),
      cacheInfra("europe-west1"),
    );
    useCompositionCluster({ buildm: outgoing });

    await deploy();

    const deleteCall = vi
      .mocked(execCapture)
      .mock.calls.find(
        ([cmd, args]) => cmd === "gcloud" && args.includes("delete") && args.includes("rel-cache"),
      );
    expect(deleteCall?.[1]).toEqual(expect.arrayContaining(["europe-west1", "my-project"]));
    expect(events.indexOf("cache-delete")).toBeGreaterThan(events.indexOf("writeState"));
    // The authority for the deletion was the outgoing build's authenticated plan ConfigMap.
    expect(
      kubectlLines().some((line) =>
        line.includes(`configmap ${compositionPlanConfigMapName(RELEASE, "buildm")}`),
      ),
    ).toBe(true);
  });

  it("preserves local cache coordinates when the coordination claim cannot be deleted", async () => {
    const outgoing = composedTransitionToExternal(
      managedCache({ region: "europe-west1", sizeGb: 3 }),
      cacheInfra("europe-west1"),
    );
    useCompositionCluster({ buildm: outgoing }, (cmd, args) =>
      cmd === "kubectl" && args.slice(0, 3).join(" ") === "delete configmap rel-cache-identity"
        ? fail("forbidden by RBAC")
        : undefined,
    );

    await deploy();

    expect(infraWrites()).toHaveLength(0);
    expect(printedWarnings()).toMatch(
      /cache was deleted.*coordination ConfigMap could not be removed.*coordinates were preserved/s,
    );
  });

  it("defers composed cache cleanup when the outgoing plan cannot be authenticated", async () => {
    composedTransitionToExternal(managedCache(), cacheInfra());
    useCompositionCluster(); // the outgoing plan's ConfigMap is not in the cluster

    await deploy();

    expect(cacheInstanceDeleted()).toBe(false);
    expect(printedWarnings()).toMatch(
      /could not authenticate.*NOT deleted.*outgoing build artifact.*adapter-k8s destroy/s,
    );
  });

  it("does not treat the cluster cache claim as cloud-deletion authority", async () => {
    const outgoing = composedTransitionToExternal(managedCache()); // no local cache coordinates
    useCompositionCluster({ buildm: outgoing }, (cmd, args) =>
      cmd === "kubectl" && args.slice(0, 3).join(" ") === "get configmap rel-cache-identity"
        ? ok(
            JSON.stringify({
              metadata: {
                labels: {
                  "app.kubernetes.io/name": RELEASE,
                  "app.kubernetes.io/component": "managed-cache-identity",
                  "adapter-k8s.dev/release": RELEASE,
                },
              },
              data: { projectId: "my-project", region: "us-central1" },
            }),
          )
        : undefined,
    );

    await deploy();

    expect(cacheInstanceDeleted()).toBe(false);
    expect(printedWarnings()).toMatch(
      /authenticated plan names my-project\/us-central1.*durable provisioning state records undefined\/undefined/s,
    );
  });

  it("ignores stale local cache markers when neither composed plan owns a managed cache", async () => {
    const outgoing = composedTransitionToExternal("external", cacheInfra());
    useCompositionCluster({ buildm: outgoing });

    await deploy();

    expect(cacheInstanceDeleted()).toBe(false);
  });

  it("aborts before Helm rather than adopting a foreign-owned non-cache Secret", async () => {
    setupFs({
      metadata: { cacheEnabled: true, cacheManaged: false },
    });
    useCluster({}, (cmd, args) =>
      cmd === "kubectl" &&
      args[0] === "get" &&
      args[1] === "secret" &&
      args[2] === "rel-valkey" &&
      args.some((arg) => arg.includes("resourceVersion"))
        ? {
            exitCode: 0,
            stdout:
              "rel-valkey|Opaque|foreign-app|database-credentials|Helm|foreign-release|default|123",
            stderr: "",
          }
        : undefined,
    );

    await expect(deploy()).rejects.toThrow(/foreign or incomplete ownership metadata/);

    expect(events).not.toContain("helm");
    const valkeyPatches = vi
      .mocked(execCapture)
      .mock.calls.filter(([, args]) => args[0] === "patch" && args[2] === "rel-valkey");
    expect(valkeyPatches).toHaveLength(0);
  });

  it("refuses to disable a legacy managed cache before deleting its Secret or instance", async () => {
    setupFs({
      infra: {
        ...BASE_INFRA,
        cacheRegion: "us-east1",
        cacheProjectId: "my-project",
      },
      metadata: { cacheManaged: false },
    });
    useCluster();

    await expect(deploy()).rejects.toThrow(/outgoing legacy build.*disabled caching/s);

    const calls = kubectlLines();
    expect(calls.some((a) => a.includes("delete secret rel-valkey"))).toBe(false);
    expect(calls.some((a) => a.includes("redis instances delete rel-cache"))).toBe(false);
    expect(events).not.toContain("helm");
  });

  it("BYO from the start (no cacheRegion): no teardown of anything", async () => {
    setupFs({
      metadata: { cacheEnabled: true, cacheManaged: false },
    });
    useCluster();

    await deploy();

    const calls = kubectlLines();
    expect(calls.some((a) => a.includes("redis instances delete"))).toBe(false);
    expect(calls.some((a) => a.includes("delete secret"))).toBe(false);
  });
});

describe("runDeploy — N20: unreadable deploy state must never read as a first deploy", () => {
  it("recovers the SERVING build from the active Service selector and retains it", async () => {
    // The outage: readClusterState returned null for every failure, so one transient
    // kubectl/RBAC error made previousBuildId null → no retained manifest injection (helm
    // DELETES the serving Deployment) and activeBuildId = the new build (Service repointed
    // at a build with zero ready pods, minutes before the health gate).
    vi.mocked(readState).mockRejectedValue(
      new ClusterStateReadError("kubectl exited 1: Unable to connect to the server"),
    );
    useCluster();

    await deploy();

    // helm was told about the live build, not "no previous build".
    expect(helmArgLine()).toContain("previousBuildId=buildm");
    expect(helmArgLine()).toContain("activeBuildId=buildm");
    // ...and the serving build's live Deployment was kept before Helm could prune it.
    const keep = events.indexOf("preserve-deployment:rel-ssr-buildm:rel");
    expect(keep).toBeGreaterThanOrEqual(0);
    expect(keep).toBeLessThan(events.indexOf("helm"));
    expect(printedWarnings()).toContain('Recovered the currently-serving build "buildm"');
  });

  it.each([
    [
      "the active Services cannot be listed",
      ["ssr"],
      { activeServicesFail: true },
      /active Services could not be listed/,
    ],
    [
      "no active Service carries a version selector",
      ["ssr"],
      { activeServices: "rel-ssr|ssr|\n" },
      /Refusing to deploy as if this were a first deploy/,
    ],
    [
      "the selected build has no Deployment (release already broken)",
      ["ssr"],
      { servingImages: "" },
      /NO Deployment carries it/,
    ],
    [
      "active Services select DIFFERENT builds (traffic already split)",
      ["ssr", "api"],
      { activeServices: "rel-ssr|ssr|buildm\nrel-api|api|buildx\n" },
      /select DIFFERENT builds/,
    ],
  ])("aborts before Helm when %s", async (_name, pools, overrides, message) => {
    vi.mocked(readState).mockRejectedValue(new ClusterStateReadError("kubectl exited 1"));
    setupFs({ metadata: { pools } });
    useCluster(overrides);

    await expect(deploy()).rejects.toThrow(message);
    expect(events).not.toContain("helm");
    expect(writeState).not.toHaveBeenCalled();
  });

  it("N21: a cluster/local state disagreement is also 'unknown', not 'first deploy'", async () => {
    vi.mocked(readState).mockRejectedValue(
      new StateDisagreementError("cluster says A, local says B"),
    );
    useCluster();

    await deploy();

    expect(helmArgLine()).toContain("previousBuildId=buildm");
  });

  it("discoverServingBuildId ignores per-build Services and the routing tier", async () => {
    useCluster({
      // A per-build Service (name != <release>-<pool>) selecting an OLD build, plus the
      // routing tier, must not be mistaken for the active Service.
      activeServices:
        "rel-ssr-buildold|ssr|buildold\nrel-routing-service|routing-service|buildn\nrel-ssr|ssr|buildm\n",
    });

    await expect(discoverServingBuildId(RELEASE)).resolves.toBe("buildm");
  });

  it("discoverServingBuildId rejects an image tag that does not match the selector", async () => {
    useCluster({
      servingImages: `rel-ssr-buildm|${REGISTRY}/nextjs-app-ssr:someotherbuild\n`,
    });

    await expect(discoverServingBuildId(RELEASE)).rejects.toThrow(
      /does not sanitize to the active/,
    );
  });
});

describe("runDeploy — N25: every post-helm abort puts the ext_proc edge back", () => {
  it("reverts the edge when Helm exits after a partial apply", async () => {
    useCluster();
    vi.mocked(execOrThrow).mockImplementation((async (cmd: string) => {
      if (cmd === "helm") {
        events.push("helm");
        throw new Error("upgrade failed: connection reset by peer");
      }
      return ok();
    }) as never);

    await expect(deploy()).rejects.toThrow(
      /Helm upgrade failed and may have partially applied.*edge and pools are consistent/s,
    );

    expect(events).toContain("revert-edge");
    expect(revertRoutingServiceToBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        targetBuildId: "buildm",
        retainCurrentManifest: false,
      }),
    );
    expect(events.some((event) => event.startsWith("patch:"))).toBe(false);
    expect(writeState).not.toHaveBeenCalled();
  });

  it("names the edge's actual state and trusted recovery requirements when the revert also fails", async () => {
    vi.mocked(revertRoutingServiceToBuild).mockRejectedValue(new Error("field manager conflict"));
    useCluster({ podsNeverReady: true });

    await deployUntilGateExpires();

    const out = printedErrors();
    expect(out).toContain("could not revert the routing edge to build buildm");
    expect(out).toContain("is running build buildn's middleware");
    expect(out).toContain("Restore a verified chart or workload revision");
    expect(out).not.toContain("set image");
    expect(out).not.toContain("reverted to build buildm, so edge and pools are consistent");
  });

  it("a failed ext_proc registration job reverts the edge", async () => {
    useCluster({}, (_cmd, args) => (args.includes("wait") ? fail("timed out") : undefined));

    await expect(deploy()).rejects.toThrow(/registration job/);
    expect(events).toContain("revert-edge");
  });

  it("does NOT touch the edge when there is no previous build (genuine first deploy)", async () => {
    vi.mocked(readState).mockResolvedValue(null);
    useCluster({ podsNeverReady: true });

    await deployUntilGateExpires();

    expect(revertRoutingServiceToBuild).not.toHaveBeenCalled();
  });
});

describe("runDeploy — N28/N31: retained-manifest classification without free-text errors", () => {
  it('aborts on a kubectl failure whose stderr merely CONTAINS "404" (never scales a serving build to 2)', async () => {
    // isAlreadyGoneError matches a bare "404" anywhere in stderr, so a proxy/auth error
    // took the "nothing is serving" branch and the retained manifest scaled a build
    // serving N≫2 down to 2 mid-deploy.
    useCluster({}, (_cmd, args) =>
      args[0] === "get" &&
      args[1] === "deployment" &&
      args.includes("--ignore-not-found") &&
      args[args.indexOf("-o") + 1] === "json"
        ? fail('Error from server: error dialing backend: 404 page not found ("no such host")')
        : undefined,
    );

    await expect(deploy()).rejects.toThrow(/Could not read the currently-serving deployment/);
    expect(events).not.toContain("helm");
    // Nothing was rendered at the dangerous default.
    expect(vi.mocked(writeFileSync).mock.calls.some(([p]) => String(p).includes("-prev-"))).toBe(
      false,
    );
  });

  it("renders NO retained resources for a pool that is new in this build", async () => {
    // The previous build had only "ssr". Rendering a retained Deployment for "api" used
    // imageTag: previousBuildId — a tag never built → ImagePullBackOff for the whole
    // deploy, and it turned the next rollback's clean abort into a 120 s timeout.
    setupFs({ metadata: { pools: ["ssr", "api"] } });
    // ssr ran 3 replicas in the previous build; the gate (N64) therefore needs 3 ready ssr
    // pods, and "api" contributes no expectation at all because it did not exist.
    useCluster(
      {
        prevLive: { replicas: 3 },
        readyPerPool: { ssr: 3, api: 1 },
      },
      (_cmd, args) => {
        // The complete Deployment read for the pool that is ABSENT in the previous build:
        // exit 0 + empty stdout, the --ignore-not-found absence signal.
        if (
          args[0] === "get" &&
          args[1] === "deployment" &&
          args.includes("--ignore-not-found") &&
          args[args.indexOf("-o") + 1] === "json"
        ) {
          const name = args[args.indexOf("deployment") + 1];
          if (name !== "rel-ssr-buildm") return ok();
        }
        if (args.includes("service") && args.includes("--ignore-not-found")) {
          const name = args[args.indexOf("service") + 1];
          return name === "rel-api"
            ? ok() // no active Service ⇒ brand-new pool
            : ok(`service/${name}\n`);
        }
        return undefined;
      },
    );

    await deploy();

    const retainedFiles = vi
      .mocked(writeFileSync)
      .mock.calls.map(([p]) => String(p))
      .filter((p) => p.includes("-prev-"));
    expect(retainedFiles.some((p) => p.endsWith("ssr-prev-deployment.yaml"))).toBe(false);
    expect(retainedFiles.some((p) => p.endsWith("ssr-prev-service.yaml"))).toBe(true);
    expect(retainedFiles.some((p) => p.includes("api-prev-"))).toBe(false);
    expect(events).toContain("preserve-deployment:rel-ssr-buildm:rel");
  });
});

describe("runDeploy — N29: an unpinnable kubectl context is confirmed, not silently used", () => {
  const NO_CONTEXT_INFRA: InfraFixture = { containerRegistry: REGISTRY };

  beforeEach(() => {
    setupFs({ infra: NO_CONTEXT_INFRA });
  });

  it("refuses to deploy non-interactively and mutates nothing", async () => {
    useCluster();
    const stdin = process.stdin as unknown as { isTTY?: boolean };
    const previous = stdin.isTTY;
    stdin.isTTY = false;
    try {
      await expect(deploy()).rejects.toThrow(
        /Refusing to deploy against an unpinned kubectl context/,
      );
    } finally {
      stdin.isTTY = previous;
    }
    expect(events).not.toContain("helm");
    expect(events).not.toContain("get-credentials");
    expect(writeState).not.toHaveBeenCalled();
  });

  it("--yes proceeds but prints the context the deploy will mutate", async () => {
    vi.mocked(execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (args.join(" ") === "config current-context") {
        return ok("gke_other-project_us-west1_prod-cluster\n");
      }
      return happyCluster()(cmd, args);
    }) as never);

    // S29: this scenario has no projectId/region, so neither the pod CIDR nor the node range can
    // be discovered and the chart would render NO NetworkPolicies. That now requires the
    // explicit opt-out — `--yes` confirms WHICH CLUSTER to mutate, which is a different
    // question from whether to ship an unisolated dataplane.
    await deploy({ yes: true, allowNoNetworkPolicy: true });

    expect(printedWarnings()).toContain("gke_other-project_us-west1_prod-cluster");
    expect(printedWarnings()).toContain("could NOT be pinned");
    expect(events).toContain("helm");
  });

  it("S29: --yes alone does NOT authorize deploying without NetworkPolicies", async () => {
    // Previously this combination silently shipped an unisolated dataplane: CIDR discovery was
    // skipped, buildHelmUpgradeArgs set strict=false, and with no podCidrs the chart's guard
    // rendered nothing — leaving the routing tier's ext_proc port reachable, which is what makes
    // the internal dispatch secret obtainable. Two separate risks need two separate consents.
    vi.mocked(execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (args.join(" ") === "config current-context") {
        return ok("gke_other-project_us-west1_prod-cluster\n");
      }
      return happyCluster()(cmd, args);
    }) as never);

    await expect(deploy({ yes: true })).rejects.toThrow(/--allow-no-network-policy/);
    expect(events).not.toContain("helm");
  });

  it("dry-run just says what a real deploy would target", async () => {
    useCluster();
    await deploy({ dryRun: true });
    expect(printedLogs()).toContain("kubectl context pinning is impossible");
    expect(execCapture).not.toHaveBeenCalled();
  });
});

describe("runDeploy — N30: routing-manifest retention failure is fatal by default", () => {
  beforeEach(() => {
    useCluster();
  });

  it("aborts BEFORE helm upgrade (the manifest is still recoverable at that point)", async () => {
    vi.mocked(retainLiveRoutingManifest).mockResolvedValue({
      status: "failed",
      reason: "ConfigMap rel-routing-manifest unreadable",
    } as never);

    await expect(deploy()).rejects.toThrow(/--allow-unretained-manifest/);
    expect(events).not.toContain("helm");
    expect(writeState).not.toHaveBeenCalled();
  });

  it("--allow-unretained-manifest proceeds and RECORDS the degradation in state", async () => {
    vi.mocked(retainLiveRoutingManifest).mockResolvedValue({
      status: "failed",
      reason: "ConfigMap rel-routing-manifest unreadable",
    } as never);

    await deploy({ allowUnretainedManifest: true });

    expect(events).toContain("helm");
    expectCommitted(expect.objectContaining({ unretainedManifestBuilds: ["buildm"] }));
    expect(printedWarnings()).toContain("revert the routing IMAGE only");
  });

  it("a release with no routing tier is not a retention failure", async () => {
    vi.mocked(retainLiveRoutingManifest).mockResolvedValue({
      status: "no-routing-tier",
    } as never);

    await deploy();

    expect(events).toContain("helm");
    expectCommitted(COMMITTED_STATE);
  });
});

describe("runDeploy — N32: stale *-prev-*.yaml never survives into another deploy", () => {
  const chartTemplatesDir = path.join(PROJECT, ".k8s-adapter", "output", "chart", "templates");

  beforeEach(() => {
    vi.mocked(existsSync).mockImplementation(
      (p) =>
        p === infraPath ||
        p === metaPath ||
        p === cdnFilter ||
        p === routeExtJobYaml ||
        p === chartTemplatesDir,
    );
    vi.mocked(readdirSync).mockReturnValue([
      "deployment.yaml",
      "ssr-prev-deployment.yaml",
      "reaped-prev-service.yaml",
    ] as never);
    useCluster();
  });

  it("deletes every retained file from an earlier deploy before writing this deploy's", async () => {
    // The chart dir is only wiped by a build, and these files are written after it — so a
    // --skip-build deploy inherited them and helm re-applied a reaped build's Deployment.
    await deploy();

    const unlinked = vi.mocked(unlinkSync).mock.calls.map(([p]) => String(p));
    expect(unlinked).toContain(path.join(chartTemplatesDir, "ssr-prev-deployment.yaml"));
    expect(unlinked).toContain(path.join(chartTemplatesDir, "reaped-prev-service.yaml"));
    expect(unlinked).not.toContain(path.join(chartTemplatesDir, "deployment.yaml"));
    // A live Deployment is retained by annotation, never re-created from this stale file.
    expect(
      vi
        .mocked(writeFileSync)
        .mock.calls.some(([p]) => String(p).endsWith("ssr-prev-deployment.yaml")),
    ).toBe(false);
  });

  it("runs unconditionally, even on a first deploy with no previous build", async () => {
    vi.mocked(readState).mockResolvedValue(null);

    await deploy();

    expect(vi.mocked(unlinkSync).mock.calls.map(([p]) => String(p))).toContain(
      path.join(chartTemplatesDir, "reaped-prev-service.yaml"),
    );
  });
});

// N87 (SECURITY). Internal dispatch Secrets are per BUILD and annotated
// `helm.sh/resource-policy: keep`, so deploy owns both ends of their lifecycle: the legacy
// stable-named Secret must survive the first upgrade under the new scheme (the outgoing build's
// pods reference it BY NAME and cannot start without it — that is the rollback target), and the
// kept Secrets must be pruned once nothing references them.
describe("runDeploy — N87: per-build internal dispatch Secret lifecycle", () => {
  const LEGACY = legacyInternalSecretName(RELEASE);
  const CURRENT_SECRET = internalSecretName(RELEASE, "buildn");
  const PREVIOUS_SECRET = internalSecretName(RELEASE, "buildm");
  const STALE_SECRET = internalSecretName(RELEASE, "oldx");
  /** Delete events for INTERNAL secrets only — the cache Secret cleanup shares the shape. */
  const internalDeletes = new Set(
    [LEGACY, CURRENT_SECRET, PREVIOUS_SECRET, STALE_SECRET].map((n) => `delete-secret:${n}`),
  );

  it("annotates the legacy Secret keep BEFORE helm upgrade, so helm cannot prune it", async () => {
    useCluster({ legacySecretPresent: true });

    await deploy();

    const annotate = events.findIndex((e) => e.startsWith(`annotate:${LEGACY}:`));
    expect(annotate).toBeGreaterThanOrEqual(0);
    expect(events[annotate]).toContain("helm.sh/resource-policy=keep");
    // Order is the whole point: helm prunes what the chart no longer renders, and the
    // annotation is only honored if it is on the LIVE object first.
    expect(annotate).toBeLessThan(events.indexOf("helm"));
  });

  it.each([
    // The N68 lesson: a read failure is not "absent". Upgrading here could prune a Secret the
    // outgoing build needs, and nothing has been changed yet — so abort cleanly.
    [
      "READ",
      { legacySecretProbeFails: true },
      /legacy internal dispatch Secret .* could not|Could not determine whether/,
    ],
    [
      "ANNOTATED",
      { legacySecretPresent: true, legacyAnnotateFails: true },
      /helm\.sh\/resource-policy=keep/,
    ],
  ])(
    "aborts BEFORE helm upgrade when the legacy Secret cannot be %s",
    async (_verb, overrides, message) => {
      useCluster(overrides);

      await expect(deploy()).rejects.toThrow(message);
      expect(events).not.toContain("helm");
    },
  );

  it("prunes only the internal Secrets no Deployment references any more", async () => {
    useCluster({
      internalSecretsInCluster: [CURRENT_SECRET, PREVIOUS_SECRET, STALE_SECRET, LEGACY],
      // The legacy one is still referenced here — a pre-N87 rollback target's pods resolve
      // it, so it must survive exactly as long as they do.
      referencedSecrets: [CURRENT_SECRET, PREVIOUS_SECRET, LEGACY],
    });

    await deploy();

    expect(events).toContain(`delete-secret:${STALE_SECRET}`);
    expect(events).not.toContain(`delete-secret:${CURRENT_SECRET}`);
    expect(events).not.toContain(`delete-secret:${PREVIOUS_SECRET}`);
    expect(events).not.toContain(`delete-secret:${LEGACY}`);
  });

  it("prunes the legacy Secret once nothing references it", async () => {
    useCluster({
      internalSecretsInCluster: [CURRENT_SECRET, PREVIOUS_SECRET, LEGACY],
      referencedSecrets: [],
    });

    await deploy();

    expect(events).toContain(`delete-secret:${LEGACY}`);
    // Belt and braces: this deploy's own Secret and the retained rollback target's are
    // referenced by definition, whatever the cluster listing says.
    expect(events).not.toContain(`delete-secret:${CURRENT_SECRET}`);
    expect(events).not.toContain(`delete-secret:${PREVIOUS_SECRET}`);
  });

  for (const referencedSecrets of ["invalid", "unreadable"] as const) {
    it(`deletes nothing when the reference set is ${referencedSecrets}`, async () => {
      // Deleting a Secret a live pod template needs would brick that build's restarts, so an
      // unusable reference set skips the sweep entirely (it only leaks 64-byte Secrets).
      useCluster({
        internalSecretsInCluster: [CURRENT_SECRET, PREVIOUS_SECRET, STALE_SECRET, LEGACY],
        referencedSecrets,
      });

      await deploy();

      // (the unrelated `delete-secret:rel-valkey` is the cache-disabled Secret cleanup)
      expect(events.filter((e) => internalDeletes.has(e))).toEqual([]);
    });
  }
});

describe("runDeploy — N33: domain checks run before the completion banner", () => {
  beforeEach(() => {
    useCluster();
  });

  it("the banner is never printed before the checks run", async () => {
    let bannerBeforeChecks = false;
    vi.mocked(runDomainChecks).mockImplementation((async () => {
      bannerBeforeChecks = printedLogs().includes("Deploy complete");
      return undefined;
    }) as never);

    await deploy();

    expect(bannerBeforeChecks).toBe(false);
    expect(printedLogs()).toContain("✓ Deploy complete (build: buildn)");
  });

  it("failing domain checks downgrade the banner and exit non-zero", async () => {
    vi.mocked(runDomainChecks).mockResolvedValue({ failures: 2 } as never);

    await expect(deploy()).rejects.toThrow(/process\.exit:1/);

    expect(printedLogs()).not.toContain("✓ Deploy complete");
    expect(printedErrors()).toContain("2 domain check(s) FAILED");
    // The deploy itself still completed: state was committed before the checks.
    expect(events).toContain("writeState");
  });
});

describe("runDeploy — N66: the outgoing Deployment pod template is never re-rendered", () => {
  it("retains it with one top-level metadata patch before Helm and never serializes its pod template", async () => {
    const before = structuredClone(DEFAULT_PREV_POD_TEMPLATE);
    useCluster();

    await deploy();

    // Every env/valueFrom and pod-spec field survives because the Deployment is simply omitted
    // from the chart: nothing mutated the live template, wrote it out, or requested a rollout.
    expect(DEFAULT_PREV_POD_TEMPLATE).toEqual(before);
    expect(retainedChartFiles()).not.toContain("ssr-prev-deployment.yaml");
    expect(events).not.toContain("rollout:deployment/rel-ssr-buildm");
    const keep = events.indexOf("preserve-deployment:rel-ssr-buildm:rel");
    expect(keep).toBeGreaterThanOrEqual(0);
    expect(keep).toBeLessThan(events.indexOf("helm"));

    const mutations = vi
      .mocked(execCapture)
      .mock.calls.filter(
        ([, args]) =>
          args.includes("deployment") &&
          args.includes("rel-ssr-buildm") &&
          ["apply", "patch", "replace", "set"].includes(args[0] ?? ""),
      );
    expect(mutations).toHaveLength(1);
    // Exactly the keep annotation and the release label: no `spec`, no managed-by takeover.
    expect(JSON.parse(mutations[0]![1].at(-1)!)).toEqual({
      metadata: {
        annotations: { "helm.sh/resource-policy": "keep" },
        labels: { "adapter-k8s.dev/release": "rel" },
      },
    });
  });

  it("rejects malformed live JSON rather than falling back to a generated Deployment", async () => {
    useCluster({}, (_cmd, args) =>
      args[0] === "get" && args[1] === "deployment" && args[args.indexOf("-o") + 1] === "json"
        ? ok("{not-json")
        : undefined,
    );

    await expect(deploy()).rejects.toThrow(/Could not parse the live deployment/);
    expect(events).not.toContain("helm");
  });
});

describe("runDeploy — N70: build-scoped pool topology", () => {
  it("preserves a removed pool and records a newly-added replacement without fabricating images", async () => {
    setupFs({ metadata: { pools: ["api"] } });
    servingState(["legacy"]);
    useCluster({ readyPerPool: { api: 1 } });

    await deploy();

    expect(events).toContain("preserve-deployment:rel-legacy-buildm:rel");
    expect(events).toContain("preserve-hpa:rel-legacy-buildm-hpa:rel");
    expect(events).toContain("retain-stable:service:rel-legacy");
    expect(events).toContain("scale:deployment/rel-legacy-buildm");
    expect(events).toContain("patch:rel-api");
    // Council B1: during a disjoint pool replacement (`legacy` -> `api`), the pre-cutover
    // HTTPRoute catch-all falls back to `rel-legacy`. E1 redirects `rel-legacy` to `api/buildn`
    // alongside `rel-api` so E5 scaling `rel-legacy-buildm` to 0 never drains it to zero pods.
    expect(events).toContain("patch:rel-legacy");
    const helmUpgradeCall = vi
      .mocked(execOrThrow)
      .mock.calls.find(([cmd, args]) => cmd === "helm" && args[0] === "upgrade");
    expect(helmUpgradeCall![1]).toContain("retainedFallbackPool=legacy");

    const retainedPaths = vi
      .mocked(writeFileSync)
      .mock.calls.map(([p]) => String(p))
      .filter((p) => p.includes("-prev-"));
    expect(retainedPaths.some((p) => p.endsWith("legacy-prev-service.yaml"))).toBe(true);
    expect(retainedPaths.some((p) => p.includes("api-prev-"))).toBe(false);
    expect(retainedPaths.some((p) => p.endsWith("-deployment.yaml"))).toBe(false);

    expectCommitted(
      expect.objectContaining({
        buildId: "buildn",
        previousBuildId: "buildm",
        poolTopologies: { buildm: ["legacy"], buildn: ["api"] },
      }),
    );
  });

  it("fails before Helm when a removed pool's stable rollback Service cannot be proven", async () => {
    setupFs({ metadata: { pools: ["api"] } });
    servingState(["legacy"], null);
    useCluster({}, (_cmd, args) =>
      args[0] === "get" && args[1] === "service" && args[2] === "rel-legacy" ? ok() : undefined,
    );

    await expect(deploy()).rejects.toThrow(/Required stable Service rel-legacy.*missing/s);
    expect(events).not.toContain("helm");
    expect(writeState).not.toHaveBeenCalled();
  });

  it("retains the removed pool's stable PDB and GKE HealthCheckPolicy before Helm", async () => {
    setupFs({ metadata: { pools: ["api"] } });
    servingState(["legacy"], null);
    useCluster({ readyPerPool: { api: 1 } }, (_cmd, args) => {
      if (args[0] === "get" && args[1] === "poddisruptionbudget" && args[2] === "rel-legacy-pdb") {
        return {
          exitCode: 0,
          stdout: JSON.stringify(stablePoolObject("poddisruptionbudget", "legacy")),
          stderr: "",
        };
      }
      if (args[0] === "get" && args[1] === "healthcheckpolicy" && args[2] === "rel-legacy-hcp") {
        return {
          exitCode: 0,
          stdout: JSON.stringify(stablePoolObject("healthcheckpolicy", "legacy", false, true)),
          stderr: "",
        };
      }
      // Post-commit retained-resource lists are empty in this fixture.
      if (
        args[0] === "get" &&
        args.includes("-l") &&
        args.join(" ").includes("adapter-k8s.dev/release=")
      ) {
        return ok('{"items":[]}');
      }
      return undefined;
    });

    await deploy();

    for (const event of [
      "retain-stable:service:rel-legacy",
      "retain-stable:poddisruptionbudget:rel-legacy-pdb",
      "retain-stable:healthcheckpolicy:rel-legacy-hcp",
    ]) {
      expect(events).toContain(event);
      expect(events.indexOf(event)).toBeLessThan(events.indexOf("helm"));
    }
  });

  it("deletes obsolete retained stable groups only after the new state is committed", async () => {
    setupFs({ metadata: { pools: ["api"] } });
    servingState(["legacy"], null);
    useCluster({ readyPerPool: { api: 1 } }, (_cmd, args) => {
      if (
        args[0] === "get" &&
        args.includes("-l") &&
        args.join(" ").includes("adapter-k8s.dev/release=")
      ) {
        if (args[1] === "networkpolicy") return ok('{"items":[]}');
        const kind = args[1] as
          | "service"
          | "poddisruptionbudget"
          | "healthcheckpolicy"
          | "gcpbackendpolicy";
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            items: [stablePoolObject(kind, "obsolete", true)],
          }),
          stderr: "",
        };
      }
      if (
        args[0] === "delete" &&
        ["service", "poddisruptionbudget", "healthcheckpolicy", "gcpbackendpolicy"].includes(
          args[1]!,
        )
      ) {
        events.push(`delete-stable:${args[1]}:${args[2]}`);
        return ok();
      }
      return undefined;
    });

    await deploy();

    const deletions = [
      "delete-stable:healthcheckpolicy:rel-obsolete-hcp",
      "delete-stable:gcpbackendpolicy:rel-obsolete-bcp",
      "delete-stable:poddisruptionbudget:rel-obsolete-pdb",
      "delete-stable:service:rel-obsolete",
    ];
    for (const deletion of deletions) {
      expect(events).toContain(deletion);
      expect(events.indexOf(deletion)).toBeGreaterThan(events.indexOf("writeState"));
    }
  });
});

describe("runDeploy — N64: the cutover gate requires the outgoing build's capacity", () => {
  it("N32: the failure diagnostic probes /readyz and prints its reason, not /healthz", async () => {
    // /healthz returns a hardcoded 200 before any routing or handler load — asking it here
    // told the operator nothing. /readyz carries the reason the pod is not serving.
    useCluster({ podsNeverReady: true }, (_cmd, args) =>
      args.includes("exec")
        ? {
            exitCode: 0,
            stdout:
              '503 {"status":"unavailable","reason":"instrumentation register() failed: boom[31m"}',
            stderr: "",
          }
        : undefined,
    );

    await deployUntilGateExpires();

    const probe = vi.mocked(execCapture).mock.calls.find(([, a]) => a.includes("exec"))!;
    expect(probe[1].join(" ")).toContain("/readyz");
    expect(probe[1].join(" ")).not.toContain("/healthz");
    const out = printedErrors();
    expect(out).toContain("Readiness (/readyz)");
    expect(out).toContain("instrumentation register() failed");
    // L14: pod-sourced text is stripped of terminal control characters.
    expect(out).not.toContain("[31m");
  });

  it("a pool with no live predecessor imposes no capacity expectation", async () => {
    // First deploy: nothing to MATCH, so the gate asks only for the S18 floor of one ready
    // pod per configured pool rather than a predecessor's count.
    vi.mocked(readState).mockResolvedValue(null);
    useCluster({ readyPerPool: { ssr: 1 } });

    await deploy();

    expect(events).toContain("patch:rel-ssr");
    expect(events.some((e) => e.startsWith("scaleup:"))).toBe(false);
  });
});

describe("runDeploy — N67: the new build's HPA must not undo the pre-cutover warm-up", () => {
  it("raises the HPA floor before warm-up even when its ceiling already covers capacity", async () => {
    // This is the live failure shape: maxReplicas allowed the outgoing count, but the idle
    // new pool's desired count was still minReplicas. The autoscaler undid kubectl scale
    // before the capacity gate could pass.
    useCluster({
      prevLive: { replicas: 6 },
      newBuildReplicas: 1,
      newBuildHpa: { min: 1, max: 10 },
      readyPerPool: { ssr: 6 },
    });

    await deploy();

    // The floor was raised while the already-sufficient ceiling stayed exact, BEFORE scale.
    const warmBounds = `hpa-bounds:${NEW_HPA}:6:10`;
    const chartBounds = `hpa-bounds:${NEW_HPA}:1:10`;
    expect(events).toContain(warmBounds);
    expect(events.indexOf(warmBounds)).toBeLessThan(
      events.indexOf("scaleup:deployment/rel-ssr-buildn"),
    );
    const scaleUp = vi
      .mocked(execCapture)
      .mock.calls.find(([, a]) => a.includes("scale") && a.includes("deployment/rel-ssr-buildn"))!;
    expect(scaleUp[1]).toContain("--replicas=6");
    // N64: the chart renders a new build at its HPA floor and, with no traffic yet, nothing would
    // ever scale it up — so capacity is requested explicitly, BEFORE the selector flip.
    expect(events.indexOf("scaleup:deployment/rel-ssr-buildn")).toBeLessThan(
      events.indexOf("patch:rel-ssr"),
    );
    expect(events).toContain("writeState");
    // ...and BOTH exact chart bounds are back after the cutover was committed.
    expect(events).toContain(chartBounds);
    expect(events.indexOf("writeState")).toBeLessThan(events.indexOf(chartBounds));
    const hpaEvents = events.filter((e) => e.startsWith("hpa-bounds:"));
    expect(hpaEvents).toEqual([warmBounds, chartBounds]);
    // The restore patch impersonates helm, which owns the chart-rendered HPA.
    const restore = vi
      .mocked(execCapture)
      .mock.calls.filter(([, a]) => a.includes("patch") && a.includes("hpa"))
      .at(-1)!;
    expect(restore[1]).toContain("--field-manager=helm");
    expect(JSON.parse(restore[1].at(-1)!)).toEqual({
      spec: { minReplicas: 1, maxReplicas: 10 },
    });
  });

  it("does NOT cut over below the outgoing capacity, and restores the exact chart bounds on that abort", async () => {
    // N64: the old gate passed on `checkedCount > 0` — ONE ready pod — so a previous build
    // serving 6 cut over to a single pod with the HPA climbing from behind.
    // N67: a deploy that aborts before cutover must not leave a raised floor on its abandoned
    // build. Non-default original bounds prove the restore does not guess chart defaults.
    useCluster({
      prevLive: { replicas: 6 },
      newBuildReplicas: 1,
      newBuildHpa: { min: 2, max: 9 },
      readyPerPool: { ssr: 3 }, // never reaches 6 → the gate expires
    });

    await deployUntilGateExpires();

    expect(events.some((e) => e.startsWith("patch:"))).toBe(false);
    expect(writeState).not.toHaveBeenCalled();
    expect(events.filter((e) => e.startsWith("hpa-bounds:"))).toEqual([
      `hpa-bounds:${NEW_HPA}:6:9`,
      `hpa-bounds:${NEW_HPA}:2:9`,
    ]);
    // The message says which pool fell short, and by how much.
    expect(printedErrors()).toContain("Capacity gate");
    expect(printedErrors()).toContain("ssr: 3/6 ready");
  });

  it("restores both chart bounds when the selector cutover fails", async () => {
    useCluster({
      prevLive: { replicas: 6 },
      newBuildReplicas: 1,
      newBuildHpa: { min: 1, max: 3 },
      readyPerPool: { ssr: 6 },
      patchFailsFor: "rel-ssr",
    });

    await expect(deploy()).rejects.toThrow(/process\.exit:1/);

    expect(writeState).not.toHaveBeenCalled();
    expect(events.filter((e) => e.startsWith("hpa-bounds:"))).toEqual([
      `hpa-bounds:${NEW_HPA}:6:6`,
      `hpa-bounds:${NEW_HPA}:1:3`,
    ]);
  });

  it("restores both chart bounds when the post-cutover state commit fails", async () => {
    // The third exit path: traffic HAS switched but state could not be persisted. The
    // process still leaves here, so the HPA must be chart-intended before it does.
    useCluster({
      prevLive: { replicas: 6 },
      newBuildReplicas: 1,
      newBuildHpa: { min: 1, max: 3 },
      readyPerPool: { ssr: 6 },
    });
    vi.mocked(writeState).mockRejectedValue(new Error("Unable to connect to the server"));

    await expect(deploy()).rejects.toThrow(/process\.exit:1/);

    expect(events.filter((e) => e.startsWith("hpa-bounds:"))).toEqual([
      `hpa-bounds:${NEW_HPA}:6:6`,
      `hpa-bounds:${NEW_HPA}:1:3`,
    ]);
    expect(printedErrors()).toContain("persisting deploy state failed");
  });

  it("warns with an exact repair command when the chart bounds cannot be restored", async () => {
    // Never silent: a raised HPA floor outlives the deploy, so name it and both exact bounds.
    let warmSeen = false;
    useCluster(
      {
        prevLive: { replicas: 6 },
        newBuildReplicas: 1,
        newBuildHpa: { min: 1, max: 3 },
        readyPerPool: { ssr: 6 },
      },
      (_cmd, args) => {
        if (args[0] === "patch" && args[1] === "hpa" && (args.at(-1) ?? "").includes('"spec"')) {
          if (warmSeen) return fail("etcdserver: leader changed");
          warmSeen = true;
        }
        return undefined;
      },
    );

    await deploy();

    const warned = printedWarnings();
    expect(warned).toContain(
      `Could not restore ${NEW_HPA} to the chart's minReplicas=1, maxReplicas=3`,
    );
    expect(warned).toContain(`patch hpa ${NEW_HPA}`);
    expect(warned).toContain('"minReplicas":1,"maxReplicas":3');
    const hpaPatches = vi
      .mocked(execCapture)
      .mock.calls.filter(
        ([, args]) =>
          args[0] === "patch" && args[1] === "hpa" && (args.at(-1) ?? "").includes('"spec"'),
      );
    expect(hpaPatches).toHaveLength(4); // temporary bounds + three restore attempts
  });

  it("retries a transient chart-bounds restore failure", async () => {
    let hpaPatches = 0;
    useCluster(
      {
        prevLive: { replicas: 6 },
        newBuildReplicas: 1,
        newBuildHpa: { min: 1, max: 3 },
        readyPerPool: { ssr: 6 },
      },
      (_cmd, args) => {
        if (args[0] === "patch" && args[1] === "hpa" && (args.at(-1) ?? "").includes('"spec"')) {
          hpaPatches++;
          if (hpaPatches === 2) {
            return fail("etcdserver: leader changed");
          }
        }
        return undefined;
      },
    );

    await deploy();

    expect(hpaPatches).toBe(3); // temporary bounds + failed restore + successful retry
    expect(events.filter((event) => event.startsWith("hpa-bounds:"))).toEqual([
      `hpa-bounds:${NEW_HPA}:6:6`,
      `hpa-bounds:${NEW_HPA}:1:3`,
    ]);
    expect(printedWarnings()).not.toContain(`Could not restore ${NEW_HPA}`);
  });

  it("leaves the HPA alone when its floor already covers the outgoing capacity", async () => {
    useCluster({
      prevLive: { replicas: 3 },
      newBuildReplicas: 1,
      newBuildHpa: { min: 3, max: 10 },
      readyPerPool: { ssr: 3 },
    });

    await deploy();

    expect(events).toContain("scaleup:deployment/rel-ssr-buildn");
    expect(events.some((e) => e.startsWith("hpa-bounds:"))).toBe(false);
  });

  it.each([
    [
      "the temporary bounds are rejected",
      { newBuildHpa: { min: 1, max: 3 }, newBuildHpaPatchFails: true },
      /Could not set temporary warm-up bounds.*Nothing was cut over/s,
      [`hpa-bounds:${NEW_HPA}:6:6`], // attempted, denied
    ],
    [
      "the HPA cannot be read",
      { newBuildHpaReadFails: true },
      /Could not read the new build's HPA.*Nothing was cut over/s,
      [],
    ],
    [
      "the HPA reports malformed bounds",
      { newBuildHpa: { min: "unknown", max: 3 } },
      /Could not parse.*minReplicas="unknown".*Nothing was cut over/s,
      [],
    ],
    // A partial Helm apply: the object the warm-up depends on is simply absent.
    [
      "Helm did not create the expected HPA",
      { newBuildHpa: null },
      /expected HPA.*was not found.*partially applied build/s,
      [],
    ],
  ] as const)(
    "aborts before scale or cutover when %s",
    async (_name, overrides, message, boundsPatches) => {
      useCluster({
        prevLive: { replicas: 6 },
        newBuildReplicas: 1,
        readyPerPool: { ssr: 6 },
        ...overrides,
      });

      await expect(deploy()).rejects.toThrow(message);

      expect(events.filter((e) => e.startsWith("hpa-bounds:"))).toEqual(boundsPatches);
      expect(events).toContain("revert-edge");
      expect(events.some((e) => e.startsWith("scaleup:") || e.startsWith("patch:rel-ssr"))).toBe(
        false,
      );
      expect(writeState).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["read", "get", "horizontalpodautoscalers is forbidden", "Could not read the new build's HPA "],
    ["patch", "patch", "hpa patch denied by webhook", "Could not set temporary warm-up bounds on "],
  ])(
    "restores earlier pools and scales none when a later pool's HPA %s fails",
    async (_name, verb, stderr, message) => {
      setupFs({ metadata: { pools: ["ssr", "heavy"] } });
      servingState(["ssr", "heavy"]);
      const heavyHpa = poolResourceNames(RELEASE, "heavy", "buildn").hpa;
      useCluster(
        { prevLive: { replicas: 6 }, newBuildReplicas: 1, newBuildHpa: { min: 1, max: 3 } },
        (_cmd, args) =>
          args[0] === verb && args[1] === "hpa" && args[2] === heavyHpa ? fail(stderr) : undefined,
      );

      await expect(deploy()).rejects.toThrow(`${message}${heavyHpa}`);

      expect(events.filter((e) => e.startsWith("hpa-bounds:"))).toEqual([
        `hpa-bounds:${NEW_HPA}:6:6`,
        `hpa-bounds:${NEW_HPA}:1:3`,
      ]);
      expect(events.some((e) => e.startsWith("scaleup:"))).toBe(false);
      expect(events).toContain("revert-edge");
      expect(writeState).not.toHaveBeenCalled();
    },
  );

  it("requires the expected HPA for a newly added pool too", async () => {
    setupFs({
      metadata: { pools: ["ssr", "api"] },
    });
    const apiHpa = poolResourceNames(RELEASE, "api", "buildn").hpa;
    useCluster({}, (_cmd, args) => {
      if (
        args[0] === "get" &&
        args[1] === "deployment" &&
        args[2] === "rel-api-buildm" &&
        args.includes("--ignore-not-found") &&
        args.includes("json")
      ) {
        return ok();
      }
      if (args[0] === "get" && args[1] === "service" && args[2] === "rel-api") {
        return ok();
      }
      if (args[0] === "get" && args[1] === "hpa" && args[2] === apiHpa) {
        return ok();
      }
      return undefined;
    });

    await expect(deploy()).rejects.toThrow(new RegExp(`expected HPA ${apiHpa} was not found`));

    expect(events.some((event) => event.startsWith("scaleup:"))).toBe(false);
    expect(events.some((event) => event.startsWith("patch:"))).toBe(false);
    expect(writeState).not.toHaveBeenCalled();
  });
});

describe("runDeploy — N61/N62: pool-name and emitted-name guards", () => {
  beforeEach(() => {
    useCluster();
  });

  it("catches a CROSS-POOL emitted-name collision on a FIRST deploy", async () => {
    // pools `api` + `api-v2` with buildId `v2`: the versioned name of `api` equals the
    // stable name of `api-v2`. helm applies both, last-writer-wins.
    vi.mocked(readState).mockResolvedValue(null);
    setupFs({ metadata: { buildId: "v2", pools: ["api", "api-v2"], cacheEnabled: false } });

    await expect(deploy()).rejects.toThrow(/would be applied TWICE/);
    expect(events).not.toContain("helm");
    expect(writeState).not.toHaveBeenCalled();
  });
});

describe("runDeploy — establishedPools and post-cutover HTTPRoute refresh", () => {
  it("withholds a newly added pool during helm upgrade and refreshes HTTPRoute after cutover", async () => {
    setupFs({
      metadata: { pools: ["web", "api"] },
      httpRoute: true,
    });
    servingState(["web"], null);
    useCluster({ readyPerPool: { web: 3, api: 1 } }, (cmd, args) =>
      cmd === "helm" && args[0] === "template"
        ? {
            exitCode: 0,
            stdout:
              "apiVersion: gateway.networking.k8s.io/v1\nkind: HTTPRoute\nmetadata:\n  name: rel-routes\n",
            stderr: "",
          }
        : undefined,
    );
    vi.mocked(execCaptureStdin).mockResolvedValue(ok() as never);

    await deploy();

    // Pre-cutover helm upgrade passes only the outgoing build's pools as established, and keeps
    // retainedFallbackPool empty because "web" overlaps both builds.
    const helmUpgradeCall = vi
      .mocked(execOrThrow)
      .mock.calls.find(([cmd, args]) => cmd === "helm" && args[0] === "upgrade");
    expect(helmUpgradeCall).toBeDefined();
    expect(helmUpgradeCall![1]).toContain('establishedPools=["web"]');
    expect(helmUpgradeCall![1]).toContain("retainedFallbackPool=");

    // Post-cutover helm template renders templates/http-route.yaml with all incoming pools established.
    const helmTemplateCall = vi
      .mocked(execCapture)
      .mock.calls.find(([cmd, args]) => cmd === "helm" && args[0] === "template");
    expect(helmTemplateCall).toBeDefined();
    expect(helmTemplateCall![1]).toContain("templates/http-route.yaml");
    expect(helmTemplateCall![1]).toContain('establishedPools=["web","api"]');

    // Rendered HTTPRoute is applied via kubectl apply after cutover + state commit.
    expect(execCaptureStdin).toHaveBeenCalledWith(
      "kubectl",
      expect.arrayContaining(["apply", "-n", "default", "-f", "-"]),
      expect.stringContaining("kind: HTTPRoute"),
      expect.any(Object),
    );
  });

  it("treats a post-cutover HTTPRoute refresh failure as non-fatal because traffic is already serving", async () => {
    setupFs({
      metadata: { pools: ["web", "api"] },
      httpRoute: true,
    });
    servingState(["web"], null);
    useCluster({ readyPerPool: { web: 3, api: 1 } }, (cmd, args) =>
      cmd === "helm" && args[0] === "template" ? fail("transient helm error") : undefined,
    );

    await expect(deploy()).resolves.toBeUndefined();
    expect(writeState).toHaveBeenCalledOnce();
  });
});
