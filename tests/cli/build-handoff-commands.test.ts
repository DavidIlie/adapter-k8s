// tests/cli/build-handoff-commands.test.ts
//
// Regression tests for pre-existing parity fix: `deploy` and `emulate` enforce the
// exact same nonce + `<distDir>/BUILD_ID` build-handoff check as `emit` when launching
// `npx next build`, so a conditional `adapterPath` (e.g. `USE_ADAPTER_K8S=1`) that was not
// exported can never silently ship or emulate a previous build's stale `.k8s-adapter/output/`.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../../src/cli/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/cli/exec.js")>();
  return {
    ...actual,
    execCapture: vi.fn(),
    execOrThrow: vi.fn(),
  };
});

// Keep these build-handoff tests hermetic across host Node versions (e.g. Node 24.11.1 < 24.12.0):
// `runEmulate` checks the serving runtime floor before launching `next build`, so on hosts below
// 24.12.0 the floor error would preempt the build-handoff assertions below. The runtime floor
// itself is tested directly in `tests/cli/emulate.test.ts` and `tests/next-runtime/version.test.ts`.
vi.mock("../../src/next-runtime/version.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/next-runtime/version.js")>();
  return {
    ...actual,
    checkSupportedNodeVersion: vi.fn(() => ({ supported: true as const })),
    probeScopedCaseInsensitiveRegex: vi.fn(() => true),
  };
});

import { execCapture, execOrThrow, EXEC_TIMEOUTS } from "../../src/cli/exec.js";
import { runDeploy } from "../../src/cli/deploy.js";
import { runEmulate } from "../../src/cli/emulate.js";
import { EMIT_BUILD_NONCE_ENV, EMIT_BUILD_NONCE_FILE } from "../../src/build-handoff.js";

const RELEASE = "handoff-app";
const REGISTRY = "us-central1-docker.pkg.dev/my-proj/nextjs";

describe("build-handoff verification in deploy and emulate", () => {
  let rootDir: string;
  let projectDir: string;
  let outputDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    rootDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-handoff-cmds-"));
    projectDir = path.join(rootDir, "app");
    outputDir = path.join(projectDir, ".k8s-adapter", "output");
    mkdirSync(outputDir, { recursive: true });
    mkdirSync(path.join(projectDir, ".next"), { recursive: true });
    writeFileSync(
      path.join(projectDir, ".k8s-adapter", "infrastructure.json"),
      JSON.stringify({
        releaseName: RELEASE,
        containerRegistry: REGISTRY,
        namespace: "default",
      }),
    );
    // Seed stale adapter output from an earlier build before each test.
    writeFileSync(
      path.join(outputDir, "build-metadata.json"),
      JSON.stringify({
        buildId: "stale-build-001",
        nextBuildId: "stale-build-001",
        pools: ["ssr"],
      }),
    );
    writeFileSync(path.join(projectDir, ".next", "BUILD_ID"), "stale-build-001\n");

    // Let `detectHelmUpgradeMode()` succeed without hitting a real helm binary.
    vi.mocked(execCapture).mockImplementation(async (cmd, args) => {
      if (cmd === "helm" && args[0] === "upgrade" && args.includes("--help")) {
        return { exitCode: 0, stdout: "  --create-namespace  create ns\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("deploy: invalidates stale build-metadata.json, passes nonce, and refuses when next build exits 0 without running the adapter", async () => {
    vi.mocked(execOrThrow).mockImplementationOnce(async (cmd, args, opts) => {
      expect(cmd).toBe("npx");
      expect(args).toEqual(["next", "build"]);
      expect(opts?.timeoutMs).toBe(EXEC_TIMEOUTS.build);
      expect(opts?.env?.[EMIT_BUILD_NONCE_ENV]).toMatch(/^[a-f0-9]{32}$/);
      // Stale metadata was already invalidated BEFORE next build started.
      expect(existsSync(path.join(outputDir, "build-metadata.json"))).toBe(false);
      // Simulate `next build` succeeding with `USE_ADAPTER_K8S` unset (writes BUILD_ID only).
      writeFileSync(path.join(projectDir, ".next", "BUILD_ID"), "no-adapter-build\n");
    });

    await expect(
      runDeploy({
        projectDir,
        releaseName: RELEASE,
        skipBuild: false,
        skipPush: true,
      }),
    ).rejects.toThrow(/did not publish a fresh build handoff.*Refusing to deploy stale/i);
    expect(existsSync(path.join(outputDir, "build-metadata.json"))).toBe(false);
    expect(existsSync(path.join(outputDir, EMIT_BUILD_NONCE_FILE))).toBe(false);
  });

  it("deploy: refuses nonce or BUILD_ID mismatch and clears build-metadata.json", async () => {
    vi.mocked(execOrThrow).mockImplementationOnce(async () => {
      writeFileSync(
        path.join(outputDir, "build-metadata.json"),
        JSON.stringify({ buildId: "fresh-b1", nextBuildId: "fresh-b1", pools: ["ssr"] }),
      );
      writeFileSync(path.join(outputDir, EMIT_BUILD_NONCE_FILE), "0".repeat(32) + "\n");
      writeFileSync(path.join(projectDir, ".next", "BUILD_ID"), "fresh-b1\n");
    });

    await expect(
      runDeploy({
        projectDir,
        releaseName: RELEASE,
        skipBuild: false,
        skipPush: true,
      }),
    ).rejects.toThrow(/nonce mismatch/i);
    expect(existsSync(path.join(outputDir, "build-metadata.json"))).toBe(false);
    expect(existsSync(path.join(outputDir, EMIT_BUILD_NONCE_FILE))).toBe(false);
  });

  it("deploy: accepts a valid nonce + BUILD_ID handoff and removes the ephemeral nonce marker", async () => {
    let observedNonce = "";
    vi.mocked(execOrThrow).mockImplementationOnce(async (_cmd, _args, opts) => {
      observedNonce = opts?.env?.[EMIT_BUILD_NONCE_ENV] ?? "";
      writeFileSync(
        path.join(outputDir, "build-metadata.json"),
        JSON.stringify({
          buildId: "fresh-valid-1",
          nextBuildId: "fresh-valid-1",
          pools: ["ssr"],
          defaultPool: "ssr",
          // Intentionally omit containerRegistry/namespace mismatch later or fail at topology/cluster step
          // after handoff verification so we prove handoff itself succeeded cleanly.
          namespace: "other-ns-trigger-stop",
          containerRegistry: REGISTRY,
        }),
      );
      writeFileSync(path.join(outputDir, EMIT_BUILD_NONCE_FILE), `${observedNonce}\n`);
      writeFileSync(path.join(projectDir, ".next", "BUILD_ID"), "fresh-valid-1\n");
    });

    // Advances cleanly past verifyEmitBuildHandoff into step 2's target-fingerprint check.
    await expect(
      runDeploy({
        projectDir,
        releaseName: RELEASE,
        skipBuild: false,
        skipPush: true,
      }),
    ).rejects.toThrow(/namespace/i);
    expect(observedNonce).toMatch(/^[a-f0-9]{32}$/);
    expect(existsSync(path.join(outputDir, EMIT_BUILD_NONCE_FILE))).toBe(false);
    expect(existsSync(path.join(outputDir, "build-metadata.json"))).toBe(true);
  });

  it("emulate: invalidates stale build-metadata.json, passes nonce, and refuses when next build exits 0 without running the adapter", async () => {
    vi.mocked(execOrThrow).mockImplementationOnce(async (cmd, args, opts) => {
      expect(cmd).toBe("npx");
      expect(args).toEqual(["next", "build"]);
      expect(opts?.timeoutMs).toBe(EXEC_TIMEOUTS.build);
      expect(opts?.env?.[EMIT_BUILD_NONCE_ENV]).toMatch(/^[a-f0-9]{32}$/);
      expect(opts?.env?.ADAPTER_K8S_SKIP_STAGING).toBe("1");
      expect(existsSync(path.join(outputDir, "build-metadata.json"))).toBe(false);
      writeFileSync(path.join(projectDir, ".next", "BUILD_ID"), "no-adapter-emulate\n");
    });

    await expect(runEmulate({ projectDir, skipBuild: false, port: 8080 })).rejects.toThrow(
      /did not publish a fresh build handoff.*Refusing to emulate stale/i,
    );
    expect(existsSync(path.join(outputDir, "build-metadata.json"))).toBe(false);
    expect(existsSync(path.join(outputDir, EMIT_BUILD_NONCE_FILE))).toBe(false);
  });

  it("emulate: refuses BUILD_ID mismatch after next build and clears build-metadata.json", async () => {
    vi.mocked(execOrThrow).mockImplementationOnce(async (_cmd, _args, opts) => {
      const nonce = opts?.env?.[EMIT_BUILD_NONCE_ENV] ?? "";
      writeFileSync(
        path.join(outputDir, "build-metadata.json"),
        JSON.stringify({ buildId: "emulate-b1", nextBuildId: "emulate-b1", pools: ["ssr"] }),
      );
      writeFileSync(path.join(outputDir, EMIT_BUILD_NONCE_FILE), `${nonce}\n`);
      writeFileSync(path.join(projectDir, ".next", "BUILD_ID"), "different-build-id\n");
    });

    await expect(runEmulate({ projectDir, skipBuild: false, port: 8080 })).rejects.toThrow(
      /BUILD_ID.*does not match adapter metadata.*Refusing to emulate stale/i,
    );
    expect(existsSync(path.join(outputDir, "build-metadata.json"))).toBe(false);
    expect(existsSync(path.join(outputDir, EMIT_BUILD_NONCE_FILE))).toBe(false);
  });
});
