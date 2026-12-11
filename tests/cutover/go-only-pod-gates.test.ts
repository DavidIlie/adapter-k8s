// tests/cutover/go-only-pod-gates.test.ts
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/cli/exec.js", () => ({
  execCapture: vi.fn(),
  execCaptureStdin: vi.fn(),
  EXEC_TIMEOUTS: { kubectl: 30_000 },
}));
vi.mock("../../src/cutover/retention-expiry.js", () => ({
  setRetentionExpiry: vi.fn(),
}));
import { execCapture, execCaptureStdin } from "../../src/cli/exec.js";
import { prepareRetention } from "../../src/cutover/retention.js";
import { inventorySignature } from "../../src/retention.js";
import {
  internalSecretName,
  INTERNAL_SECRET_KEY,
} from "../../src/emit/templates/internal-secret.js";
import { retentionName } from "../../src/emit/templates/retention.js";

describe("cutover retention with Go-only distroless pods", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("skips kubectl exec node probes on distroless Go-only pods in waitForIndex", async () => {
    const release = "demo";
    const ns = "default";
    const incoming = "b2";
    const outgoing = "b1";
    const secretIn = "a".repeat(64);
    const secretOut = "b".repeat(64);

    const makeInventoryCm = (buildId: string, secret: string) => {
      const payload = JSON.stringify({
        buildId,
        deploymentId: buildId,
        defaultPool: "web",
        pools: ["go", "web"],
        gracePeriodSeconds: 300,
        assets: [],
        actions: [],
      });
      return {
        metadata: {
          name: retentionName(release, buildId),
          labels: { "app.kubernetes.io/name": release },
        },
        data: {
          "inventory.json": payload,
          signature: inventorySignature(payload, secret),
        },
      };
    };

    const execCalls: string[][] = [];
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      execCalls.push(args);
      if (args[0] === "get" && args[1] === "configmap") {
        const name = args[2];
        if (name === retentionName(release, incoming)) {
          return {
            exitCode: 0,
            stdout: JSON.stringify(makeInventoryCm(incoming, secretIn)),
            stderr: "",
          };
        }
        if (name === retentionName(release, outgoing)) {
          return {
            exitCode: 0,
            stdout: JSON.stringify(makeInventoryCm(outgoing, secretOut)),
            stderr: "",
          };
        }
        if (name === retentionName(release)) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
      }
      if (args[0] === "get" && args[1] === "secret") {
        const name = args[2];
        const secret = name === internalSecretName(release, incoming) ? secretIn : secretOut;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            data: { [INTERNAL_SECRET_KEY]: Buffer.from(secret).toString("base64") },
          }),
          stderr: "",
        };
      }
      if (args[0] === "get" && args[1] === "pods") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            items: [
              {
                metadata: {
                  name: "demo-go-b2-abc",
                  labels: {
                    "app.kubernetes.io/version": incoming,
                    "app.kubernetes.io/runtime": "go",
                  },
                },
                status: { conditions: [{ type: "Ready", status: "True" }] },
                spec: { containers: [{ name: "pool-server" }] },
              },
              {
                metadata: {
                  name: "demo-web-b2-def",
                  labels: { "app.kubernetes.io/version": incoming },
                },
                status: { conditions: [{ type: "Ready", status: "True" }] },
                spec: { containers: [{ name: "pool-server" }] },
              },
            ],
          }),
          stderr: "",
        };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    vi.mocked(execCaptureStdin).mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });

    const handle = await prepareRetention(release, ns, incoming, outgoing);
    expect(handle).not.toBeNull();

    const kubectlExecs = execCalls.filter((args) => args[0] === "exec");
    expect(kubectlExecs).toHaveLength(1);
    expect(kubectlExecs[0]![1]).toBe("demo-web-b2-def");
  });
});
