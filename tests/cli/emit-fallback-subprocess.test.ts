// tests/cli/emit-fallback-subprocess.test.ts
//
// End-to-end regression test for `runEmit`'s fallback `npx next build` MUST
// actually deliver `ADAPTER_K8S_EMIT_BUILD_NONCE` across the real OS subprocess boundary
// (`execOrThrow` -> streaming `exec` -> `spawn(..., { shell: false, env })`).
//
// Deliberately does NOT mock `src/cli/exec.js`, so any regression that drops `options.env`
// in the streaming `exec()` path fails immediately.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../../src/pipeline/digests.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/pipeline/digests.js")>();
  return {
    ...actual,
    resolveDeployImageDigests: vi.fn().mockResolvedValue({
      ssr: `sha256:${"a".repeat(64)}`,
      routingService: `sha256:${"b".repeat(64)}`,
    }),
  };
});

import { runEmit } from "../../src/cli/emit.js";
import { EMIT_BUILD_NONCE_ENV, EMIT_BUILD_NONCE_FILE } from "../../src/build-handoff.js";

const RELEASE = "demo";
const REGISTRY = "us-central1-docker.pkg.dev/my-proj/nextjs";

describe("runEmit fallback next build across real OS subprocess boundary (unmocked exec)", () => {
  let rootDir: string;
  let projectDir: string;
  let binDir: string;
  let savedPath: string | undefined;
  let savedUseAdapter: string | undefined;

  function writeFakeNpxShim(): void {
    const scriptPath = path.join(binDir, "fake-npx.cjs");
    writeFileSync(
      scriptPath,
      `
const fs = require("node:fs");
const path = require("node:path");
const cwd = process.cwd();
const outDir = path.join(cwd, ".k8s-adapter", "output");
const nextDir = path.join(cwd, ".next");
fs.mkdirSync(nextDir, { recursive: true });

if (process.env.USE_ADAPTER_K8S !== "1") {
  // Simulate next.config gating adapterPath behind USE_ADAPTER_K8S=1: writes new BUILD_ID only.
  fs.writeFileSync(path.join(nextDir, "BUILD_ID"), "build-without-adapter\\n");
  process.exit(0);
}

const buildId = "build-fresh-subproc";
fs.writeFileSync(path.join(nextDir, "BUILD_ID"), buildId + "\\n");
fs.mkdirSync(path.join(outDir, "chart", "templates"), { recursive: true });
fs.mkdirSync(path.join(outDir, "pools", "ssr"), { recursive: true });
fs.writeFileSync(path.join(outDir, "chart", "Chart.yaml"), "apiVersion: v2\\nname: demo\\nversion: 0.1.0\\n");
fs.writeFileSync(
  path.join(outDir, "chart", "values.yaml"),
  JSON.stringify({
    releaseName: ${JSON.stringify(RELEASE)},
    activeBuildId: buildId,
    activeDefaultPool: "ssr",
    global: {
      image: { registry: ${JSON.stringify(REGISTRY)}, tag: buildId },
      networkPolicy: { strict: true, nodeCidrs: ["10.0.0.0/16"], podCidrs: [] },
    },
    pools: { ssr: { image: {} } },
    routingService: { image: {} },
    imageDigests: {},
  }, null, 2),
);
fs.writeFileSync(path.join(outDir, "chart", "templates", "ssr-deployment.yaml"), "kind: Deployment\\n");
fs.writeFileSync(path.join(outDir, "routing-manifest.json"), JSON.stringify({ buildId }));
fs.writeFileSync(path.join(outDir, "pools", "ssr", "Dockerfile"), "FROM node:24-slim\\n");
fs.writeFileSync(
  path.join(outDir, "build-metadata.json"),
  JSON.stringify({
    buildId,
    nextBuildId: buildId,
    pools: ["ssr"],
    defaultPool: "ssr",
    namespace: "default",
    containerRegistry: ${JSON.stringify(REGISTRY)},
    targetPlatform: "linux/amd64",
    distDir: ".next",
    nodeCidrs: ["10.0.0.0/16"],
    containerStrategy: "traced-assets",
  }),
);
const nonce = (process.env[${JSON.stringify(EMIT_BUILD_NONCE_ENV)}] || "").trim();
if (nonce) {
  fs.writeFileSync(path.join(outDir, ${JSON.stringify(EMIT_BUILD_NONCE_FILE)}), nonce + "\\n");
}
`,
    );

    const shimPath = path.join(binDir, "npx");
    writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
    chmodSync(shimPath, 0o755);
  }

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-subproc-"));
    projectDir = path.join(rootDir, "app");
    binDir = path.join(rootDir, "bin");
    mkdirSync(path.join(projectDir, ".k8s-adapter"), { recursive: true });
    mkdirSync(binDir, { recursive: true });

    writeFileSync(
      path.join(projectDir, ".k8s-adapter", "infrastructure.json"),
      JSON.stringify({ containerRegistry: REGISTRY, namespace: "default" }),
    );
    writeFakeNpxShim();

    savedPath = process.env.PATH;
    savedUseAdapter = process.env.USE_ADAPTER_K8S;
    // Isolate PATH to binDir only so the test never shells out to host docker/gcloud/helm
    // while still executing the real OS spawn path for `npx next build`.
    process.env.PATH = binDir;
  });

  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedUseAdapter === undefined) delete process.env.USE_ADAPTER_K8S;
    else process.env.USE_ADAPTER_K8S = savedUseAdapter;
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("delivers ADAPTER_K8S_EMIT_BUILD_NONCE to the real spawned fallback child and emits the bundle when the adapter runs", async () => {
    process.env.USE_ADAPTER_K8S = "1";

    await runEmit({
      projectDir,
      releaseName: RELEASE,
      skipBuild: false,
      skipPush: true,
      allowMutableTags: true,
      firstDeploy: true,
      manifests: "skip",
    });

    const emitMetaPath = path.join(projectDir, ".k8s-adapter", "gitops", "emit-metadata.json");
    expect(existsSync(emitMetaPath)).toBe(true);
    const meta = JSON.parse(readFileSync(emitMetaPath, "utf-8"));
    expect(meta.buildId).toBe("build-fresh-subproc");
    // Ephemeral handoff nonce file is cleaned up after verification.
    expect(existsSync(path.join(projectDir, ".k8s-adapter", "output", EMIT_BUILD_NONCE_FILE))).toBe(
      false,
    );
  });

  it("refuses stale output across the real subprocess boundary when the adapter does not run", async () => {
    delete process.env.USE_ADAPTER_K8S;
    const outDir = path.join(projectDir, ".k8s-adapter", "output");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(outDir, "build-metadata.json"),
      JSON.stringify({ buildId: "stale-build", pools: ["ssr"] }),
    );

    await expect(
      runEmit({
        projectDir,
        releaseName: RELEASE,
        skipBuild: false,
        skipPush: true,
        allowMutableTags: true,
        firstDeploy: true,
        manifests: "skip",
      }),
    ).rejects.toThrow(/did not publish a fresh build handoff/i);
    expect(existsSync(path.join(outDir, "build-metadata.json"))).toBe(false);
  });
});
