// tests/cli/deploy.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/cli/exec.js");

import * as exec from "../../src/cli/exec.js";
import {
  buildHelmUpgradeArgs,
  buildHelmRouteRefreshTemplateArgs,
  discoverClusterPodCidr,
  discoverClusterNodeCidrs,
  discoverNodeCidrsFromCluster,
  discoverPodCidrsFromCluster,
  discoverServingBuildId,
  detectHelmUpgradeMode,
  ensureValkeySecretHelmOwnership,
} from "../../src/cli/deploy.js";

const BASE_UPGRADE = {
  releaseName: "my-app",
  chartPath: ".k8s-adapter/output/chart",
  buildId: "abc123",
  registry: "us-central1-docker.pkg.dev/my-project/nextjs",
  previousBuildId: null as string | null,
};

const execResult = (stdout = "", exitCode = 0, stderr = "") => ({ exitCode, stdout, stderr });

describe("buildHelmUpgradeArgs", () => {
  it("generates server-side upgrade args, pins namespace, and types null/bool values as strings", () => {
    const args = buildHelmUpgradeArgs({
      ...BASE_UPGRADE,
      buildId: "null",
      defaultPool: "true",
      namespace: "apps",
    });
    const joined = args.join(" ");

    expect(args).toEqual(
      expect.arrayContaining([
        "upgrade",
        "--install",
        "my-app",
        ".k8s-adapter/output/chart",
        "--server-side=true",
        "--force-conflicts",
      ]),
    );
    expect(args).not.toContain("--take-ownership");
    expect(joined).toContain("--namespace apps --create-namespace");
    expect(joined).toContain("--set-string global.image.tag=null");
    expect(joined).toContain("--set-string build.id=null");
    expect(joined).toContain("--set-string activeBuildId=null");
    expect(joined).toContain("--set-string activeDefaultPool=true");
  });

  it("omits Helm 4-only flags and any release-wide ownership bypass in client-side mode", () => {
    const args = buildHelmUpgradeArgs({ ...BASE_UPGRADE, helmUpgradeMode: "client-side" });
    expect(args).not.toContain("--take-ownership");
    expect(args).not.toContain("--server-side=true");
    expect(args).not.toContain("--force-conflicts");
  });

  it("keeps traffic on the sanitized previousBuildId and outgoing defaultPool until cutover", () => {
    const joined = buildHelmUpgradeArgs({
      ...BASE_UPGRADE,
      buildId: "new-build",
      previousBuildId: "123old",
      defaultPool: "api",
      previousDefaultPool: "ssr",
    }).join(" ");

    expect(joined).toContain("--set-string activeBuildId=b-123old");
    expect(joined).toContain("--set-string previousBuildId=b-123old");
    expect(joined).toContain("activeDefaultPool=ssr");
    expect(joined).not.toContain("activeDefaultPool=api");
  });

  it("passes establishedPools via --set-json, handles retainedFallbackPool, and rejects unsafe pool names", () => {
    const upgradeBase = { ...BASE_UPGRADE, buildId: "new-build", previousBuildId: "old-build" };
    const args = buildHelmUpgradeArgs({
      ...upgradeBase,
      defaultPool: "web",
      previousDefaultPool: "web",
      establishedPools: ["web", "true", "123"],
    });
    const jsonIdx = args.indexOf("--set-json");
    expect(jsonIdx).toBeGreaterThan(-1);
    expect(args[jsonIdx + 1]).toBe('establishedPools=["web","true","123"]');
    expect(args.join(" ")).toContain("--set-string retainedFallbackPool=");

    expect(
      buildHelmUpgradeArgs({
        ...upgradeBase,
        establishedPools: ["oldpool"],
        retainedFallbackPool: "oldpool",
      }).join(" "),
    ).toContain("--set-string retainedFallbackPool=oldpool");

    expect(() =>
      buildHelmUpgradeArgs({ ...upgradeBase, establishedPools: ["web", "bad,pool"] }),
    ).toThrow(/Invalid pool name/);
    expect(() =>
      buildHelmUpgradeArgs({
        ...upgradeBase,
        establishedPools: ["oldpool"],
        retainedFallbackPool: "bad,pool",
      }),
    ).toThrow(/Invalid pool name/);
  });

  it("builds post-cutover HTTPRoute refresh helm template args with all pools established", () => {
    const args = buildHelmRouteRefreshTemplateArgs({
      releaseName: "my-app",
      chartPath: ".k8s-adapter/output/chart",
      buildId: "123new",
      defaultPool: "api",
      establishedPools: ["web", "api"],
      namespace: "apps",
    });
    const joined = args.join(" ");

    expect(args).toEqual(
      expect.arrayContaining([
        "template",
        "--show-only",
        "templates/http-route.yaml",
        "--namespace",
        "apps",
      ]),
    );
    expect(joined).toContain("--set-string activeBuildId=b-123new");
    expect(joined).toContain("--set-string activeDefaultPool=api");
    expect(joined).toContain('--set-json establishedPools=["web","api"]');
    expect(joined).toContain("--set-string retainedFallbackPool=");
    expect(joined).toContain("--set global.networkPolicy.strict=false");
  });

  it("rejects helm --set injection payloads in buildId, previousBuildId, and registry (H2)", () => {
    for (const buildId of ["abc,evil=1", 'abc"evil', "abc'evil", "abc\\evil", "abc{evil}"]) {
      expect(() => buildHelmUpgradeArgs({ ...BASE_UPGRADE, buildId })).toThrow(/Invalid buildId/);
    }
    for (const previousBuildId of ["abc,injected", "123/old"]) {
      expect(() => buildHelmUpgradeArgs({ ...BASE_UPGRADE, previousBuildId })).toThrow(
        /Invalid buildId/,
      );
    }
    for (const registry of [
      "us-central1-docker.pkg.dev/my-project/nextjs:tag",
      "https://registry.example.com",
    ]) {
      expect(() => buildHelmUpgradeArgs({ ...BASE_UPGRADE, registry })).toThrow(
        /Invalid image registry/,
      );
    }
  });

  it("S22: passes NetworkPolicy pod/node CIDRs with strict enabled, or disables strict when omitted", () => {
    const withCidrs = buildHelmUpgradeArgs({
      ...BASE_UPGRADE,
      podCidrs: "10.4.0.0/14",
      nodeCidrs: "10.128.0.0/20",
    });
    expect(withCidrs).toContain("global.networkPolicy.podCidrs={10.4.0.0/14}");
    expect(withCidrs).toContain("global.networkPolicy.nodeCidrs={10.128.0.0/20}");
    expect(withCidrs.join(" ")).not.toContain("networkPolicy.strict=false");

    const optedOut = buildHelmUpgradeArgs({ ...BASE_UPGRADE, podCidrs: null, nodeCidrs: null });
    expect(optedOut).toContain("global.networkPolicy.strict=false");
    expect(optedOut.join(" ")).not.toContain("networkPolicy.podCidrs");
    expect(optedOut.join(" ")).not.toContain("networkPolicy.nodeCidrs");
    expect(buildHelmUpgradeArgs(BASE_UPGRADE).join(" ")).not.toContain("networkPolicy.podCidrs");
  });

  it("handles poolHealthCheckPath override, omits it by default, and rejects YAML injection", () => {
    expect(buildHelmUpgradeArgs(BASE_UPGRADE).join(" ")).not.toContain("poolHealthCheckPath");
    expect(
      buildHelmUpgradeArgs({ ...BASE_UPGRADE, previousBuildId: "b1" }).join(" "),
    ).not.toContain("poolHealthCheckPath");
    expect(
      buildHelmUpgradeArgs({
        ...BASE_UPGRADE,
        previousBuildId: "b1",
        poolHealthCheckPath: "/healthz",
      }),
    ).toContain("poolHealthCheckPath=/healthz");
    expect(() =>
      buildHelmUpgradeArgs({
        ...BASE_UPGRADE,
        previousBuildId: "b1",
        poolHealthCheckPath: '/readyz"\n      injected: yes',
      }),
    ).toThrow();
  });
});

describe("detectHelmUpgradeMode", () => {
  const CREATE_NS = "      --create-namespace    if --install is set, create the release namespace";

  beforeEach(() => vi.clearAllMocks());

  it("selects server-side only when both Cobra option rows are present, else client-side", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce(
      execResult(
        `${CREATE_NS}\n` +
          `      --force-conflicts    force server-side apply conflicts\n` +
          `      --server-side string    must be true, false, or auto\n`,
      ),
    );
    await expect(detectHelmUpgradeMode()).resolves.toBe("server-side");

    for (const stdout of [
      `${CREATE_NS}\nThis downstream build does not support --server-side or --force-conflicts.\n`,
      `${CREATE_NS}\n      --server-side string    must be true, false, or auto\n`,
      `${CREATE_NS}\n      --force-conflicts    force server-side apply conflicts\n`,
    ]) {
      vi.mocked(exec.execCapture).mockResolvedValueOnce(execResult(stdout));
      await expect(detectHelmUpgradeMode()).resolves.toBe("client-side");
    }
  });

  it("rejects Helm below the --create-namespace floor and surfaces probe failures cleanly", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce(
      execResult("Usage: helm upgrade [RELEASE] [CHART]"),
    );
    await expect(detectHelmUpgradeMode()).rejects.toThrow(/Helm 3\.2 or newer/);

    vi.mocked(exec.execCapture).mockResolvedValueOnce(
      execResult("", 2, "\u001b[31munknown command\u001b[0m"),
    );
    const err = await detectHelmUpgradeMode().catch((e: Error) => e);
    expect(err.message).toContain("helm upgrade --help exited 2:");
    expect(err.message).toContain("unknown command");
    expect(err.message).not.toContain("\u001b");

    vi.mocked(exec.execCapture).mockRejectedValueOnce(new Error("spawn helm ENOENT"));
    await expect(detectHelmUpgradeMode()).rejects.toThrow(/spawn helm ENOENT.*Helm 3\.2/s);
  });
});

describe("ensureValkeySecretHelmOwnership", () => {
  const row = (fields: [string, string, string, string, string, string, string, string]) =>
    execResult(fields.join("|"));

  beforeEach(() => vi.clearAllMocks());

  it("atomically adopts an unowned legacy adapter Valkey Secret in default or configured namespace", async () => {
    for (const [nsArg, expectedNs] of [
      [undefined, "default"],
      ["prod", "prod"],
    ] as const) {
      vi.clearAllMocks();
      vi.mocked(exec.execCapture)
        .mockResolvedValueOnce(
          row(["rel-valkey", "Opaque", "rel", "valkey-secret", "", "", "", "123"]),
        )
        .mockResolvedValueOnce(execResult("secret/rel-valkey patched"));

      await expect(ensureValkeySecretHelmOwnership("rel", nsArg)).resolves.toBe("adopted");

      const calls = vi.mocked(exec.execCapture).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0]).toEqual([
        "kubectl",
        expect.arrayContaining(["get", "secret", "rel-valkey", "--ignore-not-found"]),
        { timeoutMs: exec.EXEC_TIMEOUTS.kubectl },
      ]);
      if (nsArg) {
        for (const [, args] of calls) expect(args).toEqual(expect.arrayContaining(["-n", nsArg]));
      }
      const patchArgs = calls[1]![1];
      expect(patchArgs).toEqual(
        expect.arrayContaining(["patch", "secret", "rel-valkey", "--type=merge", "-p"]),
      );
      expect(JSON.parse(patchArgs[patchArgs.indexOf("-p") + 1]!).metadata).toEqual({
        resourceVersion: "123",
        labels: { "app.kubernetes.io/managed-by": "Helm" },
        annotations: {
          "meta.helm.sh/release-name": "rel",
          "meta.helm.sh/release-namespace": expectedNs,
        },
      });
    }
  });

  it("no-ops without patching when the Secret is already owned or absent", async () => {
    vi.mocked(exec.execCapture)
      .mockResolvedValueOnce(
        row(["rel-valkey", "Opaque", "rel", "valkey-secret", "Helm", "rel", "default", "123"]),
      )
      .mockResolvedValueOnce(execResult(""));

    await expect(ensureValkeySecretHelmOwnership("rel")).resolves.toBe("owned");
    await expect(ensureValkeySecretHelmOwnership("rel")).resolves.toBe("absent");
    expect(vi.mocked(exec.execCapture)).toHaveBeenCalledTimes(2);
  });

  it("refuses to adopt foreign-owned, non-cache, partially-owned, or unversioned Secrets", async () => {
    const rejected: Array<
      [[string, string, string, string, string, string, string, string], RegExp]
    > = [
      [
        [
          "rel-valkey",
          "Opaque",
          "foreign-app",
          "database-credentials",
          "Helm",
          "foreign-release",
          "default",
          "123",
        ],
        /foreign or incomplete ownership metadata/,
      ],
      [
        ["rel-valkey", "Opaque", "rel", "database-credentials", "", "", "", "123"],
        /is not the adapter's legacy Valkey Secret/,
      ],
      [
        ["rel-valkey", "Opaque", "rel", "valkey-secret", "Helm", "", "", "123"],
        /foreign or incomplete ownership metadata/,
      ],
      [
        ["rel-valkey", "Opaque", "rel", "valkey-secret", "", "", "", ""],
        /no resourceVersion.*optimistic-concurrency/s,
      ],
    ];

    for (const [fields, pattern] of rejected) {
      vi.clearAllMocks();
      vi.mocked(exec.execCapture).mockResolvedValueOnce(row(fields));
      await expect(ensureValkeySecretHelmOwnership("rel")).rejects.toThrow(pattern);
      expect(vi.mocked(exec.execCapture)).toHaveBeenCalledOnce();
    }
  });

  it("aborts when reading or patching the Secret fails", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce(execResult("", 1, "secrets is forbidden"));
    await expect(ensureValkeySecretHelmOwnership("rel")).rejects.toThrow(
      /Could not inspect cache Secret.*secrets is forbidden/s,
    );

    vi.mocked(exec.execCapture)
      .mockResolvedValueOnce(
        row(["rel-valkey", "Opaque", "rel", "valkey-secret", "", "", "", "123"]),
      )
      .mockResolvedValueOnce(execResult("", 1, "forbidden"));
    await expect(ensureValkeySecretHelmOwnership("rel")).rejects.toThrow(
      /Could not attach Helm ownership.*forbidden/s,
    );
  });
});

describe("NetworkPolicy CIDR discovery", () => {
  const OPTS = { clusterName: "my-app-cluster", region: "us-central1", projectId: "proj-12345" };

  beforeEach(() => vi.mocked(exec.execCapture).mockReset());

  it("discoverClusterPodCidr returns discovered CIDR, fails closed on errors/bad output, and respects opt-out", async () => {
    vi.mocked(exec.execCapture)
      .mockResolvedValueOnce(execResult("10.4.0.0/14\n"))
      .mockResolvedValueOnce(execResult("", 1, "forbidden"))
      .mockResolvedValueOnce(execResult("\n"))
      .mockResolvedValueOnce(execResult("10.4.0.0/14\nSET LEGACY\n"))
      .mockResolvedValueOnce(execResult("", 1, "forbidden"));

    await expect(discoverClusterPodCidr(OPTS)).resolves.toBe("10.4.0.0/14");
    expect(vi.mocked(exec.execCapture).mock.calls[0]?.[1]).toContain(
      "--format=value(clusterIpv4Cidr)",
    );
    await expect(discoverClusterPodCidr(OPTS)).rejects.toThrow(
      /refusing to deploy without network isolation/,
    );
    await expect(discoverClusterPodCidr(OPTS)).rejects.toThrow(/empty output/);
    await expect(discoverClusterPodCidr(OPTS)).rejects.toThrow(/unexpected value/);
    await expect(
      discoverClusterPodCidr({ ...OPTS, allowNoNetworkPolicy: true }),
    ).resolves.toBeNull();
  });

  it("discoverNodeCidrsFromCluster deduplicates K8s node IPs and returns null on API error or malformed IP (S27)", async () => {
    vi.mocked(exec.execCapture)
      .mockResolvedValueOnce(execResult("10.0.1.5\n10.0.1.5\n10.0.2.7\n") as never)
      .mockResolvedValueOnce(execResult("", 1, "connection refused") as never)
      .mockResolvedValueOnce(execResult("10.0.1.5\nnot-an-ip\n") as never);

    await expect(discoverNodeCidrsFromCluster()).resolves.toBe("10.0.1.5/32,10.0.2.7/32");
    await expect(discoverNodeCidrsFromCluster()).resolves.toBeNull();
    await expect(discoverNodeCidrsFromCluster()).resolves.toBeNull();
  });

  it("discoverPodCidrsFromCluster deduplicates dual-stack CIDRs and returns null on bad input", async () => {
    vi.mocked(exec.execCapture)
      .mockResolvedValueOnce(
        execResult(
          JSON.stringify({
            items: [
              { spec: { podCIDRs: ["10.42.0.0/24", "fd00:42::/64"] } },
              { spec: { podCIDRs: ["10.42.1.0/24", "fd00:42::/64"] } },
            ],
          }),
        ) as never,
      )
      .mockResolvedValueOnce(
        execResult(JSON.stringify({ items: [{ spec: { podCIDR: "10.42.0.0/99" } }] })) as never,
      )
      .mockResolvedValueOnce(execResult("not json") as never);

    await expect(discoverPodCidrsFromCluster()).resolves.toBe(
      "10.42.0.0/24,fd00:42::/64,10.42.1.0/24",
    );
    await expect(discoverPodCidrsFromCluster()).resolves.toBeNull();
    await expect(discoverPodCidrsFromCluster()).resolves.toBeNull();
  });

  it("discoverClusterNodeCidrs unions cluster + Standard node-pool subnets and tolerates Autopilot node-pool refusal", async () => {
    vi.mocked(exec.execCapture)
      .mockResolvedValueOnce(execResult("default\n"))
      .mockResolvedValueOnce(execResult("10.128.0.0/20\n"))
      .mockResolvedValueOnce(execResult("default\nother-subnet\n"))
      .mockResolvedValueOnce(execResult("10.200.0.0/20\n"))
      .mockResolvedValueOnce(execResult("default\n"))
      .mockResolvedValueOnce(execResult("10.128.0.0/20\n"))
      .mockResolvedValueOnce(
        execResult("", 1, "Autopilot node pools cannot be accessed or modified."),
      );

    await expect(discoverClusterNodeCidrs(OPTS)).resolves.toBe("10.128.0.0/20,10.200.0.0/20");
    expect(vi.mocked(exec.execCapture).mock.calls[0]?.[1]).toContain("--format=value(subnetwork)");
    expect(vi.mocked(exec.execCapture).mock.calls[1]?.[1]).toEqual(
      expect.arrayContaining(["--format=value(ipCidrRange)", "default"]),
    );
    await expect(discoverClusterNodeCidrs(OPTS)).resolves.toBe("10.128.0.0/20");
  });

  it("discoverClusterNodeCidrs fails closed on lookup error or malformed CIDR and respects opt-out", async () => {
    vi.mocked(exec.execCapture)
      .mockResolvedValueOnce(execResult("default\n"))
      .mockResolvedValueOnce(execResult("", 1, "forbidden"))
      .mockResolvedValueOnce(execResult("default\n"))
      .mockResolvedValueOnce(execResult("10.128.0.0/20 SET LEGACY\n"))
      .mockResolvedValueOnce(execResult("", 1, "nope"));

    await expect(discoverClusterNodeCidrs(OPTS)).rejects.toThrow(
      /refusing to deploy without network isolation/,
    );
    await expect(discoverClusterNodeCidrs(OPTS)).rejects.toThrow(/unexpected value/);
    await expect(
      discoverClusterNodeCidrs({ ...OPTS, allowNoNetworkPolicy: true }),
    ).resolves.toBeNull();
  });
});

describe("discoverServingBuildId — digest-pinned images", () => {
  const line = (name: string, image: string, buildId = "") => `${name}|${image}|${buildId}`;

  function mockKubectl(deploymentLines: string[]) {
    vi.mocked(exec.execCapture).mockImplementation((async (_cmd: string, args: string[]) =>
      args.includes("svc")
        ? execResult("rel-ssr|ssr|b-42\nrel-api|api|b-42\n")
        : execResult(deploymentLines.join("\n"))) as never);
  }

  it("uses NEXT_BUILD_ID for digest-pinned images and falls back to image tags for pre-digest Deployments", async () => {
    const d = `sha256:${"a".repeat(64)}`;
    mockKubectl([
      line("rel-ssr-b42", `gcr.io/p/nextjs-app-ssr@${d}`, "b-42"),
      line("rel-api-b42", `gcr.io/p/nextjs-app-api@sha256:${"c".repeat(64)}`, "b-42"),
    ]);
    await expect(discoverServingBuildId("rel")).resolves.toBe("b-42");

    mockKubectl([
      line("rel-ssr-b42", "gcr.io/p/nextjs-app-ssr:b-42"),
      line("rel-api-b42", "gcr.io/p/nextjs-app-api:b-42"),
    ]);
    await expect(discoverServingBuildId("rel")).resolves.toBe("b-42");
  });

  it("refuses when Deployments genuinely disagree about the build", async () => {
    mockKubectl([
      line("rel-ssr-b42", "gcr.io/p/nextjs-app-ssr:one", "one"),
      line("rel-api-b42", "gcr.io/p/nextjs-app-api:two", "two"),
    ]);
    await expect(discoverServingBuildId("rel")).rejects.toThrow();
  });
});
