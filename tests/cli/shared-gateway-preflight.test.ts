// tests/cli/shared-gateway-preflight.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/cli/exec.js");

import { execCapture } from "../../src/cli/exec.js";
import {
  evaluateSharedGatewayPolicies,
  parentGatewaysOf,
  type SharedGatewayPlanSlice,
} from "../../src/cli/shared-gateway-preflight.js";
import {
  compileTarget,
  defineTarget,
  envoyGatewayIngressSources,
  envoyNativeRouting,
  gatewayApiExposure,
  httpRouteExposure,
  kubernetesCluster,
} from "../../src/target/index.js";

const ENVOY = "gateway.envoyproxy.io/gatewayclass-controller";

/** A plan whose HTTPRoute attaches to an existing Gateway in another namespace. */
function sharedPlan(
  parentRefs: Array<{ name: string; namespace?: string; sectionName?: string }> = [
    { name: "envoy-external", namespace: "network", sectionName: "https" },
  ],
): SharedGatewayPlanSlice {
  return {
    metadata: { namespace: "apps" },
    operations: {
      resources: {
        objects: [
          {
            apiVersion: "gateway.networking.k8s.io/v1",
            kind: "HTTPRoute",
            metadata: {
              name: "site-routes",
              namespace: "apps",
              labels: { "app.kubernetes.io/name": "site" },
            },
            body: { spec: { parentRefs } },
          },
        ],
      },
    },
  };
}

interface Cluster {
  controllerName?: string;
  gateway?: unknown | null;
  /** ClientTrafficPolicies in the gateway namespace; null fails the listing. */
  clientPolicies?: unknown[] | null;
  /** BackendTrafficPolicies keyed by namespace. */
  backendPolicies?: Record<string, unknown[]>;
  patchPolicies?: unknown[];
  /** `kubectl get envoypatchpolicies -A` is refused; a namespaced read still works. */
  patchPoliciesClusterWideForbidden?: boolean;
  /** Namespaces whose BackendTrafficPolicies cannot be listed. */
  backendPoliciesForbidden?: string[];
}

const GATEWAY = {
  metadata: { name: "envoy-external", namespace: "network", labels: { tier: "edge" } },
  spec: {
    gatewayClassName: "envoy",
    listeners: [{ name: "http" }, { name: "https" }],
  },
};

function stub(cluster: Cluster): void {
  const ok = (body: unknown) => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: "" });
  const fail = { exitCode: 1, stdout: "", stderr: "forbidden" };
  vi.mocked(execCapture).mockImplementation((async (_cmd: string, args: string[]) => {
    const resource = args[1]!;
    const namespace = args.includes("-n") ? args[args.indexOf("-n") + 1]! : "";
    if (resource.startsWith("gateways.")) {
      return cluster.gateway === null ? fail : ok(cluster.gateway ?? GATEWAY);
    }
    if (resource.startsWith("gatewayclasses.")) {
      return ok({ spec: { controllerName: cluster.controllerName ?? ENVOY } });
    }
    if (resource.startsWith("clienttrafficpolicies.")) {
      return cluster.clientPolicies === null ? fail : ok({ items: cluster.clientPolicies ?? [] });
    }
    if (resource.startsWith("backendtrafficpolicies.")) {
      if (cluster.backendPoliciesForbidden?.includes(namespace)) return fail;
      return ok({ items: cluster.backendPolicies?.[namespace] ?? [] });
    }
    if (resource.startsWith("envoypatchpolicies.")) {
      if (args.includes("-A") && cluster.patchPoliciesClusterWideForbidden) return fail;
      return ok({ items: cluster.patchPolicies ?? [] });
    }
    return fail;
  }) as never);
}

const ctp = (spec: Record<string, unknown>, status?: unknown) => ({
  metadata: { name: "envoy-external", namespace: "network" },
  spec,
  ...(status ? { status } : {}),
});
const gatewayRef = (sectionName?: string) => ({
  group: "gateway.networking.k8s.io",
  kind: "Gateway",
  name: "envoy-external",
  ...(sectionName ? { sectionName } : {}),
});
const KEEP = { path: { escapedSlashesAction: "KeepUnchanged" } };

beforeEach(() => {
  vi.mocked(execCapture).mockReset();
});

describe("parentGatewaysOf", () => {
  it("reads the Gateways a real httpRouteExposure plan attaches to", () => {
    const target = defineTarget({
      cluster: kubernetesCluster(),
      exposure: httpRouteExposure({
        className: "envoy",
        parentRefs: [{ name: "envoy-external", namespace: "network", sectionName: "https" }],
        hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
        escapedSlashes: "external",
        ingressSources: envoyGatewayIngressSources({
          namespace: "network",
          gatewayClasses: ["envoy"],
        }),
      }),
      routing: envoyNativeRouting({ gatewayClassName: "envoy" }),
    });
    const { plan } = compileTarget(target, {
      releaseName: "site",
      namespace: "apps",
      buildId: "b1",
      imageRegistry: "registry.invalid/app",
      pools: ["web"],
      defaultPool: "web",
      failurePolicy: "closed",
    });
    const parents = parentGatewaysOf(plan);
    expect(parents).toHaveLength(1);
    expect(parents[0]).toMatchObject({ name: "envoy-external", namespace: "network" });
    expect([...parents[0]!.sections]).toEqual(["https"]);
    expect(parents[0]!.routes.map((route) => route.name)).toEqual(["site-routes"]);
    // A cross-namespace Gateway gets no adapter-rendered ClientTrafficPolicy: this is the
    // case the escaped-slash check exists for.
    expect(plan.operations.resources.objects.some((o) => o.kind === "ClientTrafficPolicy")).toBe(
      false,
    );
  });

  it("defaults a parentRef's namespace to the route's and treats no sectionName as every listener", () => {
    const [parent] = parentGatewaysOf(sharedPlan([{ name: "eg" }]));
    expect(parent).toMatchObject({ name: "eg", namespace: "apps", allSections: true });
  });
});

describe("escaped slashes on a shared gateway", () => {
  const escaped = async (cluster: Cluster, plan = sharedPlan()) =>
    (await evaluateSharedGatewayPolicies(plan)).find((check) =>
      check.name.startsWith("Escaped slashes"),
    );

  it("passes when the Gateway's ClientTrafficPolicy keeps escaped slashes", async () => {
    stub({ clientPolicies: [ctp({ targetRefs: [gatewayRef()], ...KEEP })] });
    expect(await escaped({})).toMatchObject({
      name: "Escaped slashes (network/envoy-external)",
      status: "pass",
    });
  });

  it("warns when the policy exists but does not set KeepUnchanged", async () => {
    // The shape both fleet clusters had: a ClientTrafficPolicy per Gateway (TLS, HTTP/2,
    // client IP) with no `path` block, while the app config attests "external".
    stub({ clientPolicies: [ctp({ targetRefs: [gatewayRef()], http2: {} })] });
    const check = (await escaped({}))!;
    expect(check.status).toBe("warn");
    expect(check.message).toMatch(/listener\(s\) https.*redirects %2F paths \(307\)/);
    expect(check.fix).toContain("escapedSlashesAction: KeepUnchanged");
  });

  it("warns when no policy targets the Gateway at all", async () => {
    stub({ clientPolicies: [] });
    expect((await escaped({}))!.status).toBe("warn");
  });

  it("a listener-scoped policy wins over the Gateway-wide one for that listener", async () => {
    stub({
      clientPolicies: [
        ctp({ targetRefs: [gatewayRef()], ...KEEP }),
        // The route attaches to `https`, and this narrower policy has no path setting.
        ctp({ targetRefs: [gatewayRef("https")], http2: {} }),
      ],
    });
    expect((await escaped({}))!.status).toBe("warn");

    stub({
      clientPolicies: [
        ctp({ targetRefs: [gatewayRef()], http2: {} }),
        ctp({ targetRefs: [gatewayRef("https")], ...KEEP }),
      ],
    });
    expect((await escaped({}))!.status).toBe("pass");
  });

  it("a route with no sectionName needs every listener covered", async () => {
    const plan = sharedPlan([{ name: "envoy-external", namespace: "network" }]);
    stub({ clientPolicies: [ctp({ targetRefs: [gatewayRef("https")], ...KEEP })] });
    const check = (await escaped({}, plan))!;
    expect(check.status).toBe("warn");
    expect(check.message).toContain("listener(s) http;");
  });

  it("matches targetSelectors and the legacy single targetRef", async () => {
    stub({
      clientPolicies: [
        ctp({ targetSelectors: [{ kind: "Gateway", matchLabels: { tier: "edge" } }], ...KEEP }),
      ],
    });
    expect((await escaped({}))!.status).toBe("pass");
    stub({
      clientPolicies: [
        ctp({ targetSelectors: [{ kind: "Gateway", matchLabels: { tier: "internal" } }], ...KEEP }),
      ],
    });
    expect((await escaped({}))!.status).toBe("warn");
    stub({ clientPolicies: [ctp({ targetRef: gatewayRef(), ...KEEP })] });
    expect((await escaped({}))!.status).toBe("pass");
  });

  it("does not count a policy the controller rejected", async () => {
    // Merged gateways reject a per-Gateway ClientTrafficPolicy; the 307 behaviour remains.
    stub({
      clientPolicies: [
        ctp(
          { targetRefs: [gatewayRef()], ...KEEP },
          { ancestors: [{ conditions: [{ type: "Accepted", status: "False" }] }] },
        ),
      ],
    });
    expect((await escaped({}))!.status).toBe("warn");
  });

  /** An EnvoyPatchPolicy that sets the xDS field, aimed and reported as the arguments say. */
  const keepSlashesPatch = (options: {
    targetRef?: Record<string, unknown>;
    namespace?: string;
    conditions?: Array<{ type: string; status: string }>;
    ancestorName?: string;
  }) => ({
    metadata: { name: "keep-slashes", namespace: options.namespace ?? "network" },
    spec: {
      ...(options.targetRef ? { targetRef: options.targetRef } : {}),
      jsonPatches: [
        {
          operation: {
            op: "add",
            path: "/default_filter_chain/filters/0/typed_config/path_with_escaped_slashes_action",
            value: "KEEP_UNCHANGED",
          },
        },
      ],
    },
    ...(options.conditions
      ? {
          status: {
            ancestors: [
              {
                ancestorRef: { kind: "Gateway", name: options.ancestorName ?? "envoy-external" },
                conditions: options.conditions,
              },
            ],
          },
        }
      : {}),
  });
  const ACCEPTED = [
    { type: "Accepted", status: "True" },
    { type: "Programmed", status: "True" },
  ];

  it("accepts an EnvoyPatchPolicy aimed at this Gateway or its class, and says it is unverified", async () => {
    for (const targetRef of [
      { group: "gateway.networking.k8s.io", kind: "Gateway", name: "envoy-external" },
      // Merged gateways: the patch targets the class, from the controller's namespace.
      { group: "gateway.networking.k8s.io", kind: "GatewayClass", name: "envoy" },
    ]) {
      stub({
        clientPolicies: [],
        patchPolicies: [
          keepSlashesPatch({
            targetRef,
            conditions: ACCEPTED,
            ...(targetRef.kind === "GatewayClass" ? { namespace: "envoy-gateway-system" } : {}),
          }),
        ],
      });
      const check = (await escaped({}))!;
      expect(check.status, targetRef.kind).toBe("pass");
      expect(check.message).toContain("keep-slashes");
      expect(check.message).toContain("not verified per listener");
    }
  });

  it("does not count an EnvoyPatchPolicy that is rejected, not programmed, or aimed elsewhere", async () => {
    const here = { kind: "Gateway", name: "envoy-external" };
    for (const [why, patch] of [
      // The feature is off by default in Envoy Gateway; a policy applied then stays like this.
      [
        "disabled feature",
        keepSlashesPatch({
          targetRef: here,
          conditions: [
            { type: "Accepted", status: "False" },
            { type: "Programmed", status: "False" },
          ],
        }),
      ],
      [
        "accepted but not programmed",
        keepSlashesPatch({
          targetRef: here,
          conditions: [
            { type: "Accepted", status: "True" },
            { type: "Programmed", status: "False" },
          ],
        }),
      ],
      [
        "another Gateway",
        keepSlashesPatch({
          targetRef: { kind: "Gateway", name: "envoy-internal" },
          conditions: ACCEPTED,
        }),
      ],
      [
        "same Gateway name in another namespace",
        keepSlashesPatch({ targetRef: here, namespace: "other-team", conditions: ACCEPTED }),
      ],
      [
        "another class",
        keepSlashesPatch({
          targetRef: { kind: "GatewayClass", name: "internal" },
          conditions: ACCEPTED,
        }),
      ],
      ["no target at all", keepSlashesPatch({ conditions: ACCEPTED })],
    ] as const) {
      stub({ clientPolicies: [], patchPolicies: [patch] });
      expect((await escaped({}))!.status, why).toBe("warn");
    }
  });

  it("reads the Gateway's own namespace when listing EnvoyPatchPolicies cluster-wide is forbidden", async () => {
    stub({
      clientPolicies: [],
      patchPoliciesClusterWideForbidden: true,
      patchPolicies: [
        keepSlashesPatch({
          targetRef: { kind: "Gateway", name: "envoy-external" },
          conditions: ACCEPTED,
        }),
      ],
    });
    expect((await escaped({}))!.status).toBe("pass");
    const listings = vi
      .mocked(execCapture)
      .mock.calls.map(([, args]) => args)
      .filter((args) => args[1]!.startsWith("envoypatchpolicies."));
    expect(listings.map((args) => args.slice(2, 4))).toEqual([
      ["-A", "-o"],
      ["-n", "network"],
    ]);
  });

  it("judges acceptance by the ancestor entry for THIS Gateway", async () => {
    // One policy selecting several Gateways: accepted on envoy-internal, conflicted here.
    const multi = (ours: string) =>
      ctp(
        { targetSelectors: [{ kind: "Gateway" }], ...KEEP },
        {
          ancestors: [
            {
              ancestorRef: { kind: "Gateway", name: "envoy-internal" },
              conditions: [{ type: "Accepted", status: "True" }],
            },
            {
              ancestorRef: { kind: "Gateway", name: "envoy-external" },
              conditions: [{ type: "Accepted", status: ours }],
            },
          ],
        },
      );
    stub({ clientPolicies: [multi("False")] });
    expect((await escaped({}))!.status).toBe("warn");
    stub({ clientPolicies: [multi("True")] });
    expect((await escaped({}))!.status).toBe("pass");
  });

  it("says it could not verify when the policies cannot be listed (another team's namespace)", async () => {
    stub({ clientPolicies: null });
    const check = (await escaped({}))!;
    expect(check.status).toBe("warn");
    expect(check.message).toContain("unverified");
    expect(check.fix).toContain(
      "kubectl get clienttrafficpolicies.gateway.envoyproxy.io -n network",
    );
  });

  it("is skipped when the adapter renders the ClientTrafficPolicy itself", async () => {
    const target = defineTarget({
      cluster: kubernetesCluster(),
      exposure: gatewayApiExposure({
        className: "envoy",
        hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
        ingressSources: envoyGatewayIngressSources({
          namespace: "envoy-gateway-system",
          gatewayClasses: ["envoy"],
        }),
      }),
      routing: envoyNativeRouting({ gatewayClassName: "envoy" }),
    });
    const { plan } = compileTarget(target, {
      releaseName: "site",
      namespace: "apps",
      buildId: "b1",
      imageRegistry: "registry.invalid/app",
      pools: ["web"],
      defaultPool: "web",
      failurePolicy: "closed",
    });
    stub({ gateway: { ...GATEWAY, metadata: { name: "site-gateway", namespace: "apps" } } });
    expect(await evaluateSharedGatewayPolicies(plan)).toEqual([]);
  });

  it("stays silent for a non-Envoy class or an unreadable Gateway", async () => {
    stub({ controllerName: "networking.gke.io/gateway" });
    expect(await evaluateSharedGatewayPolicies(sharedPlan())).toEqual([]);
    stub({ gateway: null });
    expect(await evaluateSharedGatewayPolicies(sharedPlan())).toEqual([]);
  });

  it("never throws, even when kubectl is missing", async () => {
    vi.mocked(execCapture).mockRejectedValue(new Error("spawn kubectl ENOENT"));
    expect(await evaluateSharedGatewayPolicies(sharedPlan())).toEqual([]);
  });
});

describe("cluster-sourced names never become kubectl flags or terminal escapes", () => {
  it("skips a Gateway whose class name is not a valid object name", async () => {
    // spec.gatewayClassName is read from the live object and then used as a positional
    // kubectl argument. A flag-shaped value must not reach argv at all.
    stub({
      gateway: { ...GATEWAY, spec: { ...GATEWAY.spec, gatewayClassName: "--kubeconfig=/tmp/x" } },
    });
    expect(await evaluateSharedGatewayPolicies(sharedPlan())).toEqual([]);
    for (const [, args] of vi.mocked(execCapture).mock.calls) {
      expect(args.join(" ")).not.toContain("--kubeconfig");
    }
  });

  it("drops parentRefs with unsafe names instead of passing them to kubectl", () => {
    // The deployed plan is read back from a cluster ConfigMap.
    expect(
      parentGatewaysOf(sharedPlan([{ name: "-o=jsonpath={}", namespace: "network" }])),
    ).toEqual([]);
    expect(
      parentGatewaysOf(sharedPlan([{ name: "envoy", namespace: "--all-namespaces" }])),
    ).toEqual([]);
  });

  it("strips terminal control sequences from codec and policy names", async () => {
    stub({
      clientPolicies: [ctp({ targetRefs: [gatewayRef()], ...KEEP })],
      backendPolicies: {
        network: [
          {
            metadata: { name: "envoy", namespace: "network" },
            spec: {
              targetRefs: [gatewayRef()],
              compressor: [{ type: "Brotli\u001b[2J\u001b[31mFAIL" }],
            },
          },
        ],
      },
    });
    const checks = await evaluateSharedGatewayPolicies(sharedPlan());
    expect(checks.some((check) => check.name.startsWith("Gateway compression"))).toBe(true);
    for (const check of checks) {
      expect(`${check.name}${check.message}${check.fix ?? ""}`.includes("\u001b")).toBe(false);
    }
  });
});

describe("gateway-wide Zstd compression", () => {
  const compression = async (cluster: Cluster) => {
    stub({ clientPolicies: [ctp({ targetRefs: [gatewayRef()], ...KEEP })], ...cluster });
    return (await evaluateSharedGatewayPolicies(sharedPlan())).find((check) =>
      check.name.startsWith("Gateway compression"),
    );
  };
  // The shape found on a live cluster: one policy selecting EVERY Gateway in the namespace.
  const fleetPolicy = (types: string[]) => ({
    metadata: { name: "envoy", namespace: "network" },
    spec: {
      targetSelectors: [{ group: "gateway.networking.k8s.io", kind: "Gateway" }],
      compressor: types.map((type) => ({ type })),
    },
  });

  it("warns when a gateway-wide policy enables Zstd", async () => {
    const check = (await compression({
      backendPolicies: { network: [fleetPolicy(["Zstd", "Brotli", "Gzip"])] },
    }))!;
    expect(check.status).toBe("warn");
    expect(check.message).toContain("BackendTrafficPolicy network/envoy enables Zstd");
    expect(check.message).toContain("apps/site-routes");
    expect(check.message).toMatch(/does not flush between chunks/);
    expect(check.fix).toContain("HTTPRoute apps/site-routes");
  });

  it("also reads the older `compression` field", async () => {
    const check = (await compression({
      backendPolicies: {
        network: [
          {
            metadata: { name: "legacy", namespace: "network" },
            spec: { targetRefs: [gatewayRef()], compression: [{ type: "Zstd" }] },
          },
        ],
      },
    }))!;
    expect(check.status).toBe("warn");
  });

  it("passes when the gateway compresses without Zstd, and says nothing when it does not compress", async () => {
    expect(
      await compression({ backendPolicies: { network: [fleetPolicy(["Brotli", "Gzip"])] } }),
    ).toMatchObject({ status: "pass", message: expect.stringContaining("Brotli, Gzip (no Zstd)") });
    expect(await compression({ backendPolicies: { network: [fleetPolicy([])] } })).toBeUndefined();
    expect(await compression({})).toBeUndefined();
  });

  it("passes when a route-level policy without Zstd overrides the gateway-level one", async () => {
    const routePolicy = (spec: Record<string, unknown>) => ({
      metadata: { name: "site-compression", namespace: "apps" },
      spec: {
        targetRefs: [
          { group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: "site-routes" },
        ],
        ...spec,
      },
    });
    const gatewayWide = { network: [fleetPolicy(["Zstd", "Brotli", "Gzip"])] };

    expect(
      await compression({
        backendPolicies: {
          ...gatewayWide,
          apps: [routePolicy({ compressor: [{ type: "Brotli" }, { type: "Gzip" }] })],
        },
      }),
    ).toMatchObject({ status: "pass", message: expect.stringContaining("overridden") });

    // A route policy that merges with its parent inherits the Zstd; one that enables Zstd
    // itself is the same hazard one level down; one for a different route is irrelevant.
    for (const apps of [
      [routePolicy({ mergeType: "StrategicMerge", compressor: [{ type: "Gzip" }] })],
      [routePolicy({ compressor: [{ type: "Zstd" }] })],
      [
        {
          metadata: { name: "other", namespace: "apps" },
          spec: {
            targetRefs: [{ kind: "HTTPRoute", name: "other-routes" }],
            compressor: [{ type: "Gzip" }],
          },
        },
      ],
    ]) {
      expect((await compression({ backendPolicies: { ...gatewayWide, apps } }))!.status).toBe(
        "warn",
      );
    }
  });

  it("only considers policies on the listener the route actually uses", async () => {
    const scoped = (sectionName: string, types: string[]) => ({
      metadata: { name: `envoy-${sectionName}`, namespace: "network" },
      spec: {
        targetRefs: [gatewayRef(sectionName)],
        compressor: types.map((type) => ({ type })),
      },
    });
    // The route attaches to `https`. Zstd on the `http` listener never sees its responses.
    expect(
      await compression({ backendPolicies: { network: [scoped("http", ["Zstd"])] } }),
    ).toBeUndefined();
    // Zstd on `https` does.
    expect(
      (await compression({ backendPolicies: { network: [scoped("https", ["Zstd"])] } }))!.status,
    ).toBe("warn");
    // A listener-scoped policy REPLACES the Gateway-wide one for that listener, both ways.
    expect(
      await compression({
        backendPolicies: {
          network: [fleetPolicy(["Zstd", "Gzip"]), scoped("https", ["Brotli", "Gzip"])],
        },
      }),
    ).toMatchObject({ status: "pass", message: expect.stringContaining("Brotli, Gzip (no Zstd)") });
    expect(
      (await compression({
        backendPolicies: { network: [fleetPolicy(["Gzip"]), scoped("https", ["Zstd"])] },
      }))!.status,
    ).toBe("warn");
  });

  it("checks every listener when the route names none", async () => {
    stub({
      clientPolicies: [ctp({ targetRefs: [gatewayRef()], ...KEEP })],
      backendPolicies: {
        network: [
          {
            metadata: { name: "envoy-http", namespace: "network" },
            spec: { targetRefs: [gatewayRef("http")], compressor: [{ type: "Zstd" }] },
          },
        ],
      },
    });
    const checks = await evaluateSharedGatewayPolicies(
      sharedPlan([{ name: "envoy-external", namespace: "network" }]),
    );
    expect(checks.find((check) => check.name.startsWith("Gateway compression"))!.status).toBe(
      "warn",
    );
  });

  it("says so when the Gateway's policies cannot be listed, instead of staying silent", async () => {
    const check = (await compression({ backendPoliciesForbidden: ["network"] }))!;
    expect(check.status).toBe("warn");
    expect(check.message).toContain("unverified");
    expect(check.fix).toContain(
      "kubectl get backendtrafficpolicies.gateway.envoyproxy.io -n network",
    );
  });

  it("ignores a policy scoped to a different Gateway", async () => {
    expect(
      await compression({
        backendPolicies: {
          network: [
            {
              metadata: { name: "internal", namespace: "network" },
              spec: {
                targetRefs: [{ kind: "Gateway", name: "envoy-internal" }],
                compressor: [{ type: "Zstd" }],
              },
            },
          ],
        },
      }),
    ).toBeUndefined();
  });
});
