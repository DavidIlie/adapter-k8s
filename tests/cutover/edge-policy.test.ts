import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../src/cli/exec.js");
import { execCapture } from "../../src/cli/exec.js";
import { restoreEdgeFailOpen } from "../../src/cutover/edge-policy.js";

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("restores the Envoy callout's fail-closed policy under a resourceVersion test", async () => {
  vi.mocked(execCapture)
    .mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        metadata: { resourceVersion: "7" },
        spec: { extProc: [{ backendRefs: [{ name: "app-routing-service" }], failOpen: true }] },
      }),
      stderr: "",
    })
    .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" });

  await restoreEdgeFailOpen("app", "apps", false, { kind: "envoy" });

  const args = vi.mocked(execCapture).mock.calls[1]![1];
  expect(args.slice(0, 5)).toEqual([
    "patch",
    "envoyextensionpolicies.gateway.envoyproxy.io",
    "app-routing-extproc",
    "-n",
    "apps",
  ]);
  expect(JSON.parse(args.at(-1)!)).toEqual([
    { op: "test", path: "/metadata/resourceVersion", value: "7" },
    { op: "add", path: "/spec/extProc/0/failOpen", value: false },
  ]);
});

it("does not patch a fail-closed Envoy policy when the API omits the default", async () => {
  vi.mocked(execCapture).mockResolvedValueOnce({
    exitCode: 0,
    stderr: "",
    stdout: JSON.stringify({
      metadata: { resourceVersion: "12" },
      spec: { extProc: [{ backendRefs: [{ name: "app-routing-service" }] }] },
    }),
  });
  await restoreEdgeFailOpen("app", "apps", false, { kind: "envoy" });
  expect(vi.mocked(execCapture)).toHaveBeenCalledTimes(1);
});

it("restores the GKE callout policy without replacing forwarding rules", async () => {
  vi.stubEnv("KUBERNETES_SERVICE_HOST", "test");
  const extension = {
    service: "projects/my-project/global/backendServices/app-routing-service",
    failOpen: true,
  };
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ access_token: "synthetic-test-token" }))
    .mockResolvedValueOnce(
      Response.json({
        forwardingRules: ["existing"],
        extensionChains: [{ extensions: [extension] }],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ name: "projects/my-project/locations/global/operations/test", done: true }),
    );
  vi.stubGlobal("fetch", fetcher);

  await restoreEdgeFailOpen("app", "apps", false, {
    kind: "gke",
    projectId: "my-project",
    extensionName: "app-traffic-ext",
  });

  const [url, request] = fetcher.mock.calls[2]!;
  expect(url).toMatch(/app-traffic-ext\?updateMask=extensionChains$/);
  expect(request.method).toBe("PATCH");
  expect(JSON.parse(request.body)).toEqual({
    name: "projects/my-project/locations/global/lbTrafficExtensions/app-traffic-ext",
    extensionChains: [{ extensions: [{ ...extension, failOpen: false }] }],
  });
});
