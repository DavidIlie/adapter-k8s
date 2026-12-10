import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/cli/exec.js");
vi.mock("../../src/cli/state.js");
vi.mock("../../src/cli/composition-plan.js");
vi.mock("../../src/cutover/run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cutover/run.js")>();
  return { ...actual, runRevert: vi.fn() };
});

import { execCapture } from "../../src/cli/exec.js";
import { readState, type AdapterState } from "../../src/cli/state.js";
import { loadDeployedCompositionPlan } from "../../src/cli/composition-plan.js";
import { runRevert } from "../../src/cutover/run.js";
import { jobMain } from "../../src/cutover/job-main.js";
import { isAlreadyPromoted, readJobEmitMetadata } from "../../src/cutover/from-cluster.js";
import { internalSecretName } from "../../src/emit/templates/internal-secret.js";
import { poolResourceNames } from "../../src/emit/templates/utils.js";

const RELEASE = "my-app";
const NAMESPACE = "default";
const CURRENT = "buildB";
const TARGET = "buildA";

let tmpDir: string;

function writeRollbackMetadata(overrides: Record<string, unknown> = {}): string {
  const p = path.join(tmpDir, "emit-metadata.json");
  writeFileSync(
    p,
    JSON.stringify(
      {
        emitVersion: 1,
        buildId: TARGET,
        previousBuildId: CURRENT,
        releaseName: RELEASE,
        namespace: NAMESPACE,
        registry: "ghcr.io/example",
        digests: {},
        cdnTag: `build-${"0".repeat(64)}`,
        poolTopology: ["ssr"],
        defaultPool: "ssr",
        targetPlatforms: { [TARGET]: "linux/amd64" },
        secretsMode: "sops",
        cutover: "job",
        cutoverContractVersion: 2,
        cutoverCapabilities: ["rollback-v1"],
        rollback: { fromBuildId: CURRENT, toBuildId: TARGET, sequence: 1 },
        hasRouteExtJob: false,
        hasEnvoyExtensionPolicy: false,
        cdnEnabled: false,
        hasPortableOrigin: false,
        hasRoutingTier: false,
        hasHealthCheckPolicy: false,
        ...overrides,
      },
      null,
      2,
    ),
  );
  return p;
}

function baseState(overrides: Partial<AdapterState> = {}): AdapterState {
  return {
    buildId: CURRENT,
    previousBuildId: TARGET,
    poolTopologies: { [CURRENT]: ["ssr"], [TARGET]: ["ssr"] },
    defaultPools: { [CURRENT]: "ssr", [TARGET]: "ssr" },
    targetPlatforms: { [CURRENT]: "linux/amd64", [TARGET]: "linux/amd64" },
    generation: 4,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-rollback-job-"));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("readJobEmitMetadata rollback validation", () => {
  it("parses a valid rollback block and rejects tampered rollback metadata", () => {
    const valid = readJobEmitMetadata(writeRollbackMetadata());
    expect(valid.rollback).toEqual({ fromBuildId: CURRENT, toBuildId: TARGET, sequence: 1 });

    expect(() =>
      readJobEmitMetadata(
        writeRollbackMetadata({
          rollback: { fromBuildId: CURRENT, toBuildId: "otherBuild", sequence: 1 },
        }),
      ),
    ).toThrow(/rollback\.toBuildId.*does not match buildId/);

    expect(() =>
      readJobEmitMetadata(
        writeRollbackMetadata({
          previousBuildId: TARGET,
          rollback: { fromBuildId: TARGET, toBuildId: TARGET, sequence: 1 },
        }),
      ),
    ).toThrow(/both name/);

    expect(() =>
      readJobEmitMetadata(
        writeRollbackMetadata({
          rollback: { fromBuildId: CURRENT, toBuildId: TARGET, sequence: 0 },
        }),
      ),
    ).toThrow(/positive integer/);

    // enforce emitVersion and cutoverContractVersion bounds for future readers.
    expect(() => readJobEmitMetadata(writeRollbackMetadata({ emitVersion: 99 }))).toThrow(
      /unsupported emitVersion/,
    );
    expect(() => readJobEmitMetadata(writeRollbackMetadata({ emitVersion: undefined }))).toThrow(
      /unsupported emitVersion/,
    );
    expect(() =>
      readJobEmitMetadata(writeRollbackMetadata({ cutoverContractVersion: 99 })),
    ).toThrow(/unsupported cutoverContractVersion/);
    expect(() =>
      readJobEmitMetadata(writeRollbackMetadata({ cutoverContractVersion: undefined })),
    ).toThrow(/without cutoverContractVersion >= 2/);

    // rollback.fromBuildId must match previousBuildId.
    expect(() =>
      readJobEmitMetadata(
        writeRollbackMetadata({
          previousBuildId: "differentBuild",
          rollback: { fromBuildId: CURRENT, toBuildId: TARGET, sequence: 1 },
        }),
      ),
    ).toThrow(/rollback\.fromBuildId.*does not match previousBuildId/);
  });
});

const svcSelector = (opts: { name?: string; component?: string; version?: string }) => ({
  exitCode: 0,
  stdout: JSON.stringify({
    kind: "Service",
    spec: {
      selector: {
        ...(opts.name !== undefined ? { "app.kubernetes.io/name": opts.name } : {}),
        ...(opts.component !== undefined ? { "app.kubernetes.io/component": opts.component } : {}),
        ...(opts.version !== undefined ? { "app.kubernetes.io/version": opts.version } : {}),
      },
    },
  }),
  stderr: "",
});

describe("jobMain forward rollback execution", () => {
  it("verifies retained Deployment + dispatch Secret, runs runRevert in cluster-only mode, and clears cutover pending", async () => {
    const metaPath = writeRollbackMetadata();
    vi.mocked(readState).mockResolvedValue(baseState());
    vi.mocked(runRevert).mockResolvedValue(undefined);
    const targetDepName = poolResourceNames(RELEASE, "ssr", TARGET).deployment;
    const targetSecretName = internalSecretName(RELEASE, TARGET);

    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: CURRENT.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "deployment" && args[2] === targetDepName) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            spec: {
              template: {
                spec: {
                  containers: [
                    {
                      name: "pool-server",
                      env: [
                        {
                          name: "INTERNAL_HEADER_SECRET",
                          valueFrom: { secretKeyRef: { name: targetSecretName, key: "secret" } },
                        },
                      ],
                    },
                  ],
                },
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "get" && args[1] === "secret" && args[2] === targetSecretName) {
        return { exitCode: 0, stdout: `secret/${targetSecretName}\n`, stderr: "" };
      }
      if (args[0] === "get" && args[1] === "hpa") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "annotate" && args[1] === "service") {
        return { exitCode: 0, stdout: "service/my-app-ssr annotated\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    });

    const code = await jobMain({
      EMIT_METADATA_PATH: metaPath,
      RELEASE_NAME: RELEASE,
      NAMESPACE,
    });
    expect(code).toBe(0);
    expect(vi.mocked(runRevert)).toHaveBeenCalledWith(
      expect.objectContaining({
        stateStore: "cluster-only",
        releaseName: RELEASE,
        namespace: NAMESPACE,
        currentBuildId: CURRENT,
        previousBuildId: TARGET,
        poolNames: ["ssr"],
        currentPoolNames: ["ssr"],
      }),
    );
    expect(vi.mocked(execCapture)).toHaveBeenCalledWith(
      "kubectl",
      ["annotate", "service", `${RELEASE}-ssr`, "-n", NAMESPACE, "adapter-k8s.io/cutover-"],
      expect.any(Object),
    );
  });

  it("refuses BEFORE calling runRevert when the retained target Deployment was deleted", async () => {
    const metaPath = writeRollbackMetadata();
    vi.mocked(readState).mockResolvedValue(baseState());
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: CURRENT.toLowerCase() });
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/retained Deployment .* no longer exists/);
    expect(vi.mocked(runRevert)).not.toHaveBeenCalled();
  });

  it("refuses BEFORE calling runRevert when the target build's dispatch Secret is missing", async () => {
    const metaPath = writeRollbackMetadata();
    vi.mocked(readState).mockResolvedValue(baseState());
    const targetDepName = poolResourceNames(RELEASE, "ssr", TARGET).deployment;
    const targetSecretName = internalSecretName(RELEASE, TARGET);

    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: CURRENT.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "deployment" && args[2] === targetDepName) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            spec: {
              template: {
                spec: {
                  containers: [
                    {
                      name: "pool-server",
                      env: [
                        {
                          name: "INTERNAL_HEADER_SECRET",
                          valueFrom: { secretKeyRef: { name: targetSecretName, key: "secret" } },
                        },
                      ],
                    },
                  ],
                },
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "get" && args[1] === "secret") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });

    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/retained dispatch Secret .* is missing/);
    expect(vi.mocked(runRevert)).not.toHaveBeenCalled();
  });

  it("refuses BEFORE calling runRevert when cluster state no longer retains the target build", async () => {
    const metaPath = writeRollbackMetadata();
    vi.mocked(readState).mockResolvedValue(
      baseState({ buildId: CURRENT, previousBuildId: "buildOther" }),
    );

    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/is not the retained rollback target/);
    expect(vi.mocked(runRevert)).not.toHaveBeenCalled();
  });

  it("refuses stale B->A rollback Job after a later forward deploy A->C (cluster serving C, previous A)", async () => {
    const metaPath = writeRollbackMetadata();
    vi.mocked(readState).mockResolvedValue(
      baseState({ buildId: "buildC", previousBuildId: TARGET }),
    );

    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/not expected source build "buildB"/);
    expect(vi.mocked(runRevert)).not.toHaveBeenCalled();
  });

  it("refuses BEFORE runRevert when a stable Service (including portable origin) is missing or disagrees on version, component, or release name", async () => {
    const metaPath = writeRollbackMetadata({ hasPortableOrigin: true, previousDefaultPool: "ssr" });
    vi.mocked(readState).mockResolvedValue(baseState());

    // 1. Pool Service matches, but portable origin Service is missing -> refused!
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: CURRENT.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-origin`) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });
    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/required stable Service "my-app-origin" is missing/);
    expect(vi.mocked(runRevert)).not.toHaveBeenCalled();

    // 2. Portable origin Service selects a different build -> refused!
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: CURRENT.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-origin`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: "buildc" });
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });
    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/my-app-origin.*version="buildc"/);
    expect(vi.mocked(runRevert)).not.toHaveBeenCalled();

    // 3. Portable origin Service has matching version but WRONG or MISSING component -> refused!
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: CURRENT.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-origin`) {
        return svcSelector({
          name: RELEASE,
          component: "wrong-pool",
          version: CURRENT.toLowerCase(),
        });
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });
    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/my-app-origin.*component="wrong-pool"/);

    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: CURRENT.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-origin`) {
        return svcSelector({ name: RELEASE, version: CURRENT.toLowerCase() });
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });
    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/my-app-origin.*component=""/);

    // 4. Pool Service has wrong app.kubernetes.io/name -> refused!
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: "other-app", component: "ssr", version: CURRENT.toLowerCase() });
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });
    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/my-app-ssr.*name="other-app"/);
    expect(vi.mocked(runRevert)).not.toHaveBeenCalled();

    // 5. Live pool topology changed between serving and target builds -> refused!
    vi.mocked(readState).mockResolvedValue(
      baseState({
        poolTopologies: { [CURRENT]: ["ssr"], [TARGET]: ["ssr", "worker"] },
      }),
    );
    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/pool topology changed/);
    expect(vi.mocked(runRevert)).not.toHaveBeenCalled();
  });

  it("isAlreadyPromoted checks portable origin Service name, non-empty component, and version", async () => {
    // Wrong version on origin -> false.
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: TARGET.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-origin`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: CURRENT.toLowerCase() });
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });
    expect(
      await isAlreadyPromoted({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        buildId: TARGET,
        pools: ["ssr"],
        state: baseState({ buildId: TARGET, previousBuildId: CURRENT }),
        originDefaultPool: "ssr",
      }),
    ).toBe(false);

    // Missing/empty component on origin -> false!
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: TARGET.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-origin`) {
        return svcSelector({ name: RELEASE, version: TARGET.toLowerCase() });
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });
    expect(
      await isAlreadyPromoted({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        buildId: TARGET,
        pools: ["ssr"],
        state: baseState({ buildId: TARGET, previousBuildId: CURRENT }),
        originDefaultPool: "ssr",
      }),
    ).toBe(false);

    // Exact match on name, component, and version -> true!
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: TARGET.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-origin`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: TARGET.toLowerCase() });
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });
    expect(
      await isAlreadyPromoted({
        releaseName: RELEASE,
        namespace: NAMESPACE,
        buildId: TARGET,
        pools: ["ssr"],
        state: baseState({ buildId: TARGET, previousBuildId: CURRENT }),
        originDefaultPool: "ssr",
      }),
    ).toBe(true);
  });

  it("refuses BEFORE calling runRevert when composed target's composition-plan ConfigMap is missing", async () => {
    const metaPath = writeRollbackMetadata({ hasPortableOrigin: true, previousDefaultPool: "ssr" });
    vi.mocked(readState).mockResolvedValue(baseState());
    vi.mocked(loadDeployedCompositionPlan).mockResolvedValue(null);
    const targetDepName = poolResourceNames(RELEASE, "ssr", TARGET).deployment;
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (
        args[0] === "get" &&
        args[1] === "service" &&
        (args[2] === `${RELEASE}-ssr` || args[2] === `${RELEASE}-origin`)
      ) {
        return svcSelector({ name: RELEASE, component: "ssr", version: CURRENT.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "deployment" && args[2] === targetDepName) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ spec: { template: { spec: { containers: [] } } } }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    await expect(
      jobMain({ EMIT_METADATA_PATH: metaPath, RELEASE_NAME: RELEASE, NAMESPACE }),
    ).rejects.toThrow(/retained composition-plan ConfigMap is missing/);
    expect(vi.mocked(runRevert)).not.toHaveBeenCalled();
  });

  it("short-circuits idempotently (exit 0) when state and live selectors already serve the rollback target", async () => {
    const metaPath = writeRollbackMetadata();
    vi.mocked(readState).mockResolvedValue(
      baseState({ buildId: TARGET, previousBuildId: CURRENT }),
    );
    vi.mocked(execCapture).mockResolvedValue(
      svcSelector({ name: RELEASE, component: "ssr", version: TARGET.toLowerCase() }),
    );

    const code = await jobMain({
      EMIT_METADATA_PATH: metaPath,
      RELEASE_NAME: RELEASE,
      NAMESPACE,
    });
    expect(code).toBe(0);
    expect(vi.mocked(runRevert)).not.toHaveBeenCalled();
  });

  it("M2: passes hasRouteExtJob and hasEnvoyExtensionPolicy to runRevert so bundles without a composition plan restore edge failure policy", async () => {
    const metaPath = writeRollbackMetadata({
      hasRouteExtJob: true,
      hasEnvoyExtensionPolicy: true,
      hasPortableOrigin: false,
      projectId: "my-gcp-project",
    });
    vi.mocked(readState).mockResolvedValue(baseState());
    vi.mocked(runRevert).mockResolvedValue(undefined);
    const targetDepName = poolResourceNames(RELEASE, "ssr", TARGET).deployment;
    const targetSecretName = internalSecretName(RELEASE, TARGET);

    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[0] === "get" && args[1] === "service" && args[2] === `${RELEASE}-ssr`) {
        return svcSelector({ name: RELEASE, component: "ssr", version: CURRENT.toLowerCase() });
      }
      if (args[0] === "get" && args[1] === "deployment" && args[2] === targetDepName) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            spec: {
              template: {
                spec: {
                  containers: [
                    {
                      name: "pool-server",
                      env: [
                        {
                          name: "INTERNAL_HEADER_SECRET",
                          valueFrom: { secretKeyRef: { name: targetSecretName, key: "secret" } },
                        },
                      ],
                    },
                  ],
                },
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "get" && args[1] === "secret" && args[2] === targetSecretName) {
        return { exitCode: 0, stdout: `secret/${targetSecretName}\n`, stderr: "" };
      }
      if (args[0] === "get" && args[1] === "hpa") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "annotate" && args[1] === "service") {
        return { exitCode: 0, stdout: "service/my-app-ssr annotated\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    });

    const code = await jobMain({
      EMIT_METADATA_PATH: metaPath,
      RELEASE_NAME: RELEASE,
      NAMESPACE,
    });
    expect(code).toBe(0);
    expect(vi.mocked(runRevert)).toHaveBeenCalledWith(
      expect.objectContaining({
        targetComposition: null,
        projectId: "my-gcp-project",
        hasRouteExtJob: true,
        hasEnvoyExtensionPolicy: true,
      }),
    );
  });
});
