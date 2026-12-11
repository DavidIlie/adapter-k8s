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
vi.mock("node:dns/promises", () => ({ resolve4: vi.fn(), resolveCname: vi.fn() }));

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
  nodes?: string;
  nodeArchDeployments?: string;
}

function stubCluster(data: ClusterData): void {
  vi.mocked(execCapture).mockImplementation((async (cmd: string, args: string[]) => {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    const joined = args.join(" ");
    const has = (s: string) => joined.includes(s);
    if (args[1] === "nodes" && data.nodes !== undefined) return ok(data.nodes);
    if (
      args[1] === "deployments" &&
      has("nodeSelector") &&
      data.nodeArchDeployments !== undefined
    ) {
      return ok(data.nodeArchDeployments);
    }
    if (
      args.includes("get-credentials") ||
      args.includes("cluster-info") ||
      args.includes("buckets") ||
      args.includes("repositories")
    ) {
      return ok();
    }
    if (args.includes("print-access-token")) return ok("token");
    if (args.includes("--raw=/apis/metrics.k8s.io/v1beta1")) {
      return {
        exitCode: data.metricsApi?.exitCode ?? 0,
        stdout: data.metricsApi?.stdout ?? '{"kind":"APIResourceList"}',
        stderr: data.metricsApi?.stderr ?? "",
      };
    }
    if (args.includes("hpa")) return ok(data.hpas ?? "");
    if (args.includes("get-health")) return ok(data.health ?? "[]");
    if (args.includes("deployments")) return ok(data.deployments ?? "");
    if (args.includes("endpointslice")) return ok(data.endpoints ?? "");
    if (args.includes("pods")) return ok(data.pods ?? "");
    if (args.includes("logs")) return ok(data.logs ?? "");
    if (args.includes("svcneg")) return ok(data.svcneg ?? "");
    if (args.includes("lb-traffic-extensions")) {
      return {
        exitCode: data.te?.exitCode ?? 0,
        stdout: data.te?.stdout ?? "gw-fr1;gw-fr2",
        stderr: "",
      };
    }
    if (args.includes("forwarding-rules")) {
      return {
        exitCode: data.frs?.exitCode ?? 0,
        stdout: data.frs?.stdout ?? "gw-fr1\ngw-fr2",
        stderr: "",
      };
    }
    if (args.includes("backend-services") && args.includes("list")) return ok(data.bsList ?? "");
    if (has("value(loadBalancingScheme)")) return ok("EXTERNAL_MANAGED");
    if (has("value(backends)")) return ok("neg-group");
    if (args.includes("health-checks")) return ok("HTTP");
    if (args.includes("certificates")) return ok("ACTIVE");
    if (args.includes("dns-authorizations")) {
      return ok(data.dnsAuth ?? "_acme-challenge.app.example.com.\tCNAME\tabc123.");
    }
    if (args.includes("gateway") && has("addresses[0]")) return ok(STATIC_IP);
    if (args.includes("gateway") && has("Accepted')]")) return ok("True");
    if (args.includes("gateway")) return ok("");
    if (args.includes("httproute")) return ok("True");
    if (args.includes("addresses")) return ok(STATIC_IP);
    if (args.includes("svc")) return ok(data.services ?? "");
    return ok(cmd === "kubectl" ? "" : "v1.0.0");
  }) as never);
}

function printed(): string {
  return (
    vi
      .mocked(console.log)
      .mock.calls.map((c) => String(c[0]))
      .join("\n")
      // oxlint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;]*m/g, "")
  );
}

describe("checkNodeArchitecture", () => {
  const cluster = (nodes: string | null, deployments: string | null = "") =>
    vi.mocked(execCapture).mockImplementation((async (_cmd: string, args: string[]) => {
      const body = args[1] === "nodes" ? nodes : args[1] === "deployments" ? deployments : "";
      return body === null
        ? { exitCode: 1, stdout: "", stderr: "forbidden" }
        : { exitCode: 0, stdout: body, stderr: "" };
    }) as never);
  const check = (options: { servingPlatform?: string; localBuildPlatform?: string } = {}) =>
    checkNodeArchitecture({ releaseName: "rel", namespace: "apps", ...options });

  it("fails on mismatched live Deployments (first deploy or changed arch) and ignores scaled-to-zero builds", async () => {
    cluster("arm64\narm64\narm64\n", "rel-web-b1|2|amd64\nrel-routing-service|2|amd64\n");
    const firstDeploy = await check();
    expect(firstDeploy).toHaveLength(1);
    expect(firstDeploy[0]).toMatchObject({ name: "Node architecture", status: "fail" });
    expect(firstDeploy[0]!.message).toContain(
      "2 live Deployment(s) (rel-web-b1, rel-routing-service)",
    );
    expect(firstDeploy[0]!.message).toContain("kubernetes.io/arch=amd64");
    expect(firstDeploy[0]!.message).toContain("nodes: 3 arm64");
    expect(firstDeploy[0]!.fix).toContain("ADAPTER_K8S_TARGET_PLATFORM=linux/arm64");
    const listing = vi.mocked(execCapture).mock.calls.find(([, a]) => a[1] === "deployments")!;
    expect(listing[1]).toEqual(
      expect.arrayContaining(["-n", "apps", "app.kubernetes.io/name=rel"]),
    );

    cluster("arm64\narm64\n", "rel-web-old|2|arm64\nrel-web-new|2|amd64\n");
    const changed = await check({ servingPlatform: "linux/arm64" });
    expect(changed[0]!.status).toBe("fail");
    expect(changed[0]!.message).toContain("1 live Deployment(s) (rel-web-new)");

    cluster("arm64\n", "rel-web-old|0|amd64\nrel-web-new|2|arm64\n");
    expect(await check({ servingPlatform: "linux/arm64" })).toEqual([
      expect.objectContaining({ status: "pass" }),
    ]);
  });

  it("falls back to servingPlatform when Deployments are unreadable and warns on unschedulable local builds without duplicating live failures", async () => {
    cluster("arm64\n", null);
    const fallback = await check({ servingPlatform: "linux/amd64" });
    expect(fallback[0]).toMatchObject({ status: "fail" });
    expect(fallback[0]!.message).toContain(
      "The serving build is pinned to kubernetes.io/arch=amd64",
    );

    cluster("arm64\narm64\n", "");
    const localWarn = await check({ localBuildPlatform: "linux/amd64" });
    expect(localWarn).toEqual([expect.objectContaining({ status: "warn" })]);
    expect(localWarn[0]!.message).toContain("The local build targets linux/amd64");
    expect(localWarn[0]!.fix).toContain("ADAPTER_K8S_TARGET_PLATFORM=linux/arm64");

    cluster("arm64\n", "rel-web-b1|2|amd64\n");
    expect(await check({ localBuildPlatform: "linux/amd64" })).toHaveLength(1);
  });

  it("passes on mixed clusters when workloads fit, and returns empty when nodes or architectures are unknown/malformed", async () => {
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

    for (const [nodes, deps, opts] of [
      [null, "rel-web-b1|2|amd64\n", { servingPlatform: "linux/amd64" }],
      ["", "rel-web-b1|2|amd64\n", { servingPlatform: "linux/amd64" }],
      ["arm64\n", "", {}],
      ["arm64\n", "", { servingPlatform: "windows/amd64" }],
      ["arm64\n", "rel-web-b1|2|\u001b[31mamd64\nrel-web-b2|2|\n", {}],
    ] as const) {
      cluster(nodes, deps);
      expect(await check(opts)).toEqual([]);
    }
    vi.mocked(execCapture).mockRejectedValue(new Error("spawn kubectl ENOENT"));
    expect(await check({ servingPlatform: "linux/arm64" })).toEqual([]);
  });
});

describe("runDoctor", () => {
  let tmpDir: string;
  const infraDir = () => path.join(tmpDir, ".k8s-adapter");
  const run = () => runDoctor({ projectDir: tmpDir, releaseName: RELEASE });
  const expectFail = async () => {
    vi.mocked(console.log).mockClear();
    await expect(run()).rejects.toThrow("process.exit:1");
    return printed();
  };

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

  function writeBuildMetadata(meta: Record<string, unknown>): void {
    mkdirSync(path.join(infraDir(), "output"), { recursive: true });
    writeFileSync(path.join(infraDir(), "output", "build-metadata.json"), JSON.stringify(meta));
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

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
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

    await expectFail();
    expect(readState).not.toHaveBeenCalled();
    expect(execCapture).toHaveBeenCalledTimes(1);
    expect(execCapture).toHaveBeenCalledWith(
      "kubectl",
      ["config", "current-context"],
      expect.any(Object),
    );
  });

  it("classifies builds by EXACT version label — two builds sharing a 12-char prefix", async () => {
    const buildA = "aaaabbbbcccc1111";
    const buildB = "aaaabbbbcccc2222";
    vi.mocked(readState).mockResolvedValue({ buildId: buildA, previousBuildId: null } as never);
    stubCluster({
      deployments: `rel-ssr-${buildA}|2/2|${buildA}\nrel-ssr-${buildB}|0/0|${buildB}\nrel-legacy|1/1|\n`,
    });

    await run();
    const out = printed();
    expect(out).toContain(`Pool: ssr-${buildA}: 2/2 ready`);
    expect(out).toContain(`Pool: ssr-${buildB} [old]: 0/0 (pending cleanup)`);
    expect(out).not.toContain(`ssr-${buildB} [previous]`);
    expect(out).toContain("Pool: legacy [unknown]: 1/1 ready");
    expect(out).not.toContain("No pool Deployment found");
  });

  it("discovers active Services from the cluster by stable name (ignoring stale local metadata) and fails on zero ready endpoints", async () => {
    writeBuildMetadata({ pools: ["stale"] });
    stubCluster({
      services: "rel-ssr|ssr\nrel-api|api\nrel-ssr-buildn|ssr\nrel-routing-service|routing-service",
      endpoints: "true\ntrue",
    });

    await run();
    const out = printed();
    expect(out).toContain("Active Service endpoints: rel-ssr: 2 ready");
    expect(out).toContain("Active Service endpoints: rel-api: 2 ready");
    expect(out).not.toContain("Active Service endpoints: rel-ssr-buildn");
    expect(out).not.toContain("Active Service endpoints: rel-routing-service");
    expect(out).not.toContain("rel-stale");
    expect(out).not.toContain("LOCAL build-metadata.json");
    const svcCall = vi
      .mocked(execCapture)
      .mock.calls.find(([c, a]) => c === "kubectl" && a.includes("svc"))!;
    expect(svcCall[1].join(" ")).not.toContain("adapter-k8s-active");
    expect(svcCall[1].join(" ")).toContain("-n default");
    expect(svcCall[1].join(" ")).toContain(`app.kubernetes.io/name=${RELEASE}`);

    stubCluster({ services: "rel-ssr|ssr", endpoints: "false" });
    expect(await expectFail()).toContain("0 ready endpoints — selector matches no ready pods");
  });

  it("falls back to local build-metadata.json when no stable active Services exist in the cluster", async () => {
    writeBuildMetadata({ pools: ["ssr"] });
    for (const services of ["", "rel-ssr-buildn|ssr"]) {
      vi.mocked(console.log).mockClear();
      stubCluster({ services, endpoints: "true" });
      await run();
      const out = printed();
      expect(out).toContain("LOCAL build-metadata.json");
      expect(out).toContain("Active Service endpoints: rel-ssr: 1 ready");
    }
  });

  it("wires node architecture checks for both live mismatches (fail) and pre-deploy local builds (warn)", async () => {
    stubCluster({ nodes: "arm64\narm64\n", nodeArchDeployments: "rel-ssr-b1|2|amd64\n" });
    const failOut = await expectFail();
    expect(failOut).toContain("Deploy state: No deploys yet");
    expect(failOut).toContain(
      "FAIL  Node architecture: 1 live Deployment(s) (rel-ssr-b1) are pinned to kubernetes.io/arch=amd64",
    );

    vi.mocked(console.log).mockClear();
    writeBuildMetadata({ pools: ["ssr"], targetPlatform: "linux/amd64" });
    stubCluster({ services: "", endpoints: "true", nodes: "arm64\n", nodeArchDeployments: "" });
    await run();
    expect(printed()).toContain(
      "WARN  Node architecture: The local build targets linux/amd64, but no node has that architecture",
    );
  });

  it("checks metrics.k8s.io only when release HPAs exist (pass when available, warn when missing)", async () => {
    stubCluster({ hpas: "" });
    await run();
    expect(
      vi
        .mocked(execCapture)
        .mock.calls.some(([, a]) => a.includes("--raw=/apis/metrics.k8s.io/v1beta1")),
    ).toBe(false);
    expect(printed()).not.toContain("Autoscaling metrics");

    vi.mocked(console.log).mockClear();
    stubCluster({ hpas: "horizontalpodautoscaler.autoscaling/rel-ssr" });
    await run();
    expect(printed()).toContain(
      "Autoscaling metrics: metrics.k8s.io/v1beta1 is available for the release's HPAs",
    );

    vi.mocked(console.log).mockClear();
    stubCluster({
      hpas: "horizontalpodautoscaler.autoscaling/rel-ssr",
      metricsApi: { exitCode: 1, stderr: "the server could not find the requested resource" },
    });
    await run();
    expect(printed()).toContain("metrics.k8s.io/v1beta1 is unavailable");
  });

  it("NEG check filters the Initialized condition by type (not positional conditions[0])", async () => {
    stubCluster({ svcneg: "rel-ssr|True\nrel-api|" });
    await run();
    expect(
      vi
        .mocked(execCapture)
        .mock.calls.some(
          ([, args]) =>
            args.join(" ").includes("svcneg") && args.join(" ").includes("@.type=='Initialized'"),
        ),
    ).toBe(true);
    expect(printed()).toContain("Backend NEG: rel-ssr");
    expect(printed()).toContain("Initialized=not reported");
  });

  it("validates per-host DNS/cert checks, skips authoritative DNS for localhost, and fails when A record is missing", async () => {
    writeInfra(["app.example.com"]);
    stubCluster({});
    await run();
    const okOut = printed();
    expect(okOut).toContain(`A record: app.example.com -> ${STATIC_IP}`);
    expect(okOut).toContain("CNAME (cert auth): _acme-challenge.app.example.com. -> abc123.");
    expect(okOut).toContain("TLS certificate: Active");

    vi.mocked(console.log).mockClear();
    vi.mocked(resolve4).mockClear();
    writeInfra(["lane1.localhost"]);
    vi.mocked(resolve4).mockRejectedValue(new Error("ENOTFOUND") as never);
    await run();
    expect(printed()).toContain("A record: lane1.localhost is reserved for loopback");
    expect(resolve4).not.toHaveBeenCalled();

    writeInfra(["app.example.com"]);
    const failOut = await expectFail();
    expect(failOut).toContain("A record: Does not resolve");
    expect(failOut).toContain(`Add DNS: app.example.com A ${STATIC_IP}`);
  });

  it("traffic-ext coverage WARNs on FR enumeration failure and FAILs when fewer FRs are covered", async () => {
    stubCluster({ frs: { exitCode: 1, stdout: "" } });
    await run();
    expect(printed()).toContain("could not be enumerated");
    expect(printed()).not.toContain("covers 2/0");

    stubCluster({
      te: { exitCode: 0, stdout: "gw-fr1" },
      frs: { exitCode: 0, stdout: "gw-fr1\ngw-fr2" },
    });
    expect(await expectFail()).toContain(
      "covers 1/2 forwarding rules — http:// can bypass middleware",
    );
  });

  it("pod logs: queries every pod, WARNs on transient errors, and FAILs on FATAL signatures", async () => {
    stubCluster({
      pods: "rel-ssr-a\nrel-ssr-b",
      logs: "info ok\nError: transient request failure, retried\n",
    });
    await run();
    expect(printed()).toContain("error-level lines in 2/2 pod(s) — likely transient app errors");
    expect(vi.mocked(execCapture).mock.calls.filter(([, a]) => a.includes("logs"))).toHaveLength(2);

    stubCluster({ pods: "rel-ssr-a", logs: "starting\nFATAL: cannot bind port\n" });
    expect(await expectFail()).toContain("Fatal error in rel-ssr-a");
  });

  it("LB health: hyphen-bounds release matching, WARNs only on previous-build backends, and FAILs on build-agnostic unhealthy backends", async () => {
    stubCluster({ bsList: "k8s1-abc-defaul-otherrel-ssr-80-xyz\nk8s1-abc-defaul-rel-ssr-80-xyz" });
    await run();
    const healthCalls = vi
      .mocked(execCapture)
      .mock.calls.filter(([, a]) => a.includes("get-health"))
      .map(([, a]) => a.join(" "));
    expect(healthCalls).toEqual([expect.stringContaining("k8s1-abc-defaul-rel-ssr-80-xyz")]);

    vi.mocked(console.log).mockClear();
    vi.mocked(readState).mockResolvedValue({
      buildId: "buildn",
      previousBuildId: "buildm",
    } as never);
    const unhealthy = JSON.stringify([
      { status: { healthStatus: [{ healthState: "UNHEALTHY" }] } },
    ]);
    stubCluster({
      deployments: "rel-ssr-buildn|2/2|buildn\nrel-ssr-buildm|0/0|buildm",
      bsList: "k8s1-abc-defaul-rel-ssr-buildm-80-xyz",
      health: unhealthy,
    });
    await run();
    expect(printed()).toContain("0/1 healthy (previous build, pending cleanup)");

    stubCluster({
      deployments: "rel-ssr-buildn|2/2|buildn\nrel-ssr-buildm|0/0|buildm",
      bsList: "gkegw1-abc-defau-rel-ssr-3000-hash",
      health: unhealthy,
    });
    const out = await expectFail();
    expect(out).toContain("LB health: rel-ssr-3000-hash: 0/1 healthy");
    expect(out).not.toContain("old build");
  });

  it("pins kubectl reads to the default namespace and uses configured namespace in remediation commands", async () => {
    stubCluster({ deployments: "rel-ssr-buildn|2/2|buildn", pods: "rel-ssr-buildn-a" });
    await run();

    const kubectlCalls = vi
      .mocked(execCapture)
      .mock.calls.filter(([cmd]) => cmd === "kubectl")
      .map(([, args]) => args);
    for (const resource of ["deployments", "gateway", "httproute", "pods", "svcneg", "logs"]) {
      const call = kubectlCalls.find((a) => a.includes(resource));
      expect(call, `kubectl ${resource}`).toBeDefined();
      expect(call!.join(" ")).toContain("-n default");
    }

    writeInfra([], "apps");
    vi.mocked(readState).mockResolvedValue({ buildId: "buildn", previousBuildId: null } as never);
    stubCluster({
      deployments: "rel-ssr-buildn|0/1|buildn",
      services: "rel-ssr|ssr",
      endpoints: "false",
      pods: "rel-ssr-buildn-a",
      logs: "FATAL startup failed",
    });
    const out = await expectFail();
    expect(out).toContain("kubectl describe deployment/rel-ssr-buildn -n apps");
    expect(out).toContain("kubectl get svc rel-ssr -n apps");
    expect(out).toContain("kubectl logs rel-ssr-buildn-a -n apps --tail=50");
  });

  it("gives non-GKE advice without calling gcloud when infrastructure.json is absent or has no projectId", async () => {
    rmSync(path.join(infraDir(), "infrastructure.json"));
    vi.mocked(execCapture).mockImplementation((async (cmd: string, args: string[]) =>
      args.includes("cluster-info")
        ? { exitCode: 1, stdout: "", stderr: "unreachable" }
        : { exitCode: 0, stdout: cmd === "kubectl" ? "" : "v1.0.0", stderr: "" }) as never);

    const outNoInfra = await expectFail();
    expect(outNoInfra).not.toContain("gcloud");
    expect(outNoInfra).toContain("Configure kubeconfig / KUBECONFIG");
    expect(vi.mocked(execCapture).mock.calls.filter(([c]) => c === "gcloud")).toHaveLength(0);

    vi.mocked(execCapture).mockClear();
    writeFileSync(
      path.join(infraDir(), "infrastructure.json"),
      JSON.stringify({
        releaseName: RELEASE,
        namespace: "apps",
        containerRegistry: "ghcr.io/example/rel",
      }),
    );
    expect(await expectFail()).not.toContain("gcloud");
    expect(vi.mocked(execCapture).mock.calls.filter(([c]) => c === "gcloud")).toHaveLength(0);
  });

  it("reports unreadable Deploy state once (never also 'No deploys yet') and rejects unsupported adapter.config extensions", async () => {
    vi.mocked(readState).mockRejectedValueOnce(
      new StateUnavailableError("could not read deploy state — NOT 'no deploys yet'"),
    );
    stubCluster({});
    const stateOut = await expectFail();
    expect(stateOut.match(/Deploy state:/g)).toHaveLength(1);
    expect(stateOut).toContain("could not read deploy state");
    expect(stateOut).not.toContain("No deploys yet");

    vi.mocked(readState).mockResolvedValue(null as never);
    writeFileSync(path.join(tmpDir, "adapter.config.mts"), "export default {};\n");
    const extOut = await expectFail();
    expect(extOut).toContain("Unsupported config extension: adapter.config.mts");
    expect(extOut).toContain(
      "Rename to adapter.config.mjs, adapter.config.ts, or adapter.config.js",
    );
  });
});
