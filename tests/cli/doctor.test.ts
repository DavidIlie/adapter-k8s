// tests/cli/doctor.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";

vi.mock("../../src/cli/exec.js");
vi.mock("../../src/cli/state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/state.js")>();
  return { ...actual, readState: vi.fn() };
});
const composition = vi.hoisted(() => ({ value: null as any }));
vi.mock("../../src/cli/composition-plan.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/composition-plan.js")>();
  return { ...actual, loadProjectCompositionPlan: () => composition.value };
});
vi.mock("node:dns/promises", () => ({
  resolve4: vi.fn(),
  resolveCname: vi.fn(),
}));

import { checkNodeArchitecture, runDoctor } from "../../src/cli/doctor.js";
import { execCapture } from "../../src/cli/exec.js";
import { readState, StateUnavailableError } from "../../src/cli/state.js";
import { resolve4, resolveCname } from "node:dns/promises";

const RELEASE = "rel";
const STATIC_IP = "34.1.2.3";

interface ClusterData {
  deployments?: string;
  services?: string;
  endpoints?: string;
  pods?: string;
  logs?: string;
  svcneg?: string;
  te?: { exitCode: number; stdout: string };
  frs?: { exitCode: number; stdout: string };
  bsList?: string;
  health?: string;
  dnsAuth?: string;
  hpas?: string;
  metricsApi?: { exitCode: number; stdout?: string; stderr?: string };
}

/** Router-style execCapture stub: per-resource responses with sane passing defaults. */
function stubCluster(data: ClusterData): void {
  vi.mocked(execCapture).mockImplementation((async (cmd: string, args: string[]) => {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    const joined = args.join(" ");
    const has = (s: string) => joined.includes(s);
    if (args.includes("get-credentials")) return ok();
    if (args.includes("print-access-token")) return ok("token");
    if (args.includes("cluster-info")) return ok();
    if (args.includes("--raw=/apis/metrics.k8s.io/v1beta1"))
      return {
        exitCode: data.metricsApi?.exitCode ?? 0,
        stdout: data.metricsApi?.stdout ?? '{"kind":"APIResourceList"}',
        stderr: data.metricsApi?.stderr ?? "",
      };
    if (args.includes("hpa")) return ok(data.hpas ?? "");
    if (args.includes("get-health")) return ok(data.health ?? "[]");
    if (args.includes("deployments")) return ok(data.deployments ?? "");
    if (args.includes("endpointslice")) return ok(data.endpoints ?? "");
    if (args.includes("pods")) return ok(data.pods ?? "");
    if (args.includes("logs")) return ok(data.logs ?? "");
    if (args.includes("svcneg")) return ok(data.svcneg ?? "");
    if (args.includes("lb-traffic-extensions"))
      return {
        exitCode: data.te?.exitCode ?? 0,
        stdout: data.te?.stdout ?? "gw-fr1;gw-fr2",
        stderr: "",
      };
    if (args.includes("forwarding-rules"))
      return {
        exitCode: data.frs?.exitCode ?? 0,
        stdout: data.frs?.stdout ?? "gw-fr1\ngw-fr2",
        stderr: "",
      };
    if (args.includes("backend-services") && args.includes("list")) return ok(data.bsList ?? "");
    if (has("value(loadBalancingScheme)")) return ok("EXTERNAL_MANAGED");
    if (has("value(backends)")) return ok("neg-group");
    if (args.includes("health-checks")) return ok("HTTP");
    if (args.includes("certificates")) return ok("ACTIVE");
    if (args.includes("dns-authorizations"))
      return ok(data.dnsAuth ?? "_acme-challenge.app.example.com.\tCNAME\tabc123.");
    if (args.includes("gateway") && has("addresses[0]")) return ok(STATIC_IP);
    if (args.includes("gateway") && has("Accepted')]")) return ok("True");
    if (args.includes("gateway")) return ok("");
    if (args.includes("httproute")) return ok("True");
    if (args.includes("addresses")) return ok(STATIC_IP);
    if (args.includes("svc")) return ok(data.services ?? "");
    if (args.includes("buckets")) return ok();
    if (args.includes("repositories")) return ok();
    // Tool presence checks (gcloud/kubectl/helm/docker --version) and anything else.
    return ok(cmd === "kubectl" ? "" : "v1.0.0");
  }) as never);
}

function stripAnsi(s: string): string {
  // oxlint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function printed(): string {
  return stripAnsi(
    vi
      .mocked(console.log)
      .mock.calls.map((c) => String(c[0]))
      .join("\n"),
  );
}

describe("checkNodeArchitecture", () => {
  /** `nodes` is one architecture per line; `deployments` is `name|replicas|arch` per line. */
  const cluster = (nodes: string | null, deployments: string | null = "") =>
    vi.mocked(execCapture).mockImplementation((async (_cmd: string, args: string[]) => {
      const body = args[1] === "nodes" ? nodes : args[1] === "deployments" ? deployments : "";
      return body === null
        ? { exitCode: 1, stdout: "", stderr: "forbidden" }
        : { exitCode: 0, stdout: body, stderr: "" };
    }) as never);
  const check = (options: { servingPlatform?: string; localBuildPlatform?: string } = {}) =>
    checkNodeArchitecture({ releaseName: "rel", namespace: "apps", ...options });

  it("fails on a FIRST deploy that never committed state: the live Deployments are the evidence", async () => {
    // The #1 non-GKE pitfall: the default linux/amd64 build on an all-arm64 cluster. The deploy
    // fails at the rollout gate, before any state is written, so there is no "serving build"
    // to read a platform from. The Deployments it created are still there, with Pending pods.
    cluster("arm64\narm64\narm64\n", "rel-web-b1|2|amd64\nrel-routing-service|2|amd64\n");
    const results = await check();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ name: "Node architecture", status: "fail" });
    expect(results[0]!.message).toContain("2 live Deployment(s) (rel-web-b1, rel-routing-service)");
    expect(results[0]!.message).toContain("kubernetes.io/arch=amd64");
    expect(results[0]!.message).toContain("nodes: 3 arm64");
    expect(results[0]!.fix).toContain("ADAPTER_K8S_TARGET_PLATFORM=linux/arm64");
    // The selector is the release's, in the release namespace.
    const listing = vi
      .mocked(execCapture)
      .mock.calls.find(([, args]) => args[1] === "deployments")!;
    expect(listing[1]).toEqual(
      expect.arrayContaining(["-n", "apps", "app.kubernetes.io/name=rel"]),
    );
  });

  it("fails on a later deploy that CHANGED architecture, even though the serving build still fits", async () => {
    // State still names the previous, healthy arm64 build. Reading only that said PASS while
    // the new build's pods sat Pending.
    cluster("arm64\narm64\n", "rel-web-old|2|arm64\nrel-web-new|2|amd64\n");
    const results = await check({ servingPlatform: "linux/arm64" });
    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe("fail");
    expect(results[0]!.message).toContain("1 live Deployment(s) (rel-web-new)");
  });

  it("ignores a parked build scaled to zero: it asks for no pods", async () => {
    cluster("arm64\n", "rel-web-old|0|amd64\nrel-web-new|2|arm64\n");
    expect(await check({ servingPlatform: "linux/arm64" })).toEqual([
      expect.objectContaining({ status: "pass" }),
    ]);
  });

  it("falls back to the serving build's recorded platform when Deployments cannot be listed", async () => {
    cluster("arm64\n", null);
    const results = await check({ servingPlatform: "linux/amd64" });
    expect(results[0]).toMatchObject({ status: "fail" });
    expect(results[0]!.message).toContain(
      "The serving build is pinned to kubernetes.io/arch=amd64",
    );
  });

  it("warns, before anything is deployed, when the LOCAL build would not schedule", async () => {
    cluster("arm64\narm64\n", "");
    const results = await check({ localBuildPlatform: "linux/amd64" });
    expect(results).toEqual([expect.objectContaining({ status: "warn" })]);
    expect(results[0]!.message).toContain("The local build targets linux/amd64");
    expect(results[0]!.message).toContain("would leave every new pod Pending");
    expect(results[0]!.fix).toContain("ADAPTER_K8S_TARGET_PLATFORM=linux/arm64");
    // Already reported as a live failure: not repeated as a prediction.
    cluster("arm64\n", "rel-web-b1|2|amd64\n");
    expect(await check({ localBuildPlatform: "linux/amd64" })).toHaveLength(1);
  });

  it("passes when every source fits, including on a mixed cluster", async () => {
    cluster("arm64\namd64\narm64\n", "rel-web-b1|3|amd64\n");
    expect(
      await check({ servingPlatform: "linux/amd64", localBuildPlatform: "linux/amd64" }),
    ).toEqual([
      {
        name: "Node architecture",
        status: "pass",
        message: "Workloads and builds target linux/amd64; nodes: 2 arm64, 1 amd64",
      },
    ]);
  });

  it("reports nothing rather than guess", async () => {
    // Nodes not listable (namespace-scoped credentials are common), or none returned.
    cluster(null, "rel-web-b1|2|amd64\n");
    expect(await check({ servingPlatform: "linux/amd64" })).toEqual([]);
    cluster("", "rel-web-b1|2|amd64\n");
    expect(await check({ servingPlatform: "linux/amd64" })).toEqual([]);
    // No source names an architecture (a pre-tracking deploy, nothing live, no local build).
    cluster("arm64\n", "");
    expect(await check()).toEqual([]);
    expect(await check({ servingPlatform: "windows/amd64" })).toEqual([]);
    // A Deployment whose arch field is not an architecture is skipped, not printed.
    cluster("arm64\n", "rel-web-b1|2|\u001b[31mamd64\nrel-web-b2|2|\n");
    expect(await check()).toEqual([]);
    vi.mocked(execCapture).mockRejectedValue(new Error("spawn kubectl ENOENT"));
    expect(await check({ servingPlatform: "linux/arm64" })).toEqual([]);
  });
});

describe("runDoctor", () => {
  let tmpDir: string;
  const infraDir = () => path.join(tmpDir, ".k8s-adapter");

  function writeInfra(hosts: string[] = [], namespace?: string): void {
    mkdirSync(infraDir(), { recursive: true });
    writeFileSync(
      path.join(infraDir(), "infrastructure.json"),
      JSON.stringify({
        projectId: "proj-12345",
        region: "us-central1",
        hosts,
        gcsBucket: "proj-nextjs-static",
        containerRegistry: "us-central1-docker.pkg.dev/proj/nextjs",
        releaseName: RELEASE,
        ...(namespace ? { namespace } : {}),
      }),
    );
  }

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-doctor-test-"));
    writeInfra();
    vi.clearAllMocks();
    composition.value = null;
    vi.mocked(readState).mockResolvedValue(null as never);
    vi.mocked(resolve4).mockResolvedValue([STATIC_IP] as never);
    vi.mocked(resolveCname).mockResolvedValue(["abc123."] as never);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code}`);
    }) as never);
  });

  it("stops before ambient cluster reads when composition target verification fails", async () => {
    composition.value = {
      plan: {
        metadata: { releaseName: RELEASE, namespace: "apps", buildId: "build-1" },
        target: {
          identity: { kind: "unverified", requireExplicitConfirmation: true },
          access: { kind: "kubeconfig-context", context: "production-cluster" },
        },
      },
    };
    vi.mocked(execCapture).mockResolvedValue({
      exitCode: 0,
      stdout: "developer-cluster\n",
      stderr: "",
    } as never);

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      "process.exit:1",
    );

    expect(readState).not.toHaveBeenCalled();
    expect(execCapture).toHaveBeenCalledTimes(1);
    expect(execCapture).toHaveBeenCalledWith(
      "kubectl",
      ["config", "current-context"],
      expect.any(Object),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("classifies builds by EXACT version label — two builds sharing a 12-char prefix", async () => {
    // Regression: the old 12-char normalized-prefix substring match called BOTH of
    // these "current" (deploy's comments record that technique 503'ing production).
    const buildA = "aaaabbbbcccc1111";
    const buildB = "aaaabbbbcccc2222"; // identical first 12 normalized chars
    vi.mocked(readState).mockResolvedValue({ buildId: buildA, previousBuildId: null } as never);
    stubCluster({
      deployments:
        `rel-ssr-${buildA}|2/2|${buildA}\n` +
        `rel-ssr-${buildB}|0/0|${buildB}\n` +
        `rel-legacy|1/1|\n`, // no version label — cannot classify
    });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const out = printed();
    expect(out).toContain(`Pool: ssr-${buildA}: 2/2 ready`);
    expect(out).toContain(`Pool: ssr-${buildB} [old]: 0/0 (pending cleanup)`);
    expect(out).not.toContain(`ssr-${buildB} [previous]`);
    // No version label → explicitly "unknown", never guessed current/old.
    expect(out).toContain(`Pool: legacy [unknown]: 1/1 ready`);
    // The current build WAS found — no "No pool Deployment found" failure.
    expect(out).not.toContain("No pool Deployment found");
  });

  it("endpoint check discovers active Services from the CLUSTER by NAME, ignoring stale local metadata", async () => {
    // Local metadata names pools that do NOT match the deployed release — the cluster
    // is the source of truth. Discovery must be by exact stable NAME (reconstructed
    // from the pool/component label): Helm rewrites the `managed-by:
    // adapter-k8s-active` label the template stamps to `managed-by: Helm` (see
    // rollback.ts), so the old label selector matched nothing at all.
    mkdirSync(path.join(infraDir(), "output"), { recursive: true });
    writeFileSync(
      path.join(infraDir(), "output", "build-metadata.json"),
      JSON.stringify({ pools: ["stale"] }),
    );
    stubCluster({
      // name|component lines: two active Services, one per-build (versioned) Service
      // that must NOT be endpoint-checked, and the routing tier which is excluded.
      services: "rel-ssr|ssr\nrel-api|api\nrel-ssr-buildn|ssr\nrel-routing-service|routing-service",
      endpoints: "true\ntrue",
    });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const out = printed();
    expect(out).toContain("Active Service endpoints: rel-ssr: 2 ready");
    expect(out).toContain("Active Service endpoints: rel-api: 2 ready");
    expect(out).not.toContain("Active Service endpoints: rel-ssr-buildn");
    expect(out).not.toContain("Active Service endpoints: rel-routing-service");
    expect(out).not.toContain("rel-stale");
    expect(out).not.toContain("LOCAL build-metadata.json");
    // The discovery query selects by release name only (NOT the Helm-rewritten
    // adapter-k8s-active label) and is pinned to the default namespace.
    const svcCall = vi
      .mocked(execCapture)
      .mock.calls.find(([cmd, a]) => cmd === "kubectl" && a.includes("svc"))!;
    expect(svcCall[1].join(" ")).not.toContain("adapter-k8s-active");
    expect(svcCall[1].join(" ")).toContain(`-n default`);
    expect(svcCall[1].join(" ")).toContain(`app.kubernetes.io/name=${RELEASE}`);
  });

  it("reports an architecture mismatch after a deploy that failed before committing state", async () => {
    // readState is null here: the first deploy died at the rollout gate. The check must not
    // depend on deploy state, or it is silent in exactly the case it exists for.
    stubCluster({});
    const base = vi.mocked(execCapture).getMockImplementation()!;
    vi.mocked(execCapture).mockImplementation((async (
      cmd: string,
      args: string[],
      options: unknown,
    ) => {
      if (args[1] === "nodes") return { exitCode: 0, stdout: "arm64\narm64\n", stderr: "" };
      if (args[1] === "deployments" && args.join(" ").includes("nodeSelector")) {
        return { exitCode: 0, stdout: "rel-ssr-b1|2|amd64\n", stderr: "" };
      }
      return (base as (...a: unknown[]) => unknown)(cmd, args, options);
    }) as never);

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      "process.exit:1",
    );

    const out = printed();
    expect(out).toContain("Deploy state: No deploys yet");
    expect(out).toContain(
      "FAIL  Node architecture: 1 live Deployment(s) (rel-ssr-b1) are pinned to kubernetes.io/arch=amd64",
    );
    expect(out).toContain("Fix: Rebuild and redeploy for the cluster's architecture");
  });

  it("warns from the local build's platform before anything is deployed", async () => {
    mkdirSync(path.join(infraDir(), "output"), { recursive: true });
    writeFileSync(
      path.join(infraDir(), "output", "build-metadata.json"),
      JSON.stringify({ pools: ["ssr"], targetPlatform: "linux/amd64" }),
    );
    stubCluster({ services: "", endpoints: "true" });
    const base = vi.mocked(execCapture).getMockImplementation()!;
    vi.mocked(execCapture).mockImplementation((async (
      cmd: string,
      args: string[],
      options: unknown,
    ) => {
      if (args[1] === "nodes") return { exitCode: 0, stdout: "arm64\n", stderr: "" };
      return (base as (...a: unknown[]) => unknown)(cmd, args, options);
    }) as never);

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    expect(printed()).toContain(
      "WARN  Node architecture: The local build targets linux/amd64, but no node has that architecture",
    );
  });

  it("endpoint check falls back to local metadata with a printed caveat", async () => {
    mkdirSync(path.join(infraDir(), "output"), { recursive: true });
    writeFileSync(
      path.join(infraDir(), "output", "build-metadata.json"),
      JSON.stringify({ pools: ["ssr"] }),
    );
    stubCluster({ services: "", endpoints: "true" });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const out = printed();
    expect(out).toContain("LOCAL build-metadata.json");
    expect(out).toContain("Active Service endpoints: rel-ssr: 1 ready");
  });

  it("endpoint check falls back to local metadata when only versioned Services exist", async () => {
    // Cluster returns Services, but none matches the stable `<release>-<pool>` name —
    // discovery must not silently check nothing.
    mkdirSync(path.join(infraDir(), "output"), { recursive: true });
    writeFileSync(
      path.join(infraDir(), "output", "build-metadata.json"),
      JSON.stringify({ pools: ["ssr"] }),
    );
    stubCluster({ services: "rel-ssr-buildn|ssr", endpoints: "true" });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const out = printed();
    expect(out).toContain("LOCAL build-metadata.json");
    expect(out).toContain("Active Service endpoints: rel-ssr: 1 ready");
  });

  it("endpoint check FAILs when an active Service has zero ready endpoints", async () => {
    stubCluster({ services: "rel-ssr|ssr", endpoints: "false" });

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      /process\.exit:1/,
    );
    expect(printed()).toContain("0 ready endpoints — selector matches no ready pods");
  });

  it("warns when release HPAs exist but metrics.k8s.io is unavailable", async () => {
    stubCluster({
      hpas: "horizontalpodautoscaler.autoscaling/rel-ssr",
      metricsApi: { exitCode: 1, stderr: "the server could not find the requested resource" },
    });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const out = printed();
    expect(out).toContain("Autoscaling metrics: Release HPAs exist");
    expect(out).toContain("metrics.k8s.io/v1beta1 is unavailable");
    expect(out).toContain("Install Metrics Server or another metrics.k8s.io");
  });

  it("passes the autoscaling check when release HPAs can reach metrics.k8s.io", async () => {
    stubCluster({ hpas: "horizontalpodautoscaler.autoscaling/rel-ssr" });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    expect(printed()).toContain(
      "Autoscaling metrics: metrics.k8s.io/v1beta1 is available for the release's HPAs",
    );
  });

  it("does not require metrics.k8s.io when the release has no HPAs", async () => {
    stubCluster({ hpas: "" });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const calls = vi.mocked(execCapture).mock.calls.map(([, args]) => args);
    expect(calls.some((args) => args.includes("--raw=/apis/metrics.k8s.io/v1beta1"))).toBe(false);
    expect(printed()).not.toContain("Autoscaling metrics");
  });

  it("NEG check finds the Initialized condition BY TYPE (not conditions[0])", async () => {
    stubCluster({ svcneg: `rel-ssr|True\nrel-api|` });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    // The jsonpath must filter by condition type — positional conditions[0] reads
    // whichever condition sorts first.
    const calls = vi.mocked(execCapture).mock.calls.map(([, args]) => args.join(" "));
    expect(calls.some((a) => a.includes("svcneg") && a.includes("@.type=='Initialized'"))).toBe(
      true,
    );
    const out = printed();
    expect(out).toContain("Backend NEG: rel-ssr");
    expect(out).toContain("Initialized=not reported");
  });

  it("per-host DNS/cert checks: A record match, CNAME configured, cert ACTIVE", async () => {
    writeInfra(["app.example.com"]);
    stubCluster({});

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const out = printed();
    expect(out).toContain(`A record: app.example.com -> ${STATIC_IP}`);
    expect(out).toContain("CNAME (cert auth): _acme-challenge.app.example.com. -> abc123.");
    expect(out).toContain("TLS certificate: Active");
  });

  it("per-host A record FAILs when DNS does not resolve", async () => {
    writeInfra(["app.example.com"]);
    vi.mocked(resolve4).mockRejectedValue(new Error("ENOTFOUND") as never);
    stubCluster({});

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      /process\.exit:1/,
    );
    const out = printed();
    expect(out).toContain("A record: Does not resolve");
    expect(out).toContain(`Add DNS: app.example.com A ${STATIC_IP}`);
  });

  it("accepts localhost subdomains without querying authoritative DNS", async () => {
    writeInfra(["lane1.localhost"]);
    vi.mocked(resolve4).mockRejectedValue(new Error("ENOTFOUND") as never);
    stubCluster({});

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    expect(printed()).toContain("A record: lane1.localhost is reserved for loopback");
    expect(resolve4).not.toHaveBeenCalled();
  });

  it("traffic-ext coverage WARNs instead of vacuously passing when FR enumeration fails", async () => {
    // Regression: the old code read .stdout unconditionally — a failed list call
    // produced "covers 2/0 forwarding rules", a PASS that proved nothing.
    stubCluster({ frs: { exitCode: 1, stdout: "" } });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const out = printed();
    expect(out).toContain("could not be enumerated");
    expect(out).not.toContain("covers 2/0");
  });

  it("traffic-ext coverage FAILs when the extension covers fewer FRs than the release owns", async () => {
    stubCluster({
      te: { exitCode: 0, stdout: "gw-fr1" }, // only 1 of 2 covered
      frs: { exitCode: 0, stdout: "gw-fr1\ngw-fr2" },
    });

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      /process\.exit:1/,
    );
    expect(printed()).toContain("covers 1/2 forwarding rules — http:// can bypass middleware");
  });

  it("pod logs: transient error lines WARN, fatal signatures FAIL, all pods checked", async () => {
    stubCluster({
      pods: "rel-ssr-a\nrel-ssr-b",
      logs: "info ok\nError: transient request failure, retried\n",
    });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const out = printed();
    expect(out).toContain("error-level lines in 2/2 pod(s) — likely transient app errors");
    // All pods were queried, not just the first.
    const logCalls = vi
      .mocked(execCapture)
      .mock.calls.filter(([, args]) => args.includes("logs"))
      .map(([, args]) => args);
    expect(logCalls.length).toBe(2);
  });

  it("pod logs: FATAL is a hard FAIL", async () => {
    stubCluster({
      pods: "rel-ssr-a",
      logs: "starting\nFATAL: cannot bind port\n",
    });

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      /process\.exit:1/,
    );
    expect(printed()).toContain("Fatal error in rel-ssr-a");
  });

  it("LB backend health skips OTHER releases' backends (hyphen-bounded match)", async () => {
    // `name~rel` is a substring regex: "otherrel-ssr" also matches. Its health must
    // not be consulted at all — a neighbour's unhealthy backend used to false-FAIL us.
    stubCluster({ bsList: "k8s1-abc-defaul-otherrel-ssr-80-xyz\nk8s1-abc-defaul-rel-ssr-80-xyz" });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const healthCalls = vi
      .mocked(execCapture)
      .mock.calls.filter(([, args]) => args.includes("get-health"))
      .map(([, args]) => args.join(" "));
    expect(healthCalls.length).toBe(1);
    expect(healthCalls[0]).toContain("k8s1-abc-defaul-rel-ssr-80-xyz");
  });

  it("LB health: a build-agnostic (Gateway-managed) backend is treated as current — unhealthy FAILs, never 'old build'", async () => {
    // Gateway-managed pool backend names never embed a build id, so the build
    // attribution can't fire for them. Fail closed: an unhealthy backend that can't be
    // positively attributed to the previous build must FAIL, not be waved through with
    // an "old build (pending cleanup)" label it may not deserve.
    vi.mocked(readState).mockResolvedValue({
      buildId: "buildn",
      previousBuildId: "buildm",
    } as never);
    stubCluster({
      deployments: "rel-ssr-buildn|2/2|buildn\nrel-ssr-buildm|0/0|buildm",
      bsList: "gkegw1-abc-defau-rel-ssr-3000-hash",
      health: JSON.stringify([{ status: { healthStatus: [{ healthState: "UNHEALTHY" }] } }]),
    });

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      /process\.exit:1/,
    );
    const out = printed();
    expect(out).toContain("LB health: rel-ssr-3000-hash: 0/1 healthy");
    expect(out).not.toContain("old build");
  });

  it("LB health: only a backend embedding the PREVIOUS build id gets the lenient pending-cleanup WARN", async () => {
    vi.mocked(readState).mockResolvedValue({
      buildId: "buildn",
      previousBuildId: "buildm",
    } as never);
    stubCluster({
      deployments: "rel-ssr-buildn|2/2|buildn\nrel-ssr-buildm|0/0|buildm",
      bsList: "k8s1-abc-defaul-rel-ssr-buildm-80-xyz",
      health: JSON.stringify([{ status: { healthStatus: [{ healthState: "UNHEALTHY" }] } }]),
    });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    expect(printed()).toContain("0/1 healthy (previous build, pending cleanup)");
  });

  it("pins kubectl resource reads to the default namespace", async () => {
    stubCluster({ deployments: "rel-ssr-buildn|2/2|buildn", pods: "rel-ssr-buildn-a" });

    await runDoctor({ projectDir: tmpDir, releaseName: RELEASE });

    const kubectlCalls = vi
      .mocked(execCapture)
      .mock.calls.filter(([cmd]) => cmd === "kubectl")
      .map(([, args]) => args);
    for (const resource of ["deployments", "gateway", "httproute", "pods", "svcneg", "logs"]) {
      const call = kubectlCalls.find((a) => a.includes(resource));
      expect(call, `kubectl ${resource} call`).toBeDefined();
      expect(call!.join(" "), `kubectl ${resource} pinned to -n default`).toContain("-n default");
    }
  });

  it("includes the configured namespace in kubectl remediation commands", async () => {
    writeInfra([], "apps");
    vi.mocked(readState).mockResolvedValue({ buildId: "buildn", previousBuildId: null } as never);
    stubCluster({
      deployments: "rel-ssr-buildn|0/1|buildn",
      services: "rel-ssr|ssr",
      endpoints: "false",
      pods: "rel-ssr-buildn-a",
      logs: "FATAL startup failed",
    });

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      /process\.exit:1/,
    );

    const out = printed();
    expect(out).toContain("kubectl describe deployment/rel-ssr-buildn -n apps");
    expect(out).toContain("kubectl get svc rel-ssr -n apps");
    expect(out).toContain("kubectl logs rel-ssr-buildn-a -n apps --tail=50");
  });

  it("gives non-GKE advice before the first build when infrastructure.json is absent or has no projectId", async () => {
    // Case 1: no infrastructure.json at all (before first build on README quick-start)
    rmSync(path.join(infraDir(), "infrastructure.json"));
    vi.mocked(execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (args.includes("cluster-info")) return { exitCode: 1, stdout: "", stderr: "unreachable" };
      return { exitCode: 0, stdout: cmd === "kubectl" ? "" : "v1.0.0", stderr: "" };
    }) as never);

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      /process\.exit:1/,
    );
    const outNoInfra = printed();
    expect(outNoInfra).not.toContain("gcloud installed");
    expect(outNoInfra).not.toContain("gcloud container clusters get-credentials");
    expect(outNoInfra).toContain("For an existing Kubernetes cluster");
    expect(outNoInfra).toContain("Configure kubeconfig / KUBECONFIG");
    const gcloudCallsNoInfra = vi
      .mocked(execCapture)
      .mock.calls.filter(([cmd]) => cmd === "gcloud");
    expect(gcloudCallsNoInfra).toHaveLength(0);

    // Case 2: existing-cluster infrastructure.json (no projectId)
    vi.mocked(console.log).mockClear();
    vi.mocked(execCapture).mockClear();
    writeFileSync(
      path.join(infraDir(), "infrastructure.json"),
      JSON.stringify({
        releaseName: RELEASE,
        namespace: "apps",
        containerRegistry: "ghcr.io/example/rel",
      }),
    );
    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      /process\.exit:1/,
    );
    const outGeneric = printed();
    expect(outGeneric).not.toContain("gcloud");
    expect(outGeneric).toContain("Configure kubeconfig / KUBECONFIG");
    const gcloudCallsGeneric = vi
      .mocked(execCapture)
      .mock.calls.filter(([cmd]) => cmd === "gcloud");
    expect(gcloudCallsGeneric).toHaveLength(0);
  });

  it("reports Deploy state only once when state cannot be read (never also 'No deploys yet')", async () => {
    vi.mocked(readState).mockRejectedValue(
      new StateUnavailableError("could not read deploy state — NOT 'no deploys yet'"),
    );
    stubCluster({});

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      /process\.exit:1/,
    );
    const out = printed();
    expect(out.match(/Deploy state:/g)).toHaveLength(1);
    expect(out).toContain("could not read deploy state");
    expect(out).not.toContain("No deploys yet");
  });

  it("fails the adapter.config check when an unsupported extension like adapter.config.mts exists", async () => {
    writeFileSync(path.join(tmpDir, "adapter.config.mts"), "export default {};\n");
    stubCluster({});

    await expect(runDoctor({ projectDir: tmpDir, releaseName: RELEASE })).rejects.toThrow(
      /process\.exit:1/,
    );
    const out = printed();
    expect(out).toContain("Unsupported config extension: adapter.config.mts");
    expect(out).toContain("Rename to adapter.config.mjs, adapter.config.ts, or adapter.config.js");
  });
});
