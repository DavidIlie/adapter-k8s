// tests/cli/state.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../../src/cli/exec.js");

import {
  readState,
  writeState,
  ClusterStateWriteError,
  ClusterStateReadError,
  LocalStateReadError,
  StateDisagreementError,
  StateUnavailableError,
  type AdapterState,
} from "../../src/cli/state.js";
import { execCapture, execCaptureStdin } from "../../src/cli/exec.js";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
} from "node:fs";
import path from "node:path";
import os from "node:os";

const OK = { exitCode: 0, stdout: "", stderr: "" };
const CLUSTER_ABSENT = OK;
const fail = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });

function clusterGet(
  state: unknown,
  { resourceVersion = "100" }: { resourceVersion?: string | null } = {},
) {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: "rel-adapter-state",
        ...(resourceVersion === null ? {} : { resourceVersion }),
      },
      data: { "state.json": JSON.stringify(state) },
    }),
    stderr: "",
  };
}

function writeLocal(dir: string, state: unknown): void {
  const stateDir = path.join(dir, ".k8s-adapter");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(stateDir, "state.json"), JSON.stringify(state));
}

const localState = (dir: string): AdapterState =>
  JSON.parse(readFileSync(path.join(dir, ".k8s-adapter", "state.json"), "utf-8"));

describe("state — local persistence, namespace pinning, and store selection", () => {
  let tmpDir: string;
  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-test-"));
  });
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

  it("handles absent/legacy local state, round-trips optional fields, overwrites atomically, and skips kubectl without releaseName", async () => {
    expect(await readState(tmpDir)).toBeNull();

    writeLocal(tmpDir, { buildId: "abc123", previousBuildId: null });
    const legacy = await readState(tmpDir);
    expect(legacy).toEqual({ buildId: "abc123", previousBuildId: null });
    expect(legacy!.cdnTags).toBeUndefined();

    const first: AdapterState = {
      buildId: "buildn",
      previousBuildId: "buildm",
      cdnTags: { buildn: `build-${"ab".repeat(32)}`, buildm: `build-${"cd".repeat(32)}` },
      targetPlatforms: { buildn: "linux/arm64", buildm: "linux/amd64" },
    };
    await writeState(tmpDir, { ...first, basedOnGeneration: null });
    expect(await readState(tmpDir)).toMatchObject({ ...first, generation: 1 });
    expect(readdirSync(path.join(tmpDir, ".k8s-adapter"))).toEqual(["state.json"]);
    expect(execCapture).not.toHaveBeenCalled();
    expect(execCaptureStdin).not.toHaveBeenCalled();

    await writeState(tmpDir, {
      buildId: "second",
      previousBuildId: "buildn",
      basedOnGeneration: 1,
    });
    expect(await readState(tmpDir)).toMatchObject({
      buildId: "second",
      previousBuildId: "buildn",
      generation: 2,
    });
  });

  it("pins cluster state reads and writes to the configured namespace", async () => {
    vi.mocked(execCapture).mockResolvedValue(CLUSTER_ABSENT);
    vi.mocked(execCaptureStdin).mockResolvedValue(OK);

    await readState(tmpDir, "rel", { namespace: "apps" });
    expect(vi.mocked(execCapture).mock.calls[0]![1]).toContain("apps");

    await writeState(
      tmpDir,
      { buildId: "b1", previousBuildId: null, basedOnGeneration: null },
      "rel",
      "apps",
    );
    expect(vi.mocked(execCaptureStdin).mock.calls[0]![1]).toContain("apps");
  });

  it("L13: localOnly reads skip the cluster ConfigMap even with a releaseName", async () => {
    vi.mocked(execCapture).mockResolvedValue(
      clusterGet({ buildId: "cluster-build", previousBuildId: "local-build" }),
    );
    writeLocal(tmpDir, { buildId: "local-build", previousBuildId: null });

    expect((await readState(tmpDir, "rel", { localOnly: true }))!.buildId).toBe("local-build");
    expect(execCapture).not.toHaveBeenCalled();

    expect((await readState(tmpDir, "rel"))!.buildId).toBe("cluster-build");
    expect(vi.mocked(execCapture).mock.calls[0]![1]).toContain("default");
  });
});

describe("readState — N20 fail-closed & tampering guards", () => {
  let tmpDir: string;
  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-n20-"));
  });
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

  it("keys absence on --ignore-not-found (bounded timeout) and falls back to local state when absent", async () => {
    vi.mocked(execCapture).mockResolvedValue(CLUSTER_ABSENT);
    expect(await readState(tmpDir, "rel")).toBeNull();
    expect(vi.mocked(execCapture).mock.calls[0]![1]).toEqual(
      expect.arrayContaining(["--ignore-not-found", "json"]),
    );
    expect(vi.mocked(execCapture).mock.calls[0]![2]).toMatchObject({
      timeoutMs: expect.any(Number),
    });

    writeLocal(tmpDir, { buildId: "local-only", previousBuildId: null });
    expect((await readState(tmpDir, "rel"))!.buildId).toBe("local-only");
  });

  it("throws ClusterStateReadError on non-zero exit, corrupt JSON, missing state.json, or invalid shape", async () => {
    vi.mocked(execCapture)
      .mockResolvedValueOnce(
        fail('Error from server (Forbidden): configmaps "rel-adapter-state" is forbidden'),
      )
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          metadata: { name: "rel-adapter-state", resourceVersion: "9" },
          data: { "state.json": "{not json" },
        }),
        stderr: "",
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ metadata: { name: "rel-adapter-state", resourceVersion: "9" } }),
        stderr: "",
      })
      .mockResolvedValueOnce(clusterGet({ nope: true }));

    const err = await readState(tmpDir, "rel").catch((e) => e);
    expect(err).toBeInstanceOf(ClusterStateReadError);
    expect(err.message).toMatch(/NOT "no deploys yet"/);
    await expect(readState(tmpDir, "rel")).rejects.toBeInstanceOf(ClusterStateReadError);
    await expect(readState(tmpDir, "rel")).rejects.toThrow(/carries no "state.json"/);
    await expect(readState(tmpDir, "rel")).rejects.toThrow(/missing a string "buildId"/);
  });

  it("throws LocalStateReadError (StateUnavailableError) on an unparseable local state file", async () => {
    writeLocal(tmpDir, "x");
    writeFileSync(path.join(tmpDir, ".k8s-adapter", "state.json"), "{truncated");
    const err = await readState(tmpDir).catch((e) => e);
    expect(err).toBeInstanceOf(LocalStateReadError);
    expect(err).toBeInstanceOf(StateUnavailableError);
  });

  it("rejects tampered routingImageDigests values or keys on both local and cluster reads", async () => {
    vi.mocked(execCapture).mockResolvedValue(CLUSTER_ABSENT);
    const validDigest = `sha256:${"a".repeat(64)}`;
    for (const routingImageDigests of [
      { buildm: "attacker.io/x@latest" },
      { 'bad"\nkey': validDigest },
    ]) {
      writeLocal(tmpDir, { buildId: "buildn", previousBuildId: "buildm", routingImageDigests });
      await expect(readState(tmpDir)).rejects.toBeInstanceOf(LocalStateReadError);
    }

    writeLocal(tmpDir, {
      buildId: "buildn",
      previousBuildId: "buildm",
      routingImageDigests: { buildm: validDigest },
    });
    await expect(readState(tmpDir)).resolves.toMatchObject({ buildId: "buildn" });

    vi.mocked(execCapture).mockResolvedValue(
      clusterGet({
        buildId: "buildn",
        previousBuildId: "buildm",
        routingImageDigests: { buildm: "not-a-digest" },
      }),
    );
    await expect(readState(tmpDir, "rel")).rejects.toThrow(/routingImageDigests/);
  });
});

describe("readState & writeState — N21 newest-state-wins reconciliation", () => {
  let tmpDir: string;
  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-n21-"));
  });
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

  it("prefers whichever copy has the higher generation (failed-mirror recovery & cluster updates)", async () => {
    vi.mocked(execCapture)
      .mockResolvedValueOnce(clusterGet({ buildId: "A", previousBuildId: "A0", generation: 4 }))
      .mockResolvedValueOnce(clusterGet({ buildId: "C", previousBuildId: "B", generation: 9 }));

    writeLocal(tmpDir, { buildId: "B", previousBuildId: "A", generation: 5 });
    expect((await readState(tmpDir, "rel"))!.buildId).toBe("B");

    writeLocal(tmpDir, { buildId: "B", previousBuildId: "A", generation: 8 });
    expect((await readState(tmpDir, "rel"))!.buildId).toBe("C");
  });

  it("reconciles legacy generationless states via build chain or identical pointers, and refuses unexplained disagreement", async () => {
    vi.mocked(execCapture)
      .mockResolvedValueOnce(clusterGet({ buildId: "A", previousBuildId: "A0" }))
      .mockResolvedValueOnce(clusterGet({ buildId: "A", previousBuildId: "B" }))
      .mockResolvedValueOnce(
        clusterGet({ buildId: "B", previousBuildId: "A", cdnTags: { B: "build-x" } }),
      )
      .mockResolvedValueOnce(clusterGet({ buildId: "A", previousBuildId: "A0" }));

    writeLocal(tmpDir, { buildId: "B", previousBuildId: "A" });
    expect((await readState(tmpDir, "rel"))!.buildId).toBe("B");

    writeLocal(tmpDir, { buildId: "B", previousBuildId: "A0" });
    expect((await readState(tmpDir, "rel"))!.buildId).toBe("A");

    writeLocal(tmpDir, { buildId: "B", previousBuildId: "A" });
    expect(await readState(tmpDir, "rel")).toMatchObject({
      buildId: "B",
      cdnTags: { B: "build-x" },
    });

    writeLocal(tmpDir, { buildId: "B", previousBuildId: "B0" });
    const err = await readState(tmpDir, "rel").catch((e) => e);
    expect(err).toBeInstanceOf(StateDisagreementError);
    expect(err.message).toMatch(/neither is provably newer/);
  });

  it("writeState stamps a monotonic generation above both copies plus updatedAt", async () => {
    vi.mocked(execCapture).mockResolvedValue(
      clusterGet({ buildId: "B", previousBuildId: "A", generation: 7 }),
    );
    vi.mocked(execCaptureStdin).mockResolvedValue(OK);
    writeLocal(tmpDir, { buildId: "B", previousBuildId: "A", generation: 3 });

    await writeState(tmpDir, { buildId: "C", previousBuildId: "B", basedOnGeneration: 7 }, "rel");
    expect(localState(tmpDir).generation).toBe(8);
    expect(localState(tmpDir).updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const applied = JSON.parse(vi.mocked(execCaptureStdin).mock.calls[0]![2] as string);
    expect(JSON.parse(applied.data["state.json"]).generation).toBe(8);
  });
});

describe("writeState — N22/N23/S19 concurrency and transport invariants", () => {
  let tmpDir: string;
  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-n23-"));
    vi.mocked(execCaptureStdin).mockResolvedValue(OK);
  });
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

  it("N22/N23: replaces existing ConfigMap via stdin JSON with resourceVersion precondition and timeout", async () => {
    vi.mocked(execCapture).mockResolvedValue(
      clusterGet({ buildId: "B", previousBuildId: "A" }, { resourceVersion: "4242" }),
    );
    await writeState(
      tmpDir,
      { buildId: "C", previousBuildId: "B", basedOnGeneration: null },
      "rel",
    );

    expect(vi.mocked(execCaptureStdin)).toHaveBeenCalledTimes(1);
    const [cmd, args, stdin, opts] = vi.mocked(execCaptureStdin).mock.calls[0]!;
    expect(cmd).toBe("kubectl");
    expect(args[0]).toBe("replace");
    expect(args).toEqual(expect.arrayContaining(["-f", "-", "default"]));
    expect(args.join(" ")).not.toContain("state.json");
    expect(opts).toMatchObject({ timeoutMs: expect.any(Number) });
    const parsed = JSON.parse(stdin as string);
    expect(parsed.kind).toBe("ConfigMap");
    expect(parsed.metadata.resourceVersion).toBe("4242");
  });

  it("N23/N30: creates ConfigMap with adapter labels when absent and round-trips unretainedManifestBuilds", async () => {
    vi.mocked(execCapture).mockResolvedValue(CLUSTER_ABSENT);
    await writeState(
      tmpDir,
      {
        buildId: "C",
        previousBuildId: "B",
        unretainedManifestBuilds: ["B"],
        basedOnGeneration: null,
      },
      "rel",
    );

    const [, args, stdin] = vi.mocked(execCaptureStdin).mock.calls[0]!;
    expect(args[0]).toBe("create");
    const parsed = JSON.parse(stdin as string);
    expect(parsed.metadata.resourceVersion).toBeUndefined();
    expect(parsed.metadata.labels).toMatchObject({
      "app.kubernetes.io/name": "rel",
      "app.kubernetes.io/managed-by": "adapter-k8s",
    });
    expect(localState(tmpDir).unretainedManifestBuilds).toEqual(["B"]);
  });

  it("N23: distinguishes a concurrent resourceVersion conflict from an ordinary write failure", async () => {
    let reads = 0;
    vi.mocked(execCapture).mockImplementation(async () =>
      clusterGet(
        { buildId: "B", previousBuildId: "A" },
        { resourceVersion: ++reads === 1 ? "100" : "101" },
      ),
    );
    vi.mocked(execCaptureStdin).mockResolvedValueOnce(
      fail("Operation cannot be fulfilled on configmaps: the object has been modified"),
    );

    const concurrentErr = await writeState(
      tmpDir,
      { buildId: "C", previousBuildId: "B", basedOnGeneration: null },
      "rel",
    ).catch((e) => e);
    expect(concurrentErr).toBeInstanceOf(ClusterStateWriteError);
    expect(concurrentErr.concurrent).toBe(true);
    expect(concurrentErr.message).toMatch(/modified by ANOTHER deploy or rollback.*100 → 101/s);

    vi.mocked(execCapture).mockResolvedValue(
      clusterGet({ buildId: "B", previousBuildId: "A" }, { resourceVersion: "100" }),
    );
    vi.mocked(execCaptureStdin).mockResolvedValueOnce(
      fail("error: failed to create configmap: quota exceeded"),
    );

    const ordinaryErr = await writeState(
      tmpDir,
      { buildId: "C", previousBuildId: "B", basedOnGeneration: null },
      "rel",
    ).catch((e) => e);
    expect(ordinaryErr).toBeInstanceOf(ClusterStateWriteError);
    expect(ordinaryErr.concurrent).toBe(false);
    expect(ordinaryErr.message).toMatch(/quota exceeded/);
  });

  it("S19: refuses to commit over a moved generation without touching cluster or advancing local state", async () => {
    vi.mocked(execCapture).mockResolvedValue(
      clusterGet({ buildId: "B", previousBuildId: "A", generation: 6 }),
    );
    writeLocal(tmpDir, { buildId: "A", previousBuildId: null, generation: 5 });

    const err = await writeState(
      tmpDir,
      { buildId: "C", previousBuildId: "A", basedOnGeneration: 5 },
      "rel",
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ClusterStateWriteError);
    expect(err.concurrent).toBe(true);
    expect(err.message).toMatch(/generation 6/);
    expect(vi.mocked(execCaptureStdin)).not.toHaveBeenCalled();
    expect(localState(tmpDir)).toMatchObject({ buildId: "A", generation: 5 });
  });
});

describe("state — clusterOnly (the cutover Job's single store)", () => {
  let tmpDir: string;
  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-cluster-only-"));
    vi.mocked(execCaptureStdin).mockResolvedValue(OK);
  });
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

  it("reads only the cluster ConfigMap (ignoring corrupt local state), pins namespace, and enforces N20", async () => {
    writeLocal(tmpDir, "x");
    writeFileSync(path.join(tmpDir, ".k8s-adapter", "state.json"), "{truncated");
    vi.mocked(execCapture)
      .mockResolvedValueOnce(clusterGet({ buildId: "cluster-build", previousBuildId: "older" }))
      .mockResolvedValueOnce(fail("Error from server (Forbidden): configmaps is forbidden"))
      .mockResolvedValueOnce(CLUSTER_ABSENT);

    const state = await readState(tmpDir, "rel", { clusterOnly: true, namespace: "apps" });
    expect(state).toMatchObject({ buildId: "cluster-build", previousBuildId: "older" });
    expect(vi.mocked(execCapture).mock.calls[0]![1]).toEqual(
      expect.arrayContaining(["--ignore-not-found", "apps"]),
    );
    await expect(readState(tmpDir, "rel")).rejects.toBeInstanceOf(LocalStateReadError);
    await expect(readState(tmpDir, "rel", { clusterOnly: true })).rejects.toBeInstanceOf(
      ClusterStateReadError,
    );
    expect(await readState(tmpDir, "rel", { clusterOnly: true })).toBeNull();
  });

  it("rejects missing releaseName or mutual exclusion with localOnly before any I/O", async () => {
    await expect(readState(tmpDir, undefined, { clusterOnly: true })).rejects.toThrow(
      /clusterOnly requires releaseName/,
    );
    await expect(
      writeState(
        tmpDir,
        { buildId: "C", previousBuildId: "B", basedOnGeneration: null },
        undefined,
        "default",
        {
          clusterOnly: true,
        },
      ),
    ).rejects.toThrow(/clusterOnly requires releaseName/);
    await expect(readState(tmpDir, "rel", { clusterOnly: true, localOnly: true })).rejects.toThrow(
      /mutually exclusive/,
    );
    expect(vi.mocked(execCapture)).not.toHaveBeenCalled();
    expect(vi.mocked(execCaptureStdin)).not.toHaveBeenCalled();
    expect(existsSync(path.join(tmpDir, ".k8s-adapter", "state.json"))).toBe(false);
  });

  it("writes only to the cluster with resourceVersion, monotonic generation, and S19/N23 concurrency guards", async () => {
    vi.mocked(execCapture).mockResolvedValueOnce(
      clusterGet(
        { buildId: "B", previousBuildId: "A", generation: 7 },
        { resourceVersion: "4242" },
      ),
    );
    await writeState(
      tmpDir,
      { buildId: "C", previousBuildId: "B", basedOnGeneration: 7 },
      "rel",
      "default",
      {
        clusterOnly: true,
      },
    );
    expect(existsSync(path.join(tmpDir, ".k8s-adapter"))).toBe(false);
    const [, args, stdin] = vi.mocked(execCaptureStdin).mock.calls[0]!;
    expect(args[0]).toBe("replace");
    const parsed = JSON.parse(stdin as string);
    expect(parsed.metadata.resourceVersion).toBe("4242");
    expect(JSON.parse(parsed.data["state.json"])).toMatchObject({ buildId: "C", generation: 8 });

    vi.mocked(execCaptureStdin).mockClear();
    vi.mocked(execCapture).mockResolvedValueOnce(
      clusterGet({ buildId: "B", previousBuildId: "A", generation: 6 }),
    );
    const s19Err = await writeState(
      tmpDir,
      { buildId: "C", previousBuildId: "A", basedOnGeneration: 5 },
      "rel",
      "default",
      { clusterOnly: true },
    ).catch((e) => e);
    expect(s19Err).toBeInstanceOf(ClusterStateWriteError);
    expect(s19Err.concurrent).toBe(true);
    expect(s19Err.message).toMatch(/generation 6/);
    expect(vi.mocked(execCaptureStdin)).not.toHaveBeenCalled();
    expect(existsSync(path.join(tmpDir, ".k8s-adapter"))).toBe(false);
  });

  it("INVERTED recovery: failed pre-write cluster read writes nothing in clusterOnly, vs local floor write in dual-store", async () => {
    vi.mocked(execCapture).mockResolvedValue(fail("Unable to connect to the server"));

    await expect(
      writeState(
        tmpDir,
        { buildId: "C", previousBuildId: "B", basedOnGeneration: 7 },
        "rel",
        "default",
        {
          clusterOnly: true,
        },
      ),
    ).rejects.toBeInstanceOf(ClusterStateWriteError);
    expect(vi.mocked(execCaptureStdin)).not.toHaveBeenCalled();
    expect(existsSync(path.join(tmpDir, ".k8s-adapter"))).toBe(false);

    await expect(
      writeState(tmpDir, { buildId: "C", previousBuildId: "B", basedOnGeneration: 7 }, "rel"),
    ).rejects.toBeInstanceOf(ClusterStateWriteError);
    expect(vi.mocked(execCaptureStdin)).not.toHaveBeenCalled();
    expect(localState(tmpDir)).toMatchObject({ buildId: "C", generation: 8 });
  });
});
