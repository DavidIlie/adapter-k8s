// tests/cli/emit-oci-index.test.ts
//
// End-to-end verification of multi-arch OCI image index rollback capability checks against a
// hermetic loopback OCI Distribution v2 registry using real `crane` (unmocked `exec.js`).
//
// Proves: an OCI index whose linux/amd64 child declares `rollback-v1`
// while its linux/arm64 child has empty labels MUST be hard-refused (never accepted or cached
// under the index digest), whereas an index where EVERY runnable child declares `rollback-v1`
// (ignoring BuildKit `unknown/unknown` attestation descriptors) is verified and cached cleanly.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

// Keep `exec.js` 100% UNMOCKED so `inspectCutoverImageRollbackCapability` runs real `crane`
// against the loopback OCI registry! Mock only image digest resolution for the two prior forward
// emits so we don't try to pull pool images from a remote registry.
vi.mock("../../src/pipeline/digests.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/pipeline/digests.js")>();
  return {
    ...actual,
    resolveDeployImageDigests: vi.fn(async () => ({
      poolDigests: { ssr: `sha256:${"a".repeat(64)}` },
      routingServiceDigest: undefined,
    })),
  };
});

import {
  inspectCutoverImageRollbackCapability,
  runEmit,
  type EmitMetadata,
} from "../../src/cli/emit.js";

function hasCrane(): boolean {
  try {
    execFileSync("crane", ["version"], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

const CRANE_AVAILABLE = hasCrane();

interface StoredOciObject {
  contentType: string;
  body: Buffer;
}

function sha256Digest(buf: Buffer): string {
  return `sha256:${createHash("sha256").update(buf).digest("hex")}`;
}

function createLoopbackOciRegistry() {
  const manifests = new Map<string, StoredOciObject>();
  const blobs = new Map<string, StoredOciObject>();
  const requestedPaths: string[] = [];

  const putBlob = (obj: unknown, contentType = "application/vnd.oci.image.config.v1+json") => {
    const body = Buffer.from(JSON.stringify(obj), "utf-8");
    const digest = sha256Digest(body);
    blobs.set(digest, { contentType, body });
    return { digest, size: body.length };
  };

  const putManifest = (obj: unknown, contentType: string) => {
    const body = Buffer.from(JSON.stringify(obj), "utf-8");
    const digest = sha256Digest(body);
    manifests.set(digest, { contentType, body });
    return { digest, size: body.length };
  };

  const server: Server = createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0]!;
    requestedPaths.push(`${req.method ?? "GET"} ${urlPath}`);
    if (urlPath === "/v2/" || urlPath === "/v2") {
      res.writeHead(200, { "Docker-Distribution-Api-Version": "registry/2.0" });
      res.end();
      return;
    }
    const manifestMatch = /^\/v2\/.+\/manifests\/(sha256:[a-f0-9]{64})$/.exec(urlPath);
    if (manifestMatch) {
      const hit = manifests.get(manifestMatch[1]!);
      if (!hit) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ errors: [{ code: "MANIFEST_UNKNOWN" }] }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": hit.contentType,
        "Docker-Content-Digest": manifestMatch[1]!,
        "Content-Length": String(hit.body.length),
      });
      if (req.method === "HEAD") res.end();
      else res.end(hit.body);
      return;
    }
    const blobMatch = /^\/v2\/.+\/blobs\/(sha256:[a-f0-9]{64})$/.exec(urlPath);
    if (blobMatch) {
      const hit = blobs.get(blobMatch[1]!);
      if (!hit) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ errors: [{ code: "BLOB_UNKNOWN" }] }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": hit.contentType,
        "Docker-Content-Digest": blobMatch[1]!,
        "Content-Length": String(hit.body.length),
      });
      if (req.method === "HEAD") res.end();
      else res.end(hit.body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return { server, putBlob, putManifest, requestedPaths };
}

describe.skipIf(!CRANE_AVAILABLE)(
  "OCI multi-arch index rollback verification against loopback registry with real crane",
  () => {
    const reg = createLoopbackOciRegistry();
    let registryHost = "";
    let repoRef = "";

    let amd64GoodManifestDigest = "";
    let amd64GoodConfigDigest = "";
    let arm64GoodManifestDigest = "";
    let arm64UnlabelledManifestDigest = "";
    let mixedIndexDigest = "";
    let allGoodIndexDigest = "";
    let attestOnlyIndexDigest = "";
    let dagNestedIndexDigest = "";
    let wideBudgetIndexDigest = "";

    beforeAll(async () => {
      await new Promise<void>((resolve) => {
        reg.server.listen(0, "127.0.0.1", () => resolve());
      });
      const { port } = reg.server.address() as AddressInfo;
      registryHost = `127.0.0.1:${port}`;
      repoRef = `${registryHost}/adapter-k8s-cutover`;

      const rollbackLabels = {
        "dev.adapter-k8s.cutover.contract-version": "2",
        "dev.adapter-k8s.cutover.capabilities": "rollback-v1",
      };

      const amd64GoodCfg = reg.putBlob({
        architecture: "amd64",
        os: "linux",
        config: { Labels: rollbackLabels },
        rootfs: { type: "layers", diff_ids: [] },
      });
      amd64GoodConfigDigest = amd64GoodCfg.digest;
      const arm64GoodCfg = reg.putBlob({
        architecture: "arm64",
        os: "linux",
        config: { Labels: rollbackLabels },
        rootfs: { type: "layers", diff_ids: [] },
      });
      const arm64EmptyCfg = reg.putBlob({
        architecture: "arm64",
        os: "linux",
        config: { Labels: {} },
        rootfs: { type: "layers", diff_ids: [] },
      });
      const attestCfg = reg.putBlob({
        architecture: "unknown",
        os: "unknown",
        config: {},
      });

      const manifestType = "application/vnd.oci.image.manifest.v1+json";
      const indexType = "application/vnd.oci.image.index.v1+json";

      const amd64GoodManifest = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: manifestType,
          config: {
            mediaType: "application/vnd.oci.image.config.v1+json",
            digest: amd64GoodCfg.digest,
            size: amd64GoodCfg.size,
          },
          layers: [],
        },
        manifestType,
      );
      amd64GoodManifestDigest = amd64GoodManifest.digest;

      const arm64GoodManifest = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: manifestType,
          config: {
            mediaType: "application/vnd.oci.image.config.v1+json",
            digest: arm64GoodCfg.digest,
            size: arm64GoodCfg.size,
          },
          layers: [],
        },
        manifestType,
      );
      arm64GoodManifestDigest = arm64GoodManifest.digest;

      const arm64UnlabelledManifest = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: manifestType,
          config: {
            mediaType: "application/vnd.oci.image.config.v1+json",
            digest: arm64EmptyCfg.digest,
            size: arm64EmptyCfg.size,
          },
          layers: [],
        },
        manifestType,
      );
      arm64UnlabelledManifestDigest = arm64UnlabelledManifest.digest;

      const attestManifest = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: manifestType,
          config: {
            mediaType: "application/vnd.oci.image.config.v1+json",
            digest: attestCfg.digest,
            size: attestCfg.size,
          },
          layers: [],
        },
        manifestType,
      );

      // 1. Mixed index: amd64 declares rollback-v1, arm64 has empty labels -> MUST be refused!
      mixedIndexDigest = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            {
              mediaType: manifestType,
              digest: amd64GoodManifest.digest,
              size: amd64GoodManifest.size,
              platform: { os: "linux", architecture: "amd64" },
            },
            {
              mediaType: manifestType,
              digest: arm64UnlabelledManifest.digest,
              size: arm64UnlabelledManifest.size,
              platform: { os: "linux", architecture: "arm64" },
            },
          ],
        },
        indexType,
      ).digest;

      // 2. All-good index: BOTH amd64 and arm64 declare rollback-v1, plus a BuildKit attestation.
      allGoodIndexDigest = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            {
              mediaType: manifestType,
              digest: amd64GoodManifest.digest,
              size: amd64GoodManifest.size,
              platform: { os: "linux", architecture: "amd64" },
            },
            {
              mediaType: manifestType,
              digest: arm64GoodManifest.digest,
              size: arm64GoodManifest.size,
              platform: { os: "linux", architecture: "arm64" },
            },
            {
              mediaType: manifestType,
              digest: attestManifest.digest,
              size: attestManifest.size,
              platform: { os: "unknown", architecture: "unknown" },
              annotations: { "vnd.docker.reference.type": "attestation-manifest" },
            },
          ],
        },
        indexType,
      ).digest;

      // 3. Attestation-only index (zero runnable platform manifests) -> MUST be refused!
      attestOnlyIndexDigest = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            {
              mediaType: manifestType,
              digest: attestManifest.digest,
              size: attestManifest.size,
              platform: { os: "unknown", architecture: "unknown" },
              annotations: { "vnd.docker.reference.type": "attestation-manifest" },
            },
          ],
        },
        indexType,
      ).digest;

      // 4. Nested DAG with 2 sibling child indexes each referencing the same
      //    labelled image 3 times (6 total leaf references) -> MUST memoize so config blob is
      //    fetched ONLY ONCE!
      const dagGroupA = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            {
              mediaType: manifestType,
              digest: amd64GoodManifest.digest,
              size: amd64GoodManifest.size,
              platform: { os: "linux", architecture: "amd64", variant: "v1" },
            },
            {
              mediaType: manifestType,
              digest: amd64GoodManifest.digest,
              size: amd64GoodManifest.size,
              platform: { os: "linux", architecture: "amd64", variant: "v2" },
            },
            {
              mediaType: manifestType,
              digest: amd64GoodManifest.digest,
              size: amd64GoodManifest.size,
              platform: { os: "linux", architecture: "amd64", variant: "v3" },
            },
          ],
        },
        indexType,
      );
      const dagGroupB = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            {
              mediaType: manifestType,
              digest: amd64GoodManifest.digest,
              size: amd64GoodManifest.size,
              platform: { os: "linux", architecture: "arm64", variant: "v1" },
            },
            {
              mediaType: manifestType,
              digest: amd64GoodManifest.digest,
              size: amd64GoodManifest.size,
              platform: { os: "linux", architecture: "arm64", variant: "v2" },
            },
            {
              mediaType: manifestType,
              digest: amd64GoodManifest.digest,
              size: amd64GoodManifest.size,
              platform: { os: "linux", architecture: "arm64", variant: "v3" },
            },
          ],
        },
        indexType,
      );
      dagNestedIndexDigest = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            { mediaType: indexType, digest: dagGroupA.digest, size: dagGroupA.size },
            { mediaType: indexType, digest: dagGroupB.digest, size: dagGroupB.size },
          ],
        },
        indexType,
      ).digest;

      // 5. Distinct-leaf index for testing the global per-inspection read budget cap.
      const distinctLeaves = [];
      for (let i = 0; i < 6; i++) {
        const cfg = reg.putBlob({
          architecture: "amd64",
          os: "linux",
          config: { Labels: { ...rollbackLabels, "x-leaf-index": String(i) } },
          rootfs: { type: "layers", diff_ids: [] },
        });
        const m = reg.putManifest(
          {
            schemaVersion: 2,
            mediaType: manifestType,
            config: {
              mediaType: "application/vnd.oci.image.config.v1+json",
              digest: cfg.digest,
              size: cfg.size,
            },
            layers: [],
          },
          manifestType,
        );
        distinctLeaves.push({
          mediaType: manifestType,
          digest: m.digest,
          size: m.size,
          platform: { os: "linux", architecture: "amd64", variant: `v${i}` },
        });
      }
      wideBudgetIndexDigest = reg.putManifest(
        { schemaVersion: 2, mediaType: indexType, manifests: distinctLeaves },
        indexType,
      ).digest;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => reg.server.close(() => resolve()));
    });

    it("refuses an OCI index when amd64 is labelled but arm64 is unlabelled, and accepts only when all runnable children are labelled", async () => {
      // Mixed index -> hard unsupported naming linux/arm64 + child digest
      const mixedRes = await inspectCutoverImageRollbackCapability(
        `${repoRef}@${mixedIndexDigest}`,
      );
      expect(mixedRes.status).toBe("unsupported");
      if (mixedRes.status === "unsupported") {
        expect(mixedRes.reason).toContain("linux/arm64");
        expect(mixedRes.reason).toContain(arm64UnlabelledManifestDigest);
      }

      // All-good multi-arch index (with BuildKit unknown/unknown attestation) -> verified
      const goodIndexRes = await inspectCutoverImageRollbackCapability(
        `${repoRef}@${allGoodIndexDigest}`,
      );
      expect(goodIndexRes.status).toBe("verified");
      if (goodIndexRes.status === "verified") {
        expect(goodIndexRes.contractVersion).toBe(2);
        expect(goodIndexRes.capabilities).toContain("rollback-v1");
        expect(goodIndexRes.source).toContain("2 runnable platform(s)");
      }

      // Attestation-only index -> unsupported
      const attestOnlyRes = await inspectCutoverImageRollbackCapability(
        `${repoRef}@${attestOnlyIndexDigest}`,
      );
      expect(attestOnlyRes.status).toBe("unsupported");

      // Single-arch child manifests directly -> verified vs unsupported
      expect(
        (await inspectCutoverImageRollbackCapability(`${repoRef}@${amd64GoodManifestDigest}`))
          .status,
      ).toBe("verified");
      expect(
        (await inspectCutoverImageRollbackCapability(`${repoRef}@${arm64GoodManifestDigest}`))
          .status,
      ).toBe("verified");
      expect(
        (await inspectCutoverImageRollbackCapability(`${repoRef}@${arm64UnlabelledManifestDigest}`))
          .status,
      ).toBe("unsupported");
    });

    it("memoizes completed digest verdicts across DAG branches and enforces global per-inspection read budget", async () => {
      // Clear request log before inspecting the 2x3 nested DAG referencing `amd64GoodManifestDigest` 6 times.
      reg.requestedPaths.length = 0;
      const dagRes = await inspectCutoverImageRollbackCapability(
        `${repoRef}@${dagNestedIndexDigest}`,
      );
      expect(dagRes.status).toBe("verified");
      // The shared leaf's config blob MUST be fetched AT MOST ONCE (not 6 or 9 times)!
      const leafBlobReads = reg.requestedPaths.filter(
        (p) => p.startsWith("GET ") && p.includes(`/blobs/${amd64GoodConfigDigest}`),
      );
      expect(leafBlobReads).toHaveLength(1);

      // Enforcing a strict per-inspection budget refuses wide distinct trees (6 leaves = 13 reads > 5)
      // with `status: "unsupported"` (hard refusal) instead of crawling unboundedly.
      const overBudget = await inspectCutoverImageRollbackCapability(
        `${repoRef}@${wideBudgetIndexDigest}`,
        { maxReads: 5 },
      );
      expect(overBudget.status).toBe("unsupported");
      if (overBudget.status === "unsupported") {
        expect(overBudget.reason).toContain("exceeded budget of 5 manifest/config reads");
      }

      // With enough budget (13 reads <= 256 default), the same wide index verifies cleanly.
      const withinBudget = await inspectCutoverImageRollbackCapability(
        `${repoRef}@${wideBudgetIndexDigest}`,
      );
      expect(withinBudget.status).toBe("verified");
    });

    it("enforces MAX_OCI_INDEX_DEPTH (4) identically regardless of child traversal order on shared-index DAGs", async () => {
      const indexType = "application/vnd.oci.image.index.v1+json";
      const manifestType = "application/vnd.oci.image.manifest.v1+json";

      // Shared sub-index S has subtreeHeight = 2: S -> M1 -> amd64GoodManifestDigest (leaf, height 0).
      const m1 = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            {
              mediaType: manifestType,
              digest: amd64GoodManifestDigest,
              size: 128,
              platform: { os: "linux", architecture: "amd64" },
            },
          ],
        },
        indexType,
      );
      const sharedS = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [{ mediaType: indexType, digest: m1.digest, size: m1.size }],
        },
        indexType,
      );

      // Deep chain: C1 (depth 1) -> C2 (depth 2) -> sharedS (depth 3, height 2) => leaf at depth 5 > 4!
      const c2 = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [{ mediaType: indexType, digest: sharedS.digest, size: sharedS.size }],
        },
        indexType,
      );
      const c1 = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [{ mediaType: indexType, digest: c2.digest, size: c2.size }],
        },
        indexType,
      );

      // Order 1: shallow branch [sharedS] FIRST (memoizes sharedS at depth 1 with subtreeHeight=2),
      // then deep branch [c1] reaching sharedS at depth 3 (3 + 2 = 5 > 4) -> MUST refuse!
      const rootShallowFirst = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            { mediaType: indexType, digest: sharedS.digest, size: sharedS.size },
            { mediaType: indexType, digest: c1.digest, size: c1.size },
          ],
        },
        indexType,
      );

      // Order 2: deep branch [c1] FIRST, then shallow [sharedS] -> MUST refuse identically!
      const rootDeepFirst = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            { mediaType: indexType, digest: c1.digest, size: c1.size },
            { mediaType: indexType, digest: sharedS.digest, size: sharedS.size },
          ],
        },
        indexType,
      );

      const shallowFirstRes = await inspectCutoverImageRollbackCapability(
        `${repoRef}@${rootShallowFirst.digest}`,
      );
      expect(shallowFirstRes.status).toBe("unsupported");
      if (shallowFirstRes.status === "unsupported") {
        expect(shallowFirstRes.reason).toContain("nesting depth exceeded 4");
      }

      const deepFirstRes = await inspectCutoverImageRollbackCapability(
        `${repoRef}@${rootDeepFirst.digest}`,
      );
      expect(deepFirstRes.status).toBe("unsupported");
      if (deepFirstRes.status === "unsupported") {
        expect(deepFirstRes.reason).toContain("nesting depth exceeded 4");
      }

      // Boundary check: exact depth 4 DAG (Root -> [sharedS, d1] where d1 -> sharedS: depth 2 + height 2 = 4)
      // MUST verify in BOTH child orders!
      const d1 = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [{ mediaType: indexType, digest: sharedS.digest, size: sharedS.size }],
        },
        indexType,
      );
      const validShallowFirst = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            { mediaType: indexType, digest: sharedS.digest, size: sharedS.size },
            { mediaType: indexType, digest: d1.digest, size: d1.size },
          ],
        },
        indexType,
      );
      const validDeepFirst = reg.putManifest(
        {
          schemaVersion: 2,
          mediaType: indexType,
          manifests: [
            { mediaType: indexType, digest: d1.digest, size: d1.size },
            { mediaType: indexType, digest: sharedS.digest, size: sharedS.size },
          ],
        },
        indexType,
      );
      expect(
        (await inspectCutoverImageRollbackCapability(`${repoRef}@${validShallowFirst.digest}`))
          .status,
      ).toBe("verified");
      expect(
        (await inspectCutoverImageRollbackCapability(`${repoRef}@${validDeepFirst.digest}`)).status,
      ).toBe("verified");
    });

    describe("runEmit --rollback-to end-to-end against loopback OCI registry", () => {
      let tmpDir: string;
      let projectDir: string;

      function seedBuildOutput(buildId: string): void {
        const outputDir = path.join(projectDir, ".k8s-adapter", "output");
        const chartDir = path.join(outputDir, "chart");
        mkdirSync(path.join(chartDir, "templates"), { recursive: true });
        mkdirSync(path.join(outputDir, "pools", "ssr"), { recursive: true });
        mkdirSync(path.join(projectDir, ".next"), { recursive: true });

        writeFileSync(path.join(projectDir, ".next", "BUILD_ID"), `${buildId}\n`);
        writeFileSync(
          path.join(projectDir, ".k8s-adapter", "infrastructure.json"),
          JSON.stringify({
            releaseName: "my-app",
            containerRegistry: "us-central1-docker.pkg.dev/my-proj/nextjs",
            namespace: "default",
          }),
        );
        writeFileSync(
          path.join(outputDir, "build-metadata.json"),
          JSON.stringify({
            buildId,
            nextVersion: "16.4.5",
            adapterVersion: "0.1.0",
            targetPlatform: "linux/amd64",
            provider: "generic",
            namespace: "default",
            containerRegistry: "us-central1-docker.pkg.dev/my-proj/nextjs",
            nodeCidrs: ["10.0.0.0/16"],
            pools: ["ssr"],
            defaultPool: "ssr",
            distDir: ".next",
            containerStrategy: "traced-assets",
            hasMiddleware: false,
            cacheEnabled: false,
          }),
        );
        writeFileSync(path.join(outputDir, "routing-manifest.json"), JSON.stringify({ buildId }));
        writeFileSync(path.join(outputDir, "pools", "ssr", "Dockerfile"), "FROM node:24-slim\n");
        writeFileSync(
          path.join(chartDir, "Chart.yaml"),
          `apiVersion: v2\nname: my-app\nversion: 0.1.0\nappVersion: "${buildId}"\n`,
        );
        writeFileSync(
          path.join(chartDir, "values.yaml"),
          `# generated\n${JSON.stringify(
            {
              global: {
                releaseName: "my-app",
                buildId,
                activeBuildId: buildId,
                activeDefaultPool: "ssr",
                image: {
                  registry: "us-central1-docker.pkg.dev/my-proj/nextjs",
                  tag: buildId,
                  digest: "",
                },
                networkPolicy: {
                  podCidrs: [],
                  nodeCidrs: ["10.0.0.0/16"],
                  strict: true,
                },
              },
              previousBuildId: "",
              cutover: { mode: "none", image: "ghcr.io/next-community/adapter-k8s-cutover:latest" },
              pools: { ssr: { image: { repository: "my-app-ssr", tag: buildId, digest: "" } } },
              routingService: { enabled: false },
            },
            null,
            2,
          )}\n`,
        );
        writeFileSync(
          path.join(chartDir, "templates", "pool-deployment.yaml"),
          "apiVersion: apps/v1\nkind: Deployment\n",
        );
      }

      beforeEach(() => {
        tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-oci-idx-"));
        projectDir = path.join(tmpDir, "app");
        mkdirSync(projectDir, { recursive: true });
      });

      afterEach(() => {
        rmSync(tmpDir, { recursive: true, force: true });
      });

      it("refuses mixed index even with --allow-unverified-cutover-image and accepts all-platform verified index", async () => {
        const mixedRef = `${repoRef}@${mixedIndexDigest}`;
        const allGoodRef = `${repoRef}@${allGoodIndexDigest}`;

        seedBuildOutput("build1aaa");
        await runEmit({
          projectDir,
          releaseName: "my-app",
          skipBuild: true,
          skipPush: true,
          firstDeploy: true,
          secrets: "external",
          cutover: "job",
          cutoverImage: mixedRef,
          manifests: "skip",
        });

        seedBuildOutput("build2bbb");
        await runEmit({
          projectDir,
          releaseName: "my-app",
          skipBuild: true,
          skipPush: true,
          secrets: "external",
          cutover: "job",
          cutoverImage: mixedRef,
          manifests: "skip",
        });

        // 1. Mixed index (inherited OR passed explicitly with --allow-unverified-cutover-image) is HARD-REFUSED!
        await expect(
          runEmit({
            projectDir,
            releaseName: "my-app",
            rollbackTo: "build1aaa",
            allowUnverifiedCutoverImage: true,
            manifests: "skip",
          }),
        ).rejects.toThrow(new RegExp(`linux/arm64 \\(${arm64UnlabelledManifestDigest}\\)`));

        const bundleMetaPath = path.join(
          projectDir,
          ".k8s-adapter",
          "gitops",
          "emit-metadata.json",
        );
        const metaAfterRefusal = JSON.parse(readFileSync(bundleMetaPath, "utf-8")) as EmitMetadata;
        expect(metaAfterRefusal.buildId).toBe("build2bbb");
        expect(metaAfterRefusal.verifiedCutoverImages).toBeUndefined();

        // 2. All-good multi-arch index is ACCEPTED and binds proof to the canonical index digest!
        await runEmit({
          projectDir,
          releaseName: "my-app",
          rollbackTo: "build1aaa",
          cutoverImage: allGoodRef,
          manifests: "skip",
        });
        expect(existsSync(bundleMetaPath)).toBe(true);
        const metaAfterSuccess = JSON.parse(readFileSync(bundleMetaPath, "utf-8")) as EmitMetadata;
        expect(metaAfterSuccess.buildId).toBe("build1aaa");
        expect(metaAfterSuccess.previousBuildId).toBe("build2bbb");
        expect(metaAfterSuccess.verifiedCutoverImages).toEqual({
          [allGoodIndexDigest]: ["rollback-v1"],
        });
      });
    });
  },
);
