// tests/cutover/wait-previous-build-serving.test.ts
//
// Direct coverage of rollback's pre-flip serving gate (Invariant 3). Each rejection case
// below is one the EndpointSlice proof must refuse on its own; the orchestration tests in
// tests/cli/rollback.test.ts only exercise the happy path and the exhausted budget.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/cli/exec.js");
import { execCapture } from "../../src/cli/exec.js";
import { waitPreviousBuildServing } from "../../src/cutover/gates.js";

const SVC = "rel-ssr-buildm";

type Pod = {
  name: string;
  uid?: string;
  ip?: string;
  ready?: boolean;
  phase?: string;
  deleting?: boolean;
};
type Endpoint = {
  name: string;
  uid?: string;
  ip?: string;
  ready?: boolean;
  serving?: boolean;
  terminating?: boolean;
};

function pod(i: number, extra: Partial<Pod> = {}): Pod {
  return { name: `${SVC}-pod-${i}`, uid: `uid-${i}`, ip: `10.0.1.${i}`, ready: true, ...extra };
}
function ep(i: number, extra: Partial<Endpoint> = {}): Endpoint {
  return { name: `${SVC}-pod-${i}`, uid: `uid-${i}`, ip: `10.0.1.${i}`, ...extra };
}

function podsJson(pods: Pod[]) {
  return JSON.stringify({
    items: pods.map((p) => ({
      metadata: {
        name: p.name,
        uid: p.uid,
        ...(p.deleting ? { deletionTimestamp: "2026-12-05T00:00:00Z" } : {}),
        labels: { "app.kubernetes.io/component": "ssr" },
      },
      status: {
        phase: p.phase ?? "Running",
        podIP: p.ip,
        podIPs: p.ip ? [{ ip: p.ip }] : [],
        conditions: [{ type: "Ready", status: p.ready === false ? "False" : "True" }],
      },
    })),
  });
}

function slicesJson(endpoints: Endpoint[], managedBy = "endpointslice-controller.k8s.io") {
  return JSON.stringify({
    items: endpoints.length
      ? [
          {
            metadata: {
              labels: {
                "kubernetes.io/service-name": SVC,
                "endpointslice.kubernetes.io/managed-by": managedBy,
              },
            },
            ports: [{ port: 3000, protocol: "TCP" }],
            endpoints: endpoints.map((e) => ({
              addresses: [e.ip],
              conditions: {
                ready: e.ready ?? true,
                serving: e.serving ?? true,
                terminating: e.terminating ?? false,
              },
              targetRef: { kind: "Pod", name: e.name, uid: e.uid },
            })),
          },
        ]
      : [],
  });
}

function cluster(opts: {
  pods: Pod[];
  endpoints: Endpoint[];
  managedBy?: string;
  serviceExists?: boolean;
  serviceReadFails?: boolean;
}) {
  vi.mocked(execCapture).mockImplementation((async (_cmd: string, args: string[]) => {
    if (args[0] === "get" && args[1] === "pods") {
      return { exitCode: 0, stdout: podsJson(opts.pods), stderr: "" };
    }
    if (args[0] === "get" && args[1] === "endpointslices") {
      return { exitCode: 0, stdout: slicesJson(opts.endpoints, opts.managedBy), stderr: "" };
    }
    if (args[0] === "get" && args[1] === "service") {
      if (opts.serviceReadFails) {
        return { exitCode: 1, stdout: "", stderr: "Error from server (Forbidden)" };
      }
      return {
        exitCode: 0,
        stdout: opts.serviceExists === false ? "" : `service/${args[2]}`,
        stderr: "",
      };
    }
    throw new Error(`unexpected kubectl ${args.join(" ")}`);
  }) as never);
}

async function runGate(expected = 2): Promise<void> {
  const run = waitPreviousBuildServing({
    releaseName: "rel",
    namespace: "default",
    previousBuildId: "buildm",
    safePreviousBuild: "buildm",
    previousDeploys: [{ name: SVC, pool: "ssr" }],
    expectedReplicasByPool: new Map([["ssr", expected]]),
  });
  // Attach the handler before advancing so an early rejection is never "unhandled".
  const settled = run.then(
    () => undefined,
    (err: unknown) => err,
  );
  for (let i = 0; i < 30; i++) await vi.advanceTimersByTimeAsync(5000);
  const err = await settled;
  if (err) throw err;
}

describe("waitPreviousBuildServing (EndpointSlice serving gate)", () => {
  beforeEach(() => {
    vi.mocked(execCapture).mockReset();
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("passes when every expected pod is Ready and published as a ready, serving endpoint", async () => {
    cluster({ pods: [pod(1), pod(2)], endpoints: [ep(1), ep(2)] });
    await expect(runGate()).resolves.toBeUndefined();
  });

  it("ignores pods that already ran to completion (evicted / node-shutdown leftovers)", async () => {
    // Review P1: one Failed pod used to block every rollback of a long-lived build.
    cluster({
      pods: [
        pod(1),
        pod(2),
        pod(3, { phase: "Failed", ready: false, ip: undefined }),
        pod(4, { phase: "Succeeded", ready: false, ip: undefined }),
      ],
      endpoints: [ep(1), ep(2)],
    });
    await expect(runGate()).resolves.toBeUndefined();
  });

  it("ignores pods that are being deleted", async () => {
    cluster({
      pods: [pod(1), pod(2), pod(3, { deleting: true, ready: false })],
      endpoints: [ep(1), ep(2)],
    });
    await expect(runGate()).resolves.toBeUndefined();
  });

  it("rejects a running pod that is not Ready and names it", async () => {
    cluster({ pods: [pod(1), pod(2, { ready: false })], endpoints: [ep(1), ep(2)] });
    await expect(runGate()).rejects.toThrow(
      /ssr: 1\/2 pods Ready \(not Ready: rel-ssr-buildm-pod-2\)/,
    );
  });

  it("rejects fewer pods than the planned replica count", async () => {
    cluster({ pods: [pod(1), pod(2)], endpoints: [ep(1), ep(2)] });
    await expect(runGate(3)).rejects.toThrow(/ssr: 2\/3 pods scheduled/);
  });

  it("rejects when the only endpoint for a pod is terminating", async () => {
    cluster({ pods: [pod(1), pod(2)], endpoints: [ep(1), ep(2, { terminating: true })] });
    await expect(runGate()).rejects.toThrow(/1\/2 pods ready in EndpointSlices/);
  });

  it("rejects an endpoint whose targetRef UID belongs to a previous pod of the same name", async () => {
    cluster({ pods: [pod(1), pod(2)], endpoints: [ep(1), ep(2, { uid: "uid-stale" })] });
    await expect(runGate()).rejects.toThrow(/1\/2 pods ready in EndpointSlices/);
  });

  it("rejects an endpoint whose address is not the pod's IP (stale slice after IP reuse)", async () => {
    cluster({ pods: [pod(1), pod(2)], endpoints: [ep(1), ep(2, { ip: "10.9.9.9" })] });
    await expect(runGate()).rejects.toThrow(/1\/2 pods ready in EndpointSlices/);
  });

  it("rejects slices not managed by the built-in EndpointSlice controller", async () => {
    cluster({ pods: [pod(1), pod(2)], endpoints: [ep(1), ep(2)], managedBy: "someone-else" });
    await expect(runGate()).rejects.toThrow(/0\/2 pods ready in EndpointSlices/);
  });

  it("fails fast with a clear message when the versioned Service is missing", async () => {
    cluster({ pods: [pod(1), pod(2)], endpoints: [], serviceExists: false });
    await expect(runGate()).rejects.toThrow(
      /versioned Service "rel-ssr-buildm" is missing in namespace "default".*Traffic was NOT switched/,
    );
    // Failed on the first poll rather than burning the 2-minute budget.
    const podReads = vi
      .mocked(execCapture)
      .mock.calls.filter(([, args]) => args[0] === "get" && args[1] === "pods");
    expect(podReads).toHaveLength(1);
  });

  it("keeps polling (does not fail fast) when the Service read itself errors", async () => {
    cluster({ pods: [pod(1), pod(2)], endpoints: [], serviceReadFails: true });
    await expect(runGate()).rejects.toThrow(/did not become ready and serving.*0\/2 pods ready/);
    const podReads = vi
      .mocked(execCapture)
      .mock.calls.filter(([, args]) => args[0] === "get" && args[1] === "pods");
    expect(podReads.length).toBeGreaterThan(1);
  });
});
