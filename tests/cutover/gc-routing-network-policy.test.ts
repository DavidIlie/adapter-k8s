import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ExecResult } from "../../src/cli/exec.js";

const mockExecCapture = vi.fn<(...args: unknown[]) => Promise<ExecResult>>();

vi.mock("../../src/cli/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/exec.js")>();
  return {
    ...actual,
    execCapture: (...args: unknown[]) => mockExecCapture(...args),
  };
});

import { gcSupersededResources } from "../../src/cutover/gc.js";

function retainedRoutingPolicy(overrides: Record<string, unknown> = {}) {
  return {
    metadata: {
      name: "my-app-routing-service",
      labels: {
        "app.kubernetes.io/name": "my-app",
        "app.kubernetes.io/component": "routing-service",
      },
      annotations: {
        "helm.sh/resource-policy": "keep",
      },
    },
    spec: {
      podSelector: {
        matchLabels: {
          "app.kubernetes.io/name": "my-app",
          "app.kubernetes.io/component": "routing-service",
        },
      },
    },
    ...overrides,
  };
}

describe("gcSupersededResources — retained routing-service NetworkPolicy cleanup (P3-2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setupMock(opts: {
    deployments: unknown[];
    routingPolicies: unknown[];
    routingPods: unknown[];
  }) {
    const deleted: string[] = [];
    mockExecCapture.mockImplementation(async (_cmd, rawArgs) => {
      const args = rawArgs as string[];
      if (args[0] === "get" && args[1] === "deployments") {
        return { exitCode: 0, stdout: JSON.stringify({ items: opts.deployments }), stderr: "" };
      }
      if (
        args[0] === "get" &&
        args[1] === "networkpolicy" &&
        args.includes("app.kubernetes.io/name=my-app,app.kubernetes.io/component=routing-service")
      ) {
        return { exitCode: 0, stdout: JSON.stringify({ items: opts.routingPolicies }), stderr: "" };
      }
      if (
        args[0] === "get" &&
        args[1] === "pods" &&
        args.includes("app.kubernetes.io/name=my-app,app.kubernetes.io/component=routing-service")
      ) {
        return { exitCode: 0, stdout: JSON.stringify({ items: opts.routingPods }), stderr: "" };
      }
      if (args[0] === "delete" && args[1] === "networkpolicy") {
        deleted.push(args[2]!);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      // All other GC sweeps return empty lists.
      return { exitCode: 0, stdout: JSON.stringify({ items: [] }), stderr: "" };
    });
    return { deleted };
  }

  it("keeps the retained routing NetworkPolicy while terminating routing pods remain", async () => {
    const { deleted } = setupMock({
      deployments: [{ metadata: { name: "my-app-app-build2" } }],
      routingPolicies: [retainedRoutingPolicy()],
      routingPods: [{ metadata: { name: "my-app-routing-service-abc" } }],
    });

    await gcSupersededResources({
      releaseName: "my-app",
      namespace: "default",
      buildId: "build2",
      previousBuildId: "build1",
      pools: ["app"],
      previousPools: ["app"],
      hasPortableOrigin: true,
      hasHealthCheckPolicy: false,
    });

    expect(deleted).toEqual([]);
  });

  it("deletes the retained routing NetworkPolicy once the routing Deployment and all routing pods are gone", async () => {
    const { deleted } = setupMock({
      deployments: [{ metadata: { name: "my-app-app-build2" } }],
      routingPolicies: [retainedRoutingPolicy()],
      routingPods: [],
    });

    await gcSupersededResources({
      releaseName: "my-app",
      namespace: "default",
      buildId: "build2",
      previousBuildId: "build1",
      pools: ["app"],
      previousPools: ["app"],
      hasPortableOrigin: true,
      hasHealthCheckPolicy: false,
    });

    expect(deleted).toEqual(["my-app-routing-service"]);
  });

  it("never deletes the routing NetworkPolicy while the routing Deployment still exists", async () => {
    const { deleted } = setupMock({
      deployments: [
        { metadata: { name: "my-app-app-build2" } },
        { metadata: { name: "my-app-routing-service" } },
      ],
      routingPolicies: [retainedRoutingPolicy()],
      routingPods: [],
    });

    await gcSupersededResources({
      releaseName: "my-app",
      namespace: "default",
      buildId: "build2",
      previousBuildId: "build1",
      pools: ["app"],
      previousPools: ["app"],
      hasPortableOrigin: false,
      hasHealthCheckPolicy: false,
    });

    expect(deleted).toEqual([]);
  });

  it("refuses to delete a routing NetworkPolicy that lacks the keep annotation or selects a different component", async () => {
    const unannotated = retainedRoutingPolicy();
    delete (unannotated.metadata as { annotations?: unknown }).annotations;
    const wrongSelector = retainedRoutingPolicy({
      spec: {
        podSelector: {
          matchLabels: {
            "app.kubernetes.io/name": "my-app",
            "app.kubernetes.io/component": "other",
          },
        },
      },
    });
    const { deleted } = setupMock({
      deployments: [{ metadata: { name: "my-app-app-build2" } }],
      routingPolicies: [unannotated, wrongSelector],
      routingPods: [],
    });

    await gcSupersededResources({
      releaseName: "my-app",
      namespace: "default",
      buildId: "build2",
      previousBuildId: "build1",
      pools: ["app"],
      previousPools: ["app"],
      hasPortableOrigin: true,
      hasHealthCheckPolicy: false,
    });

    expect(deleted).toEqual([]);
  });
});
