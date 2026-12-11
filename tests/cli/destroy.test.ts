// tests/cli/destroy.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  buildExternalCleanupCommand,
  buildReleaseScopedGcpResources,
  isAlreadyGoneError,
  removePlannedKubernetesObject,
  runDestroy,
} from "../../src/cli/destroy.js";
import { deployExtRoleId } from "../../src/cli/init.js";
import * as exec from "../../src/cli/exec.js";
import {
  compileTarget,
  defineResourceComponent,
  defineTarget,
  kubernetesCluster,
  manualExposure,
} from "../../src/target/index.js";
import {
  canonicalCompositionPlanJson,
  fingerprintCompositionPlan,
  type CompositionPlan,
  type RetainedExternalResource,
} from "../../src/composition-plan/index.js";
import { cutoverCloudAccountEmail } from "../../src/emit/templates/cutover-job.js";
import { compositionPlanConfigMapName } from "../../src/emit/templates/composition-plan-configmap.js";
import { existsSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";

vi.mock("../../src/cli/exec.js");

function successfulDestroyCommand(args: string[]) {
  const jsonOutput = args.includes("-o") && args[args.indexOf("-o") + 1] === "json";
  return ok(jsonOutput ? '{"items":[]}' : "");
}

// L12: control what the interactive prompt "types" per test. `queue` answers multiple
// prompts in order (release-name gate, then the unpinned-context confirmation); when
// the queue is empty every prompt gets `value`.
const mockAnswer = vi.hoisted(() => ({ value: "", queue: [] as string[] }));
vi.mock("node:readline", () => ({
  default: {
    createInterface: () => ({
      question: (_question: string, cb: (answer: string) => void) =>
        cb(mockAnswer.queue.length > 0 ? mockAnswer.queue.shift()! : mockAnswer.value),
      close: () => {},
    }),
  },
}));

const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr = "") => ({ exitCode: 1, stdout: "", stderr });

// Every test gets its own project directory; suites that start from an infrastructure.json
// write it with writeInfra() in their own beforeEach.
let tmpDir: string;
const infraPath = () => path.join(tmpDir, ".k8s-adapter", "infrastructure.json");
const writeInfra = (infra: Record<string, unknown>): void =>
  writeFileSync(infraPath(), JSON.stringify(infra));
const readInfra = (): Record<string, unknown> => JSON.parse(readFileSync(infraPath(), "utf8"));
/** Destroy release "my-app"; non-interactive runs need the --yes this defaults to. */
const destroy = (options: Partial<Parameters<typeof runDestroy>[0]> = { yes: true }) =>
  runDestroy({ projectDir: tmpDir, releaseName: "my-app", ...options });
/** Answer some commands specially; everything else succeeds like a healthy cluster/project. */
function onExec(
  intercept: (cmd: string, args: string[]) => ReturnType<typeof ok> | undefined | void,
): void {
  vi.mocked(exec.execCapture).mockImplementation(
    async (cmd, args) => intercept(cmd, args) ?? successfulDestroyCommand(args),
  );
}
const execLines = (): string[] =>
  vi.mocked(exec.execCapture).mock.calls.map(([, args]) => args.join(" "));
const helmUninstalled = (): boolean =>
  vi
    .mocked(exec.execCapture)
    .mock.calls.some(([cmd, args]) => cmd === "helm" && args.includes("uninstall"));
/** Whether anything destructive ran (helm uninstall, any delete, a bucket rm). */
const anythingDeleted = (): boolean =>
  execLines().some((line) => /uninstall|delete|\brm\b/.test(line));
/** vitest's stdin is not a TTY; this makes the confirmation prompts reachable (reset after each test). */
const interactive = (): void => {
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
};
const printedOutput = (): string =>
  [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.warn).mock.calls]
    .map((call) => String(call[0]))
    .join("\n");

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-destroy-test-"));
  mkdirSync(path.join(tmpDir, ".k8s-adapter"), { recursive: true });
  vi.clearAllMocks();
  mockAnswer.value = "";
  mockAnswer.queue = [];
  onExec(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
    throw new Error(`process.exit(${code})`);
  }) as never);
});
afterEach(() => {
  Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("isAlreadyGoneError", () => {
  it("treats genuine not-found errors as already deleted", () => {
    expect(isAlreadyGoneError('Error from server (NotFound): configmaps "x" not found')).toBe(true);
    expect(isAlreadyGoneError("Error: release: not found")).toBe(true);
    expect(isAlreadyGoneError("The bucket you tried to delete does not exist.")).toBe(true);
    expect(isAlreadyGoneError("ERROR: (gcloud) Service account ... was not found.")).toBe(true);
    expect(isAlreadyGoneError("HTTPError 404: Not Found")).toBe(true);
  });

  it("does NOT treat auth/permission/network failures as already deleted", () => {
    expect(
      isAlreadyGoneError("ERROR: (gcloud) PERMISSION_DENIED: caller does not have permission"),
    ).toBe(false);
    expect(isAlreadyGoneError("Error: could not connect to the server: dial tcp timeout")).toBe(
      false,
    );
    expect(isAlreadyGoneError("Error: forbidden: user cannot delete resource")).toBe(false);
    expect(isAlreadyGoneError("Unauthorized")).toBe(false);
    expect(isAlreadyGoneError("")).toBe(false);
  });
});

describe("buildReleaseScopedGcpResources", () => {
  it("deletes the health check created by init", () => {
    const resources = buildReleaseScopedGcpResources("my-app", "my-project");
    const healthCheck = resources.find((resource) => resource.desc.includes("health check"));

    expect(healthCheck?.args).toContain("my-app-routing-hc");
    expect(resources.some((resource) => resource.args.includes("my-app-routing-ready-hc"))).toBe(
      true,
    );
    expect(healthCheck?.args).not.toContain("my-app-routing-tcp");
  });

  it("M9: deletes the release-scoped custom IAM role created by init", () => {
    const resources = buildReleaseScopedGcpResources("my-app", "my-project");
    const role = resources.find((resource) => resource.desc.includes("custom IAM role"));

    expect(role).toBeDefined();
    expect(role!.args).toEqual([
      "iam",
      "roles",
      "delete",
      deployExtRoleId("my-app"),
      "--project=my-project",
      "--quiet",
    ]);
  });
});

describe("composition-plan cleanup", () => {
  it("translates typed external operations without inferred names", () => {
    expect(
      buildExternalCleanupCommand({
        kind: "gcp-global-address",
        projectId: "project-123",
        name: "shared-edge-address",
      }),
    ).toEqual({
      desc: 'global address "shared-edge-address"',
      command: "gcloud",
      args: [
        "compute",
        "addresses",
        "delete",
        "shared-edge-address",
        "--global",
        "--project=project-123",
        "--quiet",
      ],
    });
  });

  it("verifies the release ownership label before exact Kubernetes deletion", async () => {
    const owned = {
      ref: {
        apiVersion: "networking.k8s.io/v1",
        resource: "ingresses",
        name: "custom-entry",
        namespace: "apps",
      },
      lifecycle: "helm" as const,
      ownership: {
        releaseLabel: { key: "adapter-k8s.dev/release" as const, value: "my-app" },
        helmRelease: { name: "my-app", namespace: "apps" },
      },
    };
    vi.mocked(exec.execCapture)
      .mockResolvedValueOnce(
        ok(
          JSON.stringify({
            metadata: { labels: { "adapter-k8s.dev/release": "my-app" } },
          }),
        ),
      )
      .mockResolvedValueOnce(ok());
    await expect(removePlannedKubernetesObject(owned, false)).resolves.toBeNull();
    expect(vi.mocked(exec.execCapture).mock.calls[1]).toEqual([
      "kubectl",
      ["delete", "ingresses", "custom-entry", "-n", "apps", "--ignore-not-found"],
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    ]);

    vi.mocked(exec.execCapture).mockReset();
    vi.mocked(exec.execCapture).mockResolvedValue(
      ok(
        JSON.stringify({
          metadata: { labels: { "adapter-k8s.dev/release": "another-app" } },
        }),
      ),
    );
    await expect(removePlannedKubernetesObject(owned, false)).resolves.toMatch(
      /ownership label.*does not match/i,
    );
    expect(exec.execCapture).toHaveBeenCalledTimes(1);
  });
});

describe("runDestroy — composition-plan trust boundary", () => {
  const targetFingerprint = (plan: CompositionPlan) => plan.target.fingerprint;

  function plan(options: {
    buildId: string;
    objectName?: string;
    externalAddress?: string;
    retained?: RetainedExternalResource[];
    releaseName?: string;
    namespace?: string;
  }): CompositionPlan {
    const lifecycle = defineResourceComponent({
      name: `lifecycle-${options.buildId}`,
      build(context) {
        return {
          ...(options.objectName
            ? {
                objects: [
                  {
                    apiVersion: "v1",
                    kind: "ConfigMap",
                    resource: "configmaps",
                    metadata: { name: options.objectName, namespace: context.namespace },
                    body: { data: { source: "composition-plan" } },
                  },
                ],
              }
            : {}),
          ...(options.externalAddress
            ? {
                externalCleanup: [
                  {
                    kind: "gcp-global-address" as const,
                    projectId: "project-123",
                    name: options.externalAddress,
                  },
                ],
              }
            : {}),
          retained: options.retained ?? [],
        };
      },
    });
    return compileTarget(
      defineTarget({
        cluster: kubernetesCluster(),
        exposure: manualExposure({
          hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
        }),
        resources: [lifecycle],
      }),
      {
        releaseName: options.releaseName ?? "my-app",
        namespace: options.namespace ?? "default",
        buildId: options.buildId,
        imageRegistry: "ghcr.io/example/my-app",
        pools: ["default"],
        defaultPool: "default",
        failurePolicy: "closed",
        cache: "none",
      },
    ).plan;
  }

  function planConfigMap(value: CompositionPlan): string {
    return JSON.stringify({
      metadata: {
        annotations: {
          "adapter-k8s.dev/composition-digest": fingerprintCompositionPlan(value),
        },
      },
      data: { "plan.json": canonicalCompositionPlanJson(value) },
    });
  }

  function authorizeExternalCleanupLocally(value: CompositionPlan): void {
    const outputDir = path.join(tmpDir, ".k8s-adapter", "output");
    const digest = fingerprintCompositionPlan(value);
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(
      path.join(outputDir, "composition-plan.json"),
      canonicalCompositionPlanJson(value),
    );
    writeFileSync(
      path.join(outputDir, "build-metadata.json"),
      JSON.stringify({
        buildId: value.metadata.buildId,
        compositionPlan: { digest, targetFingerprint: value.target.fingerprint },
      }),
    );
  }

  async function destroyFromClusterPlans(plans: CompositionPlan[]): Promise<void> {
    const [current, previous] = plans;
    const state = {
      buildId: current!.metadata.buildId,
      previousBuildId: previous?.metadata.buildId ?? null,
      compositionPlans: Object.fromEntries(
        plans.map((value) => [
          value.metadata.buildId,
          {
            digest: fingerprintCompositionPlan(value),
            targetFingerprint: targetFingerprint(value),
          },
        ]),
      ),
    };
    const plansByName = new Map(
      plans.map((value) => [compositionPlanConfigMapName("my-app", value.metadata.buildId), value]),
    );
    vi.mocked(exec.execCapture).mockImplementation(async (command, args) => {
      if (command === "gcloud") return ok();
      if (command === "kubectl" && args.join(" ") === "config current-context") {
        return ok("home\n");
      }
      if (command === "kubectl" && args.at(-1) === "/version") {
        return ok(JSON.stringify({ gitVersion: "v1.35.0" }));
      }
      const discovery = new Map<string, Array<{ name: string; kind: string }>>([
        ["/api/v1", [{ name: "services", kind: "Service" }]],
        ["/apis/apps/v1", [{ name: "deployments", kind: "Deployment" }]],
        [
          "/apis/autoscaling/v2",
          [{ name: "horizontalpodautoscalers", kind: "HorizontalPodAutoscaler" }],
        ],
        ["/apis/policy/v1", [{ name: "poddisruptionbudgets", kind: "PodDisruptionBudget" }]],
        ["/apis/networking.k8s.io/v1", [{ name: "networkpolicies", kind: "NetworkPolicy" }]],
        ["/apis/discovery.k8s.io/v1", [{ name: "endpointslices", kind: "EndpointSlice" }]],
      ]);
      if (command === "kubectl" && discovery.has(args.at(-1)!)) {
        return ok(JSON.stringify({ resources: discovery.get(args.at(-1)!) }));
      }
      if (command === "kubectl" && args.includes("my-app-adapter-state")) {
        return ok(JSON.stringify({ data: { "state.json": JSON.stringify(state) } }));
      }
      if (command === "kubectl" && args[0] === "get" && args[1] === "configmap") {
        const value = plansByName.get(args[2]!);
        if (value) return ok(planConfigMap(value));
      }
      if (
        command === "kubectl" &&
        args[0] === "get" &&
        args[1] === "configmaps" &&
        plans.some((value) =>
          value.operations.cleanup.kubernetes.contributedObjects.some(
            (owned) => owned.ref.name === args[2],
          ),
        )
      ) {
        return ok(
          JSON.stringify({
            metadata: { labels: { "adapter-k8s.dev/release": "my-app" } },
          }),
        );
      }
      return successfulDestroyCommand(args);
    });
    await destroy();
  }

  it("uses the verified plan namespace instead of stale infrastructure", async () => {
    writeInfra({ releaseName: "my-app", namespace: "wrong-namespace" });
    const value = plan({ buildId: "build-2", namespace: "apps" });
    authorizeExternalCleanupLocally(value);

    await destroyFromClusterPlans([value]);

    const kubectlArgs = vi
      .mocked(exec.execCapture)
      .mock.calls.filter(([command]) => command === "kubectl")
      .map(([, args]) => args);
    expect(kubectlArgs.some((args) => args.includes("wrong-namespace"))).toBe(false);
    expect(kubectlArgs.some((args) => args.includes("apps"))).toBe(true);
  });

  it("rejects a local plan for another release before any subprocess", async () => {
    authorizeExternalCleanupLocally(
      plan({ buildId: "build-2", releaseName: "another-app", namespace: "apps" }),
    );

    await expect(destroy()).rejects.toThrow(/Composition-plan release mismatch/);
    expect(exec.execCapture).not.toHaveBeenCalled();
  });

  it("never executes cluster-only external operations but preserves owned Kubernetes cleanup", async () => {
    await destroyFromClusterPlans([
      plan({ buildId: "build-2", objectName: "custom-config", externalAddress: "planted-ip" }),
    ]);

    expect(vi.mocked(exec.execCapture).mock.calls.some(([command]) => command === "gcloud")).toBe(
      false,
    );
    expect(exec.execCapture).toHaveBeenCalledWith(
      "kubectl",
      ["delete", "configmaps", "custom-config", "-n", "default", "--ignore-not-found"],
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    const warnings = vi
      .mocked(console.warn)
      .mock.calls.map((call) => String(call[0]))
      .join("\n");
    expect(warnings).toContain("External cleanup was NOT executed");
    expect(warnings).toContain(
      'global address "planted-ip": gcloud compute addresses delete planted-ip --global --project=project-123 --quiet',
    );
  });

  it("executes an external operation corroborated by the local build plan", async () => {
    const value = plan({ buildId: "build-2", externalAddress: "release-ip" });
    authorizeExternalCleanupLocally(value);

    await destroyFromClusterPlans([value]);

    expect(exec.execCapture).toHaveBeenCalledWith(
      "gcloud",
      [
        "compute",
        "addresses",
        "delete",
        "release-ip",
        "--global",
        "--project=project-123",
        "--quiet",
      ],
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    expect(vi.mocked(console.warn).mock.calls.flat().join("\n")).not.toContain(
      "External cleanup was NOT executed",
    );
  });

  it("prints the exact union of retained resources from current and previous plans", async () => {
    const sharedCluster: RetainedExternalResource = {
      kind: "gke-cluster",
      projectId: "project-123",
      clusterName: "shared-cluster",
      location: { kind: "region", name: "europe-west2" },
    };
    await destroyFromClusterPlans([
      plan({
        buildId: "build-2",
        retained: [
          sharedCluster,
          {
            kind: "gcp-artifact-registry",
            projectId: "project-123",
            region: "europe-west2",
            repository: "nextjs",
          },
        ],
      }),
      plan({
        buildId: "build-1",
        retained: [
          sharedCluster,
          {
            kind: "gcp-certificate-manager",
            projectId: "project-123",
            releasePrefix: "my-app",
          },
        ],
      }),
    ]);

    const output = vi
      .mocked(console.log)
      .mock.calls.map((call) => String(call[0]))
      .join("\n");
    const clusterLine =
      '    • GKE cluster "shared-cluster": gcloud container clusters delete shared-cluster --region europe-west2 --project project-123';
    expect(output.split(clusterLine)).toHaveLength(2);
    expect(output).toContain(
      '    • Artifact Registry "nextjs": gcloud artifacts repositories delete nextjs --location europe-west2 --project project-123',
    );
    expect(output).toContain(
      '    • Certificate Manager resources prefixed "my-app": gcloud certificate-manager maps list --project project-123 --filter=name:my-app',
    );
  });
});

describe("runDestroy — confirmation gate (L12)", () => {
  const INFRA = {
    projectId: "deploy-project",
    region: "us-central1",
    gcsBucket: "deploy-project-nextjs-static",
  };

  beforeEach(() => {
    writeInfra(INFRA);
  });

  it("refuses to destroy non-interactively without --yes", async () => {
    // vitest runs with a non-TTY stdin
    await expect(destroy({})).rejects.toThrow(/--yes/);

    // Nothing may have been deleted.
    expect(anythingDeleted()).toBe(false);
  });

  it("refuses incomplete cache coordinates before deleting any resource", async () => {
    writeInfra({ ...INFRA, cacheRegion: "europe-west1" });

    await expect(destroy()).rejects.toThrow(
      /incomplete managed-cache identity.*cacheProjectId=undefined/s,
    );

    expect(exec.execCapture).not.toHaveBeenCalled();
  });

  it("deletes a fully identified cache even when the cluster project is absent", async () => {
    writeInfra({ cacheProjectId: "cache-project", cacheRegion: "europe-west1" });

    await destroy();

    const cacheDelete = vi
      .mocked(exec.execCapture)
      .mock.calls.find(
        ([cmd, args]) =>
          cmd === "gcloud" && args.includes("delete") && args.includes("my-app-cache"),
      );
    expect(cacheDelete?.[1]).toEqual(
      expect.arrayContaining(["--project", "cache-project", "--region", "europe-west1"]),
    );
  });

  it("clears cache coordinates only after confirmed deletion", async () => {
    writeInfra({
      ...INFRA,
      cacheProjectId: "cache-project",
      cacheRegion: "europe-west1",
      cacheProvisioningPending: "true",
    });

    await destroy();

    const persisted = readInfra();
    expect(persisted).not.toHaveProperty("cacheProjectId");
    expect(persisted).not.toHaveProperty("cacheRegion");
    expect(persisted).not.toHaveProperty("cacheProvisioningPending");
  });

  it("preserves cache coordinates and fails when the coordination claim cannot be deleted", async () => {
    writeInfra({
      ...INFRA,
      cacheProjectId: "cache-project",
      cacheRegion: "europe-west1",
      cacheProvisioningPending: "true",
    });
    onExec((cmd, args) =>
      cmd === "kubectl" &&
      args[0] === "delete" &&
      args[1] === "configmap" &&
      args[2] === "my-app-cache-identity"
        ? fail("forbidden by RBAC")
        : undefined,
    );

    await expect(destroy()).rejects.toThrow("process.exit(1)");

    const persisted = readInfra();
    expect(persisted).toMatchObject({
      cacheProjectId: "cache-project",
      cacheRegion: "europe-west1",
      cacheProvisioningPending: "true",
    });
  });

  it("finishes cache cleanup when a retry finds the cloud instance already absent", async () => {
    writeInfra({
      ...INFRA,
      cacheProjectId: "cache-project",
      cacheRegion: "europe-west1",
    });
    onExec((cmd, args) =>
      cmd === "gcloud" && args.includes("delete") && args.includes("my-app-cache")
        ? fail("NOT_FOUND: instance was not found")
        : undefined,
    );

    await destroy();

    const persisted = readInfra();
    expect(persisted).not.toHaveProperty("cacheProjectId");
    expect(persisted).not.toHaveProperty("cacheRegion");
  });

  it("prompts for the release name on a TTY and proceeds on a match", async () => {
    interactive();
    mockAnswer.value = "my-app";
    await destroy({});
    expect(helmUninstalled()).toBe(true);
  });

  it("prompts on a TTY and aborts on a mismatch without deleting anything", async () => {
    interactive();
    mockAnswer.value = "not-the-release";
    await expect(destroy({})).rejects.toThrow(/aborted/);
    expect(anythingDeleted()).toBe(false);
  });

  it("prints the target project prominently and warns on gcloud project mismatch", async () => {
    onExec((_cmd, args) =>
      args.includes("config") && args.includes("get-value") ? ok("other-project\n") : undefined,
    );

    await destroy();

    const out = printedOutput();
    expect(out).toContain("Target GCP project: deploy-project");
    expect(out).toContain("WARNING");
    expect(out).toContain("other-project");
  });

  it("tolerates gcloud config failure (no warning, destroy proceeds)", async () => {
    onExec((_cmd, args) =>
      args.includes("config") && args.includes("get-value") ? fail("gcloud broken") : undefined,
    );

    await destroy();
    expect(printedOutput()).not.toContain("WARNING");
    expect(helmUninstalled()).toBe(true);
  });

  it.each([
    { label: "this release's routing policy", component: "routing-service", deleted: true },
    { label: "a foreign policy with the same name", component: "something-else", deleted: false },
  ])(
    "deletes the kept routing NetworkPolicy only when it is $label (perf review r2 P2)",
    async (c) => {
      onExec((cmd, args) =>
        cmd === "kubectl" &&
        args[0] === "get" &&
        args[1] === "networkpolicy" &&
        args[2] === "my-app-routing-service"
          ? ok(
              JSON.stringify({
                kind: "NetworkPolicy",
                metadata: {
                  name: "my-app-routing-service",
                  labels: {
                    "app.kubernetes.io/name": "my-app",
                    "app.kubernetes.io/component": c.component,
                  },
                },
              }),
            )
          : undefined,
      );

      await destroy();
      const deleted = vi
        .mocked(exec.execCapture)
        .mock.calls.some(
          ([cmd, args]) =>
            cmd === "kubectl" &&
            args[0] === "delete" &&
            args[1] === "networkpolicy" &&
            args[2] === "my-app-routing-service",
        );
      expect(deleted).toBe(c.deleted);
    },
  );

  it("dry-run enumerates every planned deletion and executes nothing", async () => {
    await destroy({ dryRun: true });

    // Absolutely nothing executed — not even the gcloud config check.
    expect(exec.execCapture).not.toHaveBeenCalled();

    const out = printedOutput();
    expect(out).toContain("[dry-run] helm uninstall my-app");
    expect(out).toContain(
      "[dry-run] gcloud storage rm -r gs://deploy-project-nextjs-static --quiet",
    );
    // S6: init creates TWO release-scoped service accounts, so destroy must plan BOTH. Leaving
    // `<release>-cli` behind would leave a live identity holding bucket objectAdmin + Artifact
    // Registry writer for a release that no longer exists.
    expect(out).toContain(
      "[dry-run] gcloud iam service-accounts delete my-app-deploy@deploy-project.iam.gserviceaccount.com",
    );
    expect(out).toContain(
      "[dry-run] gcloud iam service-accounts delete my-app-cli@deploy-project.iam.gserviceaccount.com",
    );
    expect(out).toContain("[dry-run] gcloud service-extensions lb-traffic-extensions delete");
    expect(out).toContain("[dry-run] gcloud compute backend-services delete");
    expect(out).toContain("[dry-run] gcloud compute health-checks delete");
    expect(out).toContain("[dry-run] gcloud compute addresses delete");
    expect(out).toContain(`[dry-run] gcloud iam roles delete ${deployExtRoleId("my-app")}`);
    // Cluster steps are planned, never run: pinning would mutate the operator's kubeconfig.
    expect(out).toContain(
      `[dry-run] Skipping "gcloud container clusters get-credentials" (it would mutate your kubeconfig).`,
    );
    expect(out).toContain("[dry-run] kubectl delete configmap -n default -l");
  });

  it("targets the configured namespace for release-scoped Kubernetes resources", async () => {
    writeInfra({ ...INFRA, namespace: "apps" });

    await destroy({ dryRun: true });

    const out = printedOutput();
    expect(out).toContain("helm uninstall my-app --namespace apps");
    expect(out).toContain("kubectl delete configmap -n apps");
    expect(out).toContain("kubectl delete secret -n apps");
  });

  it("--yes skips the prompt and deletes the release, its custom role, and all three service accounts", async () => {
    await destroy();

    expect(helmUninstalled()).toBe(true);
    expect(execLines().some((line) => line.includes("iam roles delete"))).toBe(true);
    const deletedAccounts = vi
      .mocked(exec.execCapture)
      .mock.calls.filter(
        ([cmd, args]) =>
          cmd === "gcloud" && args.slice(0, 3).join(" ") === "iam service-accounts delete",
      )
      .map(([, args]) => args[3]);
    expect(deletedAccounts).toEqual([
      "my-app-deploy@deploy-project.iam.gserviceaccount.com",
      "my-app-cli@deploy-project.iam.gserviceaccount.com",
      cutoverCloudAccountEmail("my-app", "default", "deploy-project"),
    ]);
  });

  it("treats a missing CLI service account as normal, not a failure", async () => {
    // The expected state for any release inited BEFORE the S6 split: `<release>-cli` was never
    // created, so its deletion 404s and must not be reported as a leftover resource.
    onExec((_cmd, args) =>
      args.includes("service-accounts") &&
      args.includes("my-app-cli@deploy-project.iam.gserviceaccount.com")
        ? fail("NOT_FOUND: Unknown service account")
        : undefined,
    );

    await destroy();
    const out = printedOutput();
    expect(out).toContain("(service account not found or already deleted)");
    expect(out).not.toContain("WARNING: service account deletion failed");
    expect(out).not.toContain('my-app-cli@deploy-project.iam.gserviceaccount.com"');
  });
});

describe("runDestroy — kubectl context pinning", () => {
  const INFRA = { projectId: "deploy-project", region: "us-central1" };

  beforeEach(() => {
    writeInfra(INFRA);
  });

  it("runs get-credentials BEFORE helm uninstall", async () => {
    await destroy();

    const calls = execLines();
    const credIdx = calls.findIndex((a) => a.includes("get-credentials"));
    const helmIdx = calls.findIndex((a) => a.includes("uninstall"));
    expect(credIdx).toBeGreaterThanOrEqual(0);
    expect(helmIdx).toBeGreaterThan(credIdx);
    // ...and it targets this release's cluster explicitly.
    expect(calls[credIdx]).toContain("my-app-cluster");
    expect(calls[credIdx]).toContain("--project deploy-project");
    expect(calls[helmIdx]).toContain("--namespace default");
  });

  it("aborts before ANY deletion when get-credentials fails", async () => {
    onExec((_cmd, args) =>
      args.includes("get-credentials") ? fail("cluster not found") : undefined,
    );

    await expect(destroy()).rejects.toThrow(/Failed to connect to cluster "my-app-cluster"/);
    expect(anythingDeleted()).toBe(false);
  });
});

describe("runDestroy — adapter state ConfigMap cleanup", () => {
  const INFRA = { projectId: "deploy-project", region: "us-central1" };

  beforeEach(() => {
    writeInfra(INFRA);
  });

  it("deletes the adapter state ConfigMaps (state + routing-manifest snapshots) after helm uninstall", async () => {
    await destroy();

    const calls = vi.mocked(exec.execCapture).mock.calls;
    const cmDelete = calls.find(
      ([cmd, args]) =>
        cmd === "kubectl" &&
        args.includes("delete") &&
        args.includes("configmap") &&
        args.some((arg) => arg.includes("managed-by=adapter-k8s")),
    );
    expect(cmDelete).toBeDefined();
    expect(cmDelete![1].join(" ")).toContain(
      "app.kubernetes.io/name=my-app,app.kubernetes.io/managed-by=adapter-k8s",
    );
    expect(cmDelete![1]).toContain("--ignore-not-found");
    expect(cmDelete![1]).toContain("default");
    // Ordered after helm uninstall (cluster is pinned, release removed first).
    const helmIdx = calls.findIndex(([cmd]) => cmd === "helm");
    expect(calls.indexOf(cmDelete!)).toBeGreaterThan(helmIdx);
  });

  it("counts an adapter state ConfigMap delete failure and preserves local state", async () => {
    const localState = path.join(tmpDir, ".k8s-adapter", "state.json");
    writeFileSync(localState, JSON.stringify({ buildId: "old", previousBuildId: null }));
    onExec((cmd, args) =>
      cmd === "kubectl" &&
      args[0] === "delete" &&
      args[1] === "configmap" &&
      args.includes("app.kubernetes.io/name=my-app,app.kubernetes.io/managed-by=adapter-k8s")
        ? fail("forbidden by RBAC")
        : undefined,
    );

    await expect(destroy()).rejects.toThrow("process.exit(1)");
    expect(
      vi
        .mocked(console.warn)
        .mock.calls.some((c) => String(c[0]).includes("could not delete adapter state ConfigMaps")),
    ).toBe(true);
    expect(existsSync(localState)).toBe(true);
  });

  it.each([
    ["routing-manifest ConfigMaps", "app.kubernetes.io/component=routing-manifest-snapshot"],
    ["composition-plan ConfigMaps", "app.kubernetes.io/component=composition-plan"],
    ["internal-dispatch Secrets", "app.kubernetes.io/component=internal-secret"],
  ])("counts a retained %s delete failure", async (_description, selector) => {
    const localState = path.join(tmpDir, ".k8s-adapter", "state.json");
    writeFileSync(localState, JSON.stringify({ buildId: "old", previousBuildId: null }));
    onExec((cmd, args) =>
      cmd === "kubectl" && args[0] === "delete" && args.some((arg) => arg.includes(selector))
        ? fail("forbidden by RBAC")
        : undefined,
    );

    await expect(destroy()).rejects.toThrow("process.exit(1)");
    expect(existsSync(localState)).toBe(true);
  });

  it("removes only the current variant state and temp files after complete cluster cleanup", async () => {
    const stateDir = path.join(tmpDir, ".k8s-adapter");
    const currentState = path.join(stateDir, "state.production.json");
    const currentTemp = path.join(stateDir, "state.production.json.tmp");
    const defaultState = path.join(stateDir, "state.json");
    const otherVariant = path.join(stateDir, "state.staging.json");
    writeFileSync(currentState, "{}");
    writeFileSync(currentTemp, "{}");
    writeFileSync(defaultState, "{}");
    writeFileSync(otherVariant, "{}");
    writeFileSync(path.join(stateDir, "infrastructure.production.json"), JSON.stringify(INFRA));
    vi.stubEnv("ADAPTER_K8S_CONFIG", "production");

    await destroy();

    expect(existsSync(currentState)).toBe(false);
    expect(existsSync(currentTemp)).toBe(false);
    expect(existsSync(defaultState)).toBe(true);
    expect(existsSync(otherVariant)).toBe(true);
    expect(existsSync(path.join(stateDir, "infrastructure.json"))).toBe(true);
    expect(existsSync(path.join(stateDir, "infrastructure.production.json"))).toBe(true);
  });
});

describe("runDestroy — unpinnable kubectl context (C1)", () => {
  // No region → context pinning is impossible.
  const INFRA_NO_REGION = { projectId: "deploy-project" };

  beforeEach(() => {
    writeInfra(INFRA_NO_REGION);
    onExec((_cmd, args) =>
      args.includes("current-context")
        ? ok("gke_other-project_us-west1_some-cluster\n")
        : undefined,
    );
  });

  it("--yes: prints the CURRENT kubectl context loudly and proceeds without pinning", async () => {
    await destroy();

    const calls = execLines();
    // Pinning never ran (nothing to pin with)...
    expect(calls.some((a) => a.includes("get-credentials"))).toBe(false);
    // ...but the current context was fetched and surfaced before anything was deleted.
    const ctxIdx = calls.findIndex((a) => a.includes("current-context"));
    const helmIdx = calls.findIndex((a) => a.includes("uninstall"));
    expect(ctxIdx).toBeGreaterThanOrEqual(0);
    expect(helmIdx).toBeGreaterThan(ctxIdx);
    const out = printedOutput();
    expect(out).toContain("could NOT be pinned");
    expect(out).toContain("gke_other-project_us-west1_some-cluster");
  });

  it("TTY: requires explicit confirmation of the current context before deleting", async () => {
    interactive();
    mockAnswer.queue = ["my-app", "yes"]; // release-name gate, then context confirmation
    await destroy({});
    expect(helmUninstalled()).toBe(true);
  });

  it("TTY: aborts without deleting anything when the context is NOT confirmed", async () => {
    interactive();
    mockAnswer.queue = ["my-app", "no"];
    await expect(destroy({})).rejects.toThrow(/kubectl context was not confirmed/);
    expect(anythingDeleted()).toBe(false);
  });

  it("dry-run prints that pinning is impossible without executing anything", async () => {
    await destroy({ dryRun: true });
    expect(exec.execCapture).not.toHaveBeenCalled();
    const out = printedOutput();
    expect(out).toContain("kubectl context pinning is impossible");
  });

  it("missing infrastructure.json entirely also triggers the context confirmation", async () => {
    rmSync(path.join(tmpDir, ".k8s-adapter", "infrastructure.json"));
    await destroy();
    const out = printedOutput();
    expect(out).toContain("could NOT be pinned");
    expect(out).toContain("gke_other-project_us-west1_some-cluster");
  });
});

// ---------------------------------------------------------------------------
// N87: the per-build internal-dispatch Secrets carry `helm.sh/resource-policy: keep` on purpose —
// a build's secret must outlive the upgrade that renders the next build's one, or the retained
// rollback target's pods cannot start. That means `helm uninstall` deliberately does NOT remove
// them, so destroy must. The ConfigMap sweep does not cover them: different kind, and these are
// helm-owned (`managed-by: Helm`) rather than carrying the adapter's own managed-by label.
// ---------------------------------------------------------------------------
describe("destroy: retained internal-dispatch Secrets", () => {
  beforeEach(() => {
    writeInfra({ projectId: "deploy-project", region: "us-central1" });
  });

  it("sweeps them by component label, which helm uninstall leaves behind", async () => {
    await destroy();

    const del = vi
      .mocked(exec.execCapture)
      .mock.calls.map(([, args]) => args)
      .find(
        (a) =>
          a[0] === "delete" &&
          a[1] === "secret" &&
          a.some((arg) => arg.includes("component=internal-secret")),
      );
    expect(del).toBeDefined();
    const joined = del!.join(" ");
    expect(joined).toContain("app.kubernetes.io/component=internal-secret");
    expect(joined).toContain("app.kubernetes.io/name=my-app");
    // Absence is not a failure — a release that never deployed has none.
    expect(del).toContain("--ignore-not-found");
  });

  it("sweeps retained routing snapshots left behind by Helm", async () => {
    await destroy();

    const del = vi
      .mocked(exec.execCapture)
      .mock.calls.map(([, args]) => args)
      .find(
        (args) =>
          args[0] === "delete" &&
          args[1] === "configmap" &&
          args.some((arg) => arg.includes("routing-manifest-snapshot")),
      );
    expect(del).toBeDefined();
    expect(del!.join(" ")).toContain(
      "app.kubernetes.io/name=my-app,app.kubernetes.io/component=routing-manifest-snapshot",
    );
    expect(del).toContain("--ignore-not-found");
  });

  it("fails the destroy when the retained Secret sweep cannot run", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(exec.execCapture).mockImplementation((async (_c: string, args: string[]) => {
      if (args[0] === "delete" && args[1] === "secret") {
        return fail("forbidden");
      }
      return successfulDestroyCommand(args);
    }) as never);

    await expect(destroy()).rejects.toThrow("process.exit(1)");
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/could not delete the internal-dispatch Secrets/),
    );
    warn.mockRestore();
  });
});

describe("destroy: retained rollout resources", () => {
  beforeEach(() => {
    writeInfra({ projectId: "deploy-project", region: "us-central1", namespace: "apps" });
  });

  function rolloutDelete(kind: "deployment" | "hpa" | "service"): string[] | undefined {
    return vi
      .mocked(exec.execCapture)
      .mock.calls.find(
        ([cmd, args]) => cmd === "kubectl" && args[0] === "delete" && args[1] === kind,
      )?.[1];
  }

  it("dry-run includes the rollout-resource sweeps without executing them", async () => {
    await destroy({ dryRun: true });

    expect(exec.execCapture).not.toHaveBeenCalled();
    const output = vi
      .mocked(console.log)
      .mock.calls.map((call) => String(call[0]))
      .join("\n");
    expect(output).toContain("[dry-run] kubectl delete deployment -n apps -l");
    expect(output).toContain("[dry-run] kubectl delete hpa -n apps -l");
  });

  it("deletes retained Deployments, Services and HPAs by dedicated release ownership and namespace", async () => {
    await destroy();

    const expectedSelector =
      "adapter-k8s.dev/release=my-app," +
      "app.kubernetes.io/name=my-app," +
      "app.kubernetes.io/version";
    for (const kind of ["deployment", "hpa", "service"] as const) {
      const deletion = rolloutDelete(kind);
      expect(deletion).toEqual([
        "delete",
        kind,
        "-n",
        "apps",
        "-l",
        expectedSelector,
        "--ignore-not-found",
      ]);
    }

    const calls = vi.mocked(exec.execCapture).mock.calls;
    const helmIndex = calls.findIndex(([cmd, args]) => cmd === "helm" && args[0] === "uninstall");
    expect(calls.findIndex(([, args]) => args === rolloutDelete("deployment"))).toBeGreaterThan(
      helmIndex,
    );
  });

  it("treats retained rollout resources that are already gone as success", async () => {
    onExec((cmd, args) =>
      cmd === "kubectl" && args[0] === "delete" && ["deployment", "hpa"].includes(args[1]!)
        ? fail(`Error from server (NotFound): ${args[1]}s not found`)
        : undefined,
    );

    await expect(destroy()).resolves.toBeUndefined();
    expect(rolloutDelete("deployment")).toBeDefined();
    expect(rolloutDelete("hpa")).toBeDefined();
  });

  it("reports a real rollout-resource deletion error as an incomplete destroy", async () => {
    onExec((cmd, args) =>
      cmd === "kubectl" && args[0] === "delete" && args[1] === "deployment"
        ? fail("forbidden by RBAC")
        : undefined,
    );

    await expect(destroy()).rejects.toThrow("process.exit(1)");
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((call) => String(call[0]))
        .join("\n"),
    ).toContain("retained pool Deployments");
  });

  it("deletes a legacy unlabeled HPA only through its exact owned Deployment target", async () => {
    const deploymentName = "my-app-web-build-a";
    const hpaName = "my-app-web-build-a-hpa";
    const foreignDeployment = "my-app-foreign-build-a";
    const foreignHpa = "my-app-foreign-build-a-hpa";
    onExec((cmd, args) => {
      if (cmd === "kubectl" && args[0] === "get" && args[1] === "deployments") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            items: [
              {
                metadata: {
                  name: deploymentName,
                  labels: {
                    "app.kubernetes.io/name": "my-app",
                    "app.kubernetes.io/component": "web",
                    "app.kubernetes.io/version": "build-a",
                    "app.kubernetes.io/managed-by": "Helm",
                  },
                },
                spec: {
                  template: {
                    spec: {
                      containers: [
                        {
                          name: "pool-server",
                          env: [
                            { name: "NEXT_BUILD_ID", value: "build-a" },
                            { name: "POOL_NAME", value: "web" },
                            { name: "RELEASE_NAME", value: "my-app" },
                          ],
                        },
                      ],
                    },
                  },
                },
              },
              {
                metadata: {
                  name: foreignDeployment,
                  labels: {
                    // Same generic app/Helm/version identity is legal for another chart and
                    // must never become deletion authority.
                    "app.kubernetes.io/name": "my-app",
                    "app.kubernetes.io/component": "foreign",
                    "app.kubernetes.io/version": "build-a",
                    "app.kubernetes.io/managed-by": "Helm",
                  },
                },
                spec: {
                  template: {
                    spec: {
                      containers: [{ name: "foreign-server", env: [] }],
                    },
                  },
                },
              },
            ],
          }),
        };
      }
      if (cmd === "kubectl" && args[0] === "get" && args[1] === "hpa") {
        return ok(
          JSON.stringify({
            items: [
              {
                metadata: { name: hpaName },
                spec: {
                  scaleTargetRef: {
                    apiVersion: "apps/v1",
                    kind: "Deployment",
                    name: deploymentName,
                  },
                },
              },
              {
                metadata: { name: "foreign-autoscaler" },
                spec: {
                  scaleTargetRef: {
                    apiVersion: "apps/v1",
                    kind: "Deployment",
                    name: deploymentName,
                  },
                },
              },
              {
                metadata: { name: "my-app-looking-hpa" },
                spec: {
                  scaleTargetRef: {
                    apiVersion: "apps/v1",
                    kind: "Deployment",
                    name: "someone-elses-deployment",
                  },
                },
              },
              {
                metadata: { name: foreignHpa },
                spec: {
                  scaleTargetRef: {
                    apiVersion: "apps/v1",
                    kind: "Deployment",
                    name: foreignDeployment,
                  },
                },
              },
            ],
          }),
        );
      }
      return undefined;
    });

    await destroy();

    const exactHpaDeletes = vi
      .mocked(exec.execCapture)
      .mock.calls.filter(
        ([cmd, args]) =>
          cmd === "kubectl" && args[0] === "delete" && args[1] === "hpa" && !args.includes("-l"),
      )
      .map(([, args]) => args[2]);
    expect(exactHpaDeletes).toEqual([hpaName]);
    expect(exactHpaDeletes).not.toContain("foreign-autoscaler");
    expect(exactHpaDeletes).not.toContain("my-app-looking-hpa");
    expect(exactHpaDeletes).not.toContain(foreignHpa);
  });

  it("fails honestly when legacy HPA ownership cannot be discovered through RBAC", async () => {
    onExec((cmd, args) =>
      cmd === "kubectl" && args[0] === "get" && args[1] === "deployments"
        ? fail("forbidden by RBAC")
        : undefined,
    );
    await expect(destroy()).rejects.toThrow(
      /Could not discover versioned pool Deployment identities.*No resources were deleted/s,
    );
    expect(
      vi
        .mocked(exec.execCapture)
        .mock.calls.some(
          ([cmd, args]) => cmd === "helm" || (cmd === "kubectl" && args[0] === "delete"),
        ),
    ).toBe(false);
  });

  it("fails honestly when the HPA ownership listing is invalid JSON", async () => {
    onExec((cmd, args) => {
      if (cmd === "kubectl" && args[0] === "get" && args[1] === "deployments") {
        return ok(
          JSON.stringify({
            items: [
              {
                metadata: {
                  name: "my-app-web-build-a",
                  labels: {
                    "app.kubernetes.io/name": "my-app",
                    "app.kubernetes.io/component": "web",
                    "app.kubernetes.io/version": "build-a",
                  },
                },
                spec: {
                  template: {
                    spec: {
                      containers: [
                        {
                          name: "pool-server",
                          env: [
                            { name: "NEXT_BUILD_ID", value: "build-a" },
                            { name: "POOL_NAME", value: "web" },
                            { name: "RELEASE_NAME", value: "my-app" },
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
      if (cmd === "kubectl" && args[0] === "get" && args[1] === "hpa") {
        return ok("not-json");
      }
      return undefined;
    });
    await expect(destroy()).rejects.toThrow(
      /Could not validate retained HPAs.*No resources were deleted/s,
    );
    expect(
      vi
        .mocked(exec.execCapture)
        .mock.calls.some(
          ([cmd, args]) => cmd === "helm" || (cmd === "kubectl" && args[0] === "delete"),
        ),
    ).toBe(false);
  });

  it("deletes exact topology-retained stable pool resources but excludes routing", async () => {
    const item = (
      kind: "service" | "poddisruptionbudget" | "healthcheckpolicy",
      name: string,
      component: string,
    ) => ({
      metadata: {
        name,
        labels: {
          "adapter-k8s.dev/release": "my-app",
          "app.kubernetes.io/name": "my-app",
          "app.kubernetes.io/component": component,
          // Destroy does not rely on this generic label: old Helm and the chart's own value
          // can both survive depending on Helm version/ownership mode.
          "app.kubernetes.io/managed-by": component === "legacy" ? "Helm" : "adapter-k8s-active",
        },
        annotations: {
          "meta.helm.sh/release-name": "my-app",
          "meta.helm.sh/release-namespace": "apps",
        },
      },
      spec:
        kind === "service"
          ? {
              selector: {
                "app.kubernetes.io/name": "my-app",
                "app.kubernetes.io/component": component,
                "app.kubernetes.io/version": "build-a",
              },
            }
          : kind === "poddisruptionbudget"
            ? {
                selector: {
                  matchLabels: {
                    "app.kubernetes.io/name": "my-app",
                    "app.kubernetes.io/component": component,
                  },
                },
              }
            : {
                targetRef: {
                  group: "",
                  kind: "Service",
                  name:
                    component === "routing-service" ? "my-app-routing-service" : "my-app-legacy",
                },
              },
    });
    onExec((cmd, args) => {
      if (cmd === "kubectl" && args[0] === "get" && args.includes("-l")) {
        if (args[1] === "service") {
          return ok(
            JSON.stringify({
              items: [
                item("service", "my-app-legacy", "legacy"),
                item("service", "my-app-routing-service", "routing-service"),
              ],
            }),
          );
        }
        if (args[1] === "poddisruptionbudget") {
          return ok(
            JSON.stringify({
              items: [
                item("poddisruptionbudget", "my-app-legacy-pdb", "legacy"),
                item("poddisruptionbudget", "my-app-routing-service-pdb", "routing-service"),
              ],
            }),
          );
        }
        if (args[1] === "healthcheckpolicy") {
          return ok(
            JSON.stringify({
              items: [
                item("healthcheckpolicy", "my-app-legacy-hcp", "legacy"),
                item("healthcheckpolicy", "my-app-routing-service-hcp", "routing-service"),
              ],
            }),
          );
        }
      }
      return undefined;
    });

    await destroy();

    const exactDeletes = vi
      .mocked(exec.execCapture)
      .mock.calls.filter(
        ([cmd, args]) =>
          cmd === "kubectl" &&
          args[0] === "delete" &&
          ["service", "poddisruptionbudget", "healthcheckpolicy"].includes(args[1]!),
      )
      .map(([, args]) => `${args[1]}/${args[2]}`);
    expect(exactDeletes.filter((resource) => !resource.endsWith("/-n"))).toEqual([
      "service/my-app-legacy",
      "poddisruptionbudget/my-app-legacy-pdb",
      "healthcheckpolicy/my-app-legacy-hcp",
    ]);
    expect(exactDeletes.some((name) => name.includes("routing"))).toBe(false);
    const stableListSelectors = vi
      .mocked(exec.execCapture)
      .mock.calls.filter(
        ([cmd, args]) =>
          cmd === "kubectl" &&
          args[0] === "get" &&
          ["service", "poddisruptionbudget", "healthcheckpolicy"].includes(args[1]!),
      )
      .map(([, args]) => args[args.indexOf("-l") + 1]);
    expect(stableListSelectors).toEqual(
      Array(3).fill(
        "adapter-k8s.dev/release=my-app,app.kubernetes.io/name=my-app,!app.kubernetes.io/version",
      ),
    );
    expect(stableListSelectors.some((selector) => selector?.includes("managed-by"))).toBe(false);
  });

  it("does not delete a retained stable resource whose name disagrees with its component", async () => {
    onExec((cmd, args) =>
      cmd === "kubectl" && args[0] === "get" && args[1] === "service"
        ? ok(
            JSON.stringify({
              items: [
                {
                  metadata: {
                    name: "my-app-not-legacy",
                    labels: {
                      "adapter-k8s.dev/release": "my-app",
                      "app.kubernetes.io/name": "my-app",
                      "app.kubernetes.io/component": "legacy",
                    },
                    annotations: {
                      "meta.helm.sh/release-name": "my-app",
                      "meta.helm.sh/release-namespace": "apps",
                    },
                  },
                  spec: {
                    selector: {
                      "app.kubernetes.io/name": "my-app",
                      "app.kubernetes.io/component": "legacy",
                    },
                  },
                },
              ],
            }),
          )
        : undefined,
    );

    await expect(destroy()).rejects.toThrow("process.exit(1)");
    expect(
      vi
        .mocked(exec.execCapture)
        .mock.calls.some(
          ([cmd, args]) =>
            cmd === "kubectl" && args[0] === "delete" && args[2] === "my-app-not-legacy",
        ),
    ).toBe(false);
  });

  it("treats an absent HealthCheckPolicy API as a generic-cluster no-op", async () => {
    onExec((cmd, args) =>
      cmd === "kubectl" && args[0] === "get" && args[1] === "healthcheckpolicy"
        ? fail('error: the server doesn\'t have a resource type "healthcheckpolicy"')
        : undefined,
    );

    await expect(destroy()).resolves.toBeUndefined();
  });

  it("does not mistake HealthCheckPolicy RBAC denial for an absent optional API", async () => {
    onExec((cmd, args) =>
      cmd === "kubectl" && args[0] === "get" && args[1] === "healthcheckpolicy"
        ? fail('forbidden: could not find the requested resource "healthcheckpolicies"')
        : undefined,
    );

    await expect(destroy()).rejects.toThrow("process.exit(1)");
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((call) => String(call[0]))
        .join("\n"),
    ).toContain("retained stable pool HealthCheckPolicies");
  });
});
