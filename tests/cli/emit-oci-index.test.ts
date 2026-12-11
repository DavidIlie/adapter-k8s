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

  /** Store an image config and its single-platform manifest. */
  const putImage = (config: unknown) => {
    const cfg = putBlob(config);
    const manifest = putManifest(
      {
        schemaVersion: 2,
        mediaType: OCI_MANIFEST,
        config: {
          mediaType: "application/vnd.oci.image.config.v1+json",
          digest: cfg.digest,
          size: cfg.size,
        },
        layers: [],
      },
      OCI_MANIFEST,
    );
    return { ...manifest, configDigest: cfg.digest };
  };
  /** Store an OCI image index over `manifests` (platformEntry / indexEntry descriptors). */
  const putIndex = (...manifests: unknown[]) =>
    putManifest({ schemaVersion: 2, mediaType: OCI_INDEX, manifests }, OCI_INDEX);

  return { server, putBlob, putManifest, putImage, putIndex, requestedPaths };
}

const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
type Stored = { digest: string; size: number };
/** An index entry pointing at a platform image (or, with the annotation, a BuildKit attestation). */
const platformEntry = (
  image: Stored,
  platform: Record<string, string>,
  annotations?: Record<string, string>,
) => ({
  mediaType: OCI_MANIFEST,
  digest: image.digest,
  size: image.size,
  platform,
  ...(annotations ? { annotations } : {}),
});
/** An index entry pointing at a nested index. */
const indexEntry = (index: Stored) => ({
  mediaType: OCI_INDEX,
  digest: index.digest,
  size: index.size,
});
const ATTESTATION = [
  { os: "unknown", architecture: "unknown" },
  { "vnd.docker.reference.type": "attestation-manifest" },
] as const;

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
      const linuxConfig = (architecture: string, Labels: Record<string, string>) => ({
        architecture,
        os: "linux",
        config: { Labels },
        rootfs: { type: "layers", diff_ids: [] },
      });
      const linux = (architecture: string, variant?: string) => ({
        os: "linux",
        architecture,
        ...(variant ? { variant } : {}),
      });

      const amd64Good = reg.putImage(linuxConfig("amd64", rollbackLabels));
      amd64GoodManifestDigest = amd64Good.digest;
      amd64GoodConfigDigest = amd64Good.configDigest;
      const arm64Good = reg.putImage(linuxConfig("arm64", rollbackLabels));
      arm64GoodManifestDigest = arm64Good.digest;
      const arm64Unlabelled = reg.putImage(linuxConfig("arm64", {}));
      arm64UnlabelledManifestDigest = arm64Unlabelled.digest;
      const attestation = reg.putImage({ architecture: "unknown", os: "unknown", config: {} });

      // 1. Mixed index: amd64 declares rollback-v1, arm64 has empty labels -> MUST be refused!
      mixedIndexDigest = reg.putIndex(
        platformEntry(amd64Good, linux("amd64")),
        platformEntry(arm64Unlabelled, linux("arm64")),
      ).digest;

      // 2. All-good index: BOTH amd64 and arm64 declare rollback-v1, plus a BuildKit attestation.
      allGoodIndexDigest = reg.putIndex(
        platformEntry(amd64Good, linux("amd64")),
        platformEntry(arm64Good, linux("arm64")),
        platformEntry(attestation, ...ATTESTATION),
      ).digest;

      // 3. Attestation-only index (zero runnable platform manifests) -> MUST be refused!
      attestOnlyIndexDigest = reg.putIndex(platformEntry(attestation, ...ATTESTATION)).digest;

      // 4. Nested DAG with 2 sibling child indexes each referencing the same
      //    labelled image 3 times (6 total leaf references) -> MUST memoize so config blob is
      //    fetched ONLY ONCE!
      const dagGroup = (architecture: string) =>
        reg.putIndex(
          ...["v1", "v2", "v3"].map((variant) =>
            platformEntry(amd64Good, linux(architecture, variant)),
          ),
        );
      dagNestedIndexDigest = reg.putIndex(
        indexEntry(dagGroup("amd64")),
        indexEntry(dagGroup("arm64")),
      ).digest;

      // 5. Distinct-leaf index for testing the global per-inspection read budget cap.
      wideBudgetIndexDigest = reg.putIndex(
        ...Array.from({ length: 6 }, (_, i) =>
          platformEntry(
            reg.putImage(linuxConfig("amd64", { ...rollbackLabels, "x-leaf-index": String(i) })),
            linux("amd64", `v${i}`),
          ),
        ),
      ).digest;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => reg.server.close(() => resolve()));
    });

    const inspect = (digest: string, options?: { maxReads?: number }) =>
      inspectCutoverImageRollbackCapability(`${repoRef}@${digest}`, options);

    it("refuses an OCI index when amd64 is labelled but arm64 is unlabelled, and accepts only when all runnable children are labelled", async () => {
      // Mixed index -> hard unsupported naming linux/arm64 + child digest
      const mixedRes = await inspect(mixedIndexDigest);
      expect(mixedRes).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining("linux/arm64"),
      });
      expect(mixedRes).toMatchObject({
        reason: expect.stringContaining(arm64UnlabelledManifestDigest),
      });

      // All-good multi-arch index (with BuildKit unknown/unknown attestation) -> verified
      expect(await inspect(allGoodIndexDigest)).toMatchObject({
        status: "verified",
        contractVersion: 2,
        capabilities: expect.arrayContaining(["rollback-v1"]),
        source: expect.stringContaining("2 runnable platform(s)"),
      });

      // Attestation-only index -> unsupported
      expect((await inspect(attestOnlyIndexDigest)).status).toBe("unsupported");

      // Single-arch child manifests directly -> verified vs unsupported
      expect((await inspect(amd64GoodManifestDigest)).status).toBe("verified");
      expect((await inspect(arm64GoodManifestDigest)).status).toBe("verified");
      expect((await inspect(arm64UnlabelledManifestDigest)).status).toBe("unsupported");
    });

    it("memoizes completed digest verdicts across DAG branches and enforces global per-inspection read budget", async () => {
      // Clear request log before inspecting the 2x3 nested DAG referencing `amd64GoodManifestDigest` 6 times.
      reg.requestedPaths.length = 0;
      expect((await inspect(dagNestedIndexDigest)).status).toBe("verified");
      // The shared leaf's config blob MUST be fetched AT MOST ONCE (not 6 or 9 times)!
      const leafBlobReads = reg.requestedPaths.filter(
        (p) => p.startsWith("GET ") && p.includes(`/blobs/${amd64GoodConfigDigest}`),
      );
      expect(leafBlobReads).toHaveLength(1);

      // Enforcing a strict per-inspection budget refuses wide distinct trees (6 leaves = 13 reads > 5)
      // with `status: "unsupported"` (hard refusal) instead of crawling unboundedly.
      expect(await inspect(wideBudgetIndexDigest, { maxReads: 5 })).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining("exceeded budget of 5 manifest/config reads"),
      });

      // With enough budget (13 reads <= 256 default), the same wide index verifies cleanly.
      expect((await inspect(wideBudgetIndexDigest)).status).toBe("verified");
    });

    it("enforces MAX_OCI_INDEX_DEPTH (4) identically regardless of child traversal order on shared-index DAGs", async () => {
      // Shared sub-index S has subtreeHeight = 2: S -> M1 -> amd64GoodManifestDigest (leaf, height 0).
      const m1 = reg.putIndex(
        platformEntry(
          { digest: amd64GoodManifestDigest, size: 128 },
          { os: "linux", architecture: "amd64" },
        ),
      );
      const sharedS = reg.putIndex(indexEntry(m1));

      // Deep chain: C1 (depth 1) -> C2 (depth 2) -> sharedS (depth 3, height 2) => leaf at depth 5 > 4!
      const c2 = reg.putIndex(indexEntry(sharedS));
      const c1 = reg.putIndex(indexEntry(c2));

      // Order 1: shallow branch [sharedS] FIRST (memoizes sharedS at depth 1 with subtreeHeight=2),
      // then deep branch [c1] reaching sharedS at depth 3 (3 + 2 = 5 > 4) -> MUST refuse!
      // Order 2: deep branch [c1] FIRST, then shallow [sharedS] -> MUST refuse identically!
      for (const root of [
        reg.putIndex(indexEntry(sharedS), indexEntry(c1)),
        reg.putIndex(indexEntry(c1), indexEntry(sharedS)),
      ]) {
        expect(await inspect(root.digest)).toMatchObject({
          status: "unsupported",
          reason: expect.stringContaining("nesting depth exceeded 4"),
        });
      }

      // Boundary check: exact depth 4 DAG (Root -> [sharedS, d1] where d1 -> sharedS: depth 2 + height 2 = 4)
      // MUST verify in BOTH child orders!
      const d1 = reg.putIndex(indexEntry(sharedS));
      for (const root of [
        reg.putIndex(indexEntry(sharedS), indexEntry(d1)),
        reg.putIndex(indexEntry(d1), indexEntry(sharedS)),
      ]) {
        expect((await inspect(root.digest)).status).toBe("verified");
      }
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
        const project = { projectDir, releaseName: "my-app", manifests: "skip" as const };
        const forward = {
          ...project,
          skipBuild: true,
          skipPush: true,
          secrets: "external" as const,
          cutover: "job" as const,
          cutoverImage: mixedRef,
        };

        seedBuildOutput("build1aaa");
        await runEmit({ ...forward, firstDeploy: true });

        seedBuildOutput("build2bbb");
        await runEmit(forward);

        // 1. Mixed index (inherited OR passed explicitly with --allow-unverified-cutover-image) is HARD-REFUSED!
        await expect(
          runEmit({ ...project, rollbackTo: "build1aaa", allowUnverifiedCutoverImage: true }),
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
        await runEmit({ ...project, rollbackTo: "build1aaa", cutoverImage: allGoodRef });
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
