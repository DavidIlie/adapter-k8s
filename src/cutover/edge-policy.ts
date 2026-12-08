import { setTimeout as delay } from "node:timers/promises";
import { EXEC_TIMEOUTS, execCapture } from "../cli/exec.js";
import type { CompositionPlan } from "../composition-plan/index.js";
import { assertSafeGcpResourceName, assertSafeReleaseName } from "../emit/templates/utils.js";
import { GkeBackends } from "./gke-backends.js";

export type EdgeFailurePolicy =
  | { kind: "envoy" }
  | { kind: "gke"; projectId: string; extensionName: string; optional?: boolean };

export function edgeFailurePolicy(
  plan: CompositionPlan | undefined,
  releaseName: string,
  projectId: string | undefined,
  hasRouteExtJob: boolean,
  hasEnvoyExtensionPolicy: boolean,
): EdgeFailurePolicy | undefined {
  const cloud = plan?.operations.routing.dataplane.readiness.find(
    (check) => check.kind === "gcp-traffic-extension",
  );
  if (cloud) {
    return { kind: "gke", projectId: cloud.projectId, extensionName: cloud.extensionName };
  }
  if (hasRouteExtJob && projectId) {
    return { kind: "gke", projectId, extensionName: `${releaseName}-traffic-ext` };
  }
  if (
    hasEnvoyExtensionPolicy ||
    plan?.operations.resources.objects.some((object) => object.kind === "EnvoyExtensionPolicy")
  ) {
    return { kind: "envoy" };
  }
  return undefined;
}

export async function restoreEdgeFailOpen(
  releaseName: string,
  namespace: string,
  failOpen: boolean,
  policy: EdgeFailurePolicy | undefined,
): Promise<void> {
  if (!policy) return;
  assertSafeReleaseName(releaseName);
  if (policy.kind === "gke") {
    await restoreTrafficExtension(releaseName, policy, failOpen);
    return;
  }

  const name = `${releaseName}-routing-extproc`;
  const resource = "envoyextensionpolicies.gateway.envoyproxy.io";
  const read = await execCapture(
    "kubectl",
    ["get", resource, name, "-n", namespace, "-o", "json"],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (read.exitCode !== 0)
    throw new Error(`Could not read failure policy for EnvoyExtensionPolicy ${name}`);
  const current = JSON.parse(read.stdout);
  const extension = current.spec?.extProc?.[0];
  if (
    current.spec?.extProc?.length !== 1 ||
    !extension?.backendRefs?.some(
      (ref: { name?: string }) => ref.name === `${releaseName}-routing-service`,
    ) ||
    typeof current.metadata?.resourceVersion !== "string"
  ) {
    throw new Error(
      `Cannot associate EnvoyExtensionPolicy ${name} with the release's routing tier`,
    );
  }
  if ((extension.failOpen === true) === failOpen) return;
  const patch = [
    { op: "test", path: "/metadata/resourceVersion", value: current.metadata.resourceVersion },
    { op: "add", path: "/spec/extProc/0/failOpen", value: failOpen },
  ];
  const result = await execCapture(
    "kubectl",
    ["patch", resource, name, "-n", namespace, "--type=json", "-p", JSON.stringify(patch)],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (result.exitCode !== 0)
    throw new Error(`Could not restore failure policy for EnvoyExtensionPolicy ${name}`);
}

async function restoreTrafficExtension(
  releaseName: string,
  policy: Extract<EdgeFailurePolicy, { kind: "gke" }>,
  failOpen: boolean,
): Promise<void> {
  const { projectId, extensionName } = policy;
  assertSafeGcpResourceName(extensionName, "traffic extension name");
  const auth = new GkeBackends(projectId);
  const name = `projects/${projectId}/locations/global/lbTrafficExtensions/${extensionName}`;
  const base = "https://networkservices.googleapis.com/v1/";
  const request = async (relativePath: string, method = "GET", body?: string) => {
    const token = await auth.accessToken();
    return fetch(`${base}${relativePath}`, {
      method,
      ...(body ? { body } : {}),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  };
  const current = await request(name);
  if (current.status === 404 && policy.optional) return;
  if (!current.ok)
    throw new Error(`Could not read Traffic Extension ${extensionName} (HTTP ${current.status})`);
  const { extensionChains } = (await current.json()) as {
    extensionChains?: { extensions?: { service?: string; failOpen?: boolean }[] }[];
  };
  const extension = extensionChains?.[0]?.extensions?.[0];
  // The adapter registers one callout and owns its policy. Do not replace a shared
  // extension chain or a callout that targets a different backend.
  const backend = `projects/${projectId}/global/backendServices/${releaseName}-routing-service`;
  if (
    extensionChains?.length !== 1 ||
    extensionChains[0]?.extensions?.length !== 1 ||
    (extension?.service !== backend &&
      extension?.service !== `https://www.googleapis.com/compute/v1/${backend}`)
  ) {
    throw new Error(
      `Cannot associate Traffic Extension ${extensionName} with the release's routing tier`,
    );
  }
  if ((extension.failOpen === true) === failOpen) return;
  extension.failOpen = failOpen;
  const changed = await request(
    `${name}?updateMask=extensionChains`,
    "PATCH",
    JSON.stringify({ name, extensionChains }),
  );
  if (!changed.ok)
    throw new Error(
      `Could not restore failure policy for Traffic Extension ${extensionName} (HTTP ${changed.status})`,
    );
  type Operation = { name?: string; done?: boolean; error?: unknown };
  let operation = (await changed.json()) as Operation;
  const prefix = `projects/${projectId}/locations/global/operations/`;
  const identifier = operation.name;
  if (
    typeof identifier !== "string" ||
    !identifier.startsWith(prefix) ||
    !/^[a-zA-Z0-9_-]+$/.test(identifier.slice(prefix.length))
  ) {
    throw new Error(`Traffic Extension ${extensionName} returned an invalid update operation`);
  }
  const deadline = Date.now() + EXEC_TIMEOUTS.kubectl;
  while (!operation.done && Date.now() < deadline) {
    await delay(1000);
    const status = await request(identifier);
    if (!status.ok)
      throw new Error(`Could not verify the Traffic Extension ${extensionName} update`);
    operation = (await status.json()) as Operation;
  }
  if (!operation.done || operation.error)
    throw new Error(`Traffic Extension ${extensionName} failure-policy update did not succeed`);
}
