// tests/cutover/from-cluster.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";

vi.mock("../../src/cli/exec.js");

import { execCapture } from "../../src/cli/exec.js";
import {
  buildCutoverInputsFromCluster,
  isAlreadyPromoted,
  readJobEmitMetadata,
  readPreviousReplicas,
  type JobEmitMetadata,
} from "../../src/cutover/from-cluster.js";
import type { AdapterState } from "../../src/cli/state.js";
import type { EmitMetadata } from "../../src/cli/emit.js";

const RELEASE = "my-app";
const BUILD = "buildn";
const PREV = "buildm";

let tmpDir: string;

function metadataFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const meta: Partial<EmitMetadata> = {
    emitVersion: 1,
    buildId: BUILD,
    previousBuildId: PREV,
    releaseName: RELEASE,
    namespace: "default",
    registry: "us-central1-docker.pkg.dev/proj/nextjs",
    digests: { ssr: `sha256:${"a".repeat(64)}`, routingService: `sha256:${"b".repeat(64)}` },
    cdnTag: `build-${"0".repeat(64)}`,
    poolTopology: ["ssr"],
    defaultPool: "ssr",
    targetPlatforms: { [BUILD]: "linux/amd64" },
    secretsMode: "external",
    cutover: "job",
    hasRouteExtJob: true,
    hasEnvoyExtensionPolicy: true,
    cdnEnabled: true,
    hasPortableOrigin: true,
    hasRoutingTier: true,
    hasHealthCheckPolicy: true,
    projectId: "my-project",
  };
  return { ...meta, ...overrides };
}

function mount(body: unknown | string): string {
  const p = path.join(tmpDir, "emit-metadata.json");
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  return p;
}

function readWithout(key: string): () => JobEmitMetadata {
  const meta = metadataFixture();
  delete meta[key];
  const p = mount(meta);
  return () => readJobEmitMetadata(p);
}

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-job-meta-"));
});
afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

describe("readJobEmitMetadata — mounted emit-metadata ConfigMap", () => {
  it("parses valid metadata (including optional trafficExtension) and defaults optional flags OFF", () => {
    const trafficExtension = { projectId: "my-project", extensionName: "custom-extension" };
    const full = readJobEmitMetadata(mount(metadataFixture({ trafficExtension })));
    expect(full).toEqual({
      buildId: BUILD,
      previousBuildId: PREV,
      releaseName: RELEASE,
      namespace: "default",
      registry: "us-central1-docker.pkg.dev/proj/nextjs",
      digests: { ssr: `sha256:${"a".repeat(64)}`, routingService: `sha256:${"b".repeat(64)}` },
      poolTopology: ["ssr"],
      defaultPool: "ssr",
      builtTargetPlatform: "linux/amd64",
      hasRouteExtJob: true,
      hasEnvoyExtensionPolicy: true,
      cdnEnabled: true,
      hasPortableOrigin: true,
      hasRoutingTier: true,
      hasHealthCheckPolicy: true,
      hasExternalSecrets: true,
      projectId: "my-project",
      trafficExtension,
    });

    // Optional booleans and projectId default OFF; stringified "true" is not coerced to true.
    const minimal = readJobEmitMetadata(
      mount(
        metadataFixture({
          hasRouteExtJob: undefined,
          hasEnvoyExtensionPolicy: undefined,
          cdnEnabled: "true",
          hasPortableOrigin: undefined,
          projectId: undefined,
          digests: undefined,
          previousBuildId: null,
        }),
      ),
    );
    expect(minimal).toMatchObject({
      hasRouteExtJob: false,
      hasEnvoyExtensionPolicy: false,
      cdnEnabled: false,
      hasPortableOrigin: false,
      hasRoutingTier: true,
      projectId: undefined,
      digests: {},
      previousBuildId: null,
    });
  });

  it("fails closed on missing mount, corrupt JSON, missing required fields, or invalid defaultPool/targetPlatform", () => {
    expect(() => readJobEmitMetadata(path.join(tmpDir, "nope.json"))).toThrow(
      /Could not read the mounted emit-metadata.*cutover\.mode: job/s,
    );
    expect(() => readJobEmitMetadata(mount("{truncated"))).toThrow(/is not valid JSON/);

    const missingCases: Array<[string, RegExp]> = [
      ["hasRoutingTier", /no explicit hasRoutingTier declaration/i],
      ["hasHealthCheckPolicy", /no explicit hasHealthCheckPolicy declaration/i],
      ["buildId", /no buildId — refusing to promote/],
      ["releaseName", /no releaseName — refusing to promote/],
      ["poolTopology", /no poolTopology — refusing to promote/],
      ["defaultPool", /no defaultPool — refusing to promote/],
      ["registry", /no registry — the edge revert could not run/],
      ["targetPlatforms", /records no target platform/],
    ];
    for (const [key, pattern] of missingCases) {
      expect(readWithout(key)).toThrow(pattern);
    }

    expect(() => readJobEmitMetadata(mount(metadataFixture({ buildId: "" })))).toThrow(
      /no buildId/,
    );
    expect(() => readJobEmitMetadata(mount(metadataFixture({ poolTopology: [] })))).toThrow(
      /no poolTopology/,
    );
    expect(() =>
      readJobEmitMetadata(mount(metadataFixture({ poolTopology: ["ssr"], defaultPool: "worker" }))),
    ).toThrow(/defaultPool must name one of its poolTopology entries/);
    // Target platform recorded only for another build or unsupported arch must be rejected.
    expect(() =>
      readJobEmitMetadata(mount(metadataFixture({ targetPlatforms: { [PREV]: "linux/amd64" } }))),
    ).toThrow(/records no target platform for build "buildn"/);
    expect(() =>
      readJobEmitMetadata(
        mount(metadataFixture({ targetPlatforms: { [BUILD]: "linux/riscv64" } })),
      ),
    ).toThrow(/not a supported target platform/);
  });

  it("assertSafe*: rejects tampered ConfigMap values across all kubectl/gcloud/image fields at read time", () => {
    // The ConfigMap is operator-mutable; every value here reaches kubectl argv, gcloud argv,
    // label selectors, or the routing Deployment image patch.
    const tamperedCases: Array<[Record<string, unknown>, RegExp]> = [
      [{ buildId: 'bad"\nid: x' }, /Invalid buildId/],
      [{ previousBuildId: "bad id;rm -rf" }, /Invalid buildId/],
      [{ releaseName: "BAD-RELEASE" }, /Invalid releaseName/],
      [{ namespace: "Bad NS" }, /Invalid namespace/],
      [{ registry: "Evil.Registry.io/x" }, /Invalid image registry/],
      [{ registry: "attacker.io/x\nfoo: bar" }, /Invalid image registry/],
      [{ digests: { routingService: "latest" } }, /not sha256:<64 hex>/],
      [{ poolTopology: ["ssr", "Bad Pool"] }, /Invalid pool name/],
      [{ defaultPool: "-ssr" }, /Invalid pool name/],
      [{ projectId: "x&calc" }, /Invalid projectId/],
      [
        { trafficExtension: { projectId: "my-project", extensionName: "unsafe/name" } },
        /traffic extension name/,
      ],
    ];
    for (const [overrides, pattern] of tamperedCases) {
      expect(() => readJobEmitMetadata(mount(metadataFixture(overrides)))).toThrow(pattern);
    }
    expect(readWithout("namespace")).toThrow(/Invalid namespace/);
  });
});

describe("isAlreadyPromoted — cheap idempotent short-circuit (§4.3)", () => {
  const opts = (state: AdapterState | null, pools = ["ssr", "api"]) => ({
    releaseName: RELEASE,
    namespace: "default",
    buildId: BUILD,
    pools,
    state,
  });
  const serviceJson = (selector: Record<string, string>) => ({
    exitCode: 0,
    stdout: JSON.stringify({ kind: "Service", spec: { selector } }),
    stderr: "",
  });

  it("returns true only when state and every pool selector match name, component, and sanitized version", async () => {
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      const pool = args[2] === "my-app-api" ? "api" : "ssr";
      return serviceJson({
        "app.kubernetes.io/name": RELEASE,
        "app.kubernetes.io/component": pool,
        "app.kubernetes.io/version": BUILD,
      });
    });
    expect(await isAlreadyPromoted(opts({ buildId: BUILD, previousBuildId: PREV }))).toBe(true);
    const args = vi.mocked(execCapture).mock.calls[0]![1];
    expect(args.slice(0, 3)).toEqual(["get", "service", "my-app-ssr"]);
    expect(args).toContain("--ignore-not-found");
    expect(vi.mocked(execCapture).mock.calls[1]![1][2]).toBe("my-app-api");

    // Digit-prefixed build ids must compare against the sanitized label ("b-9build").
    vi.mocked(execCapture).mockResolvedValue(
      serviceJson({
        "app.kubernetes.io/name": RELEASE,
        "app.kubernetes.io/component": "ssr",
        "app.kubernetes.io/version": "b-9build",
      }),
    );
    expect(
      await isAlreadyPromoted({
        ...opts({ buildId: "9build", previousBuildId: PREV }, ["ssr"]),
        buildId: "9build",
      }),
    ).toBe(true);
  });

  it("returns false without touching kubectl on state mismatch, and false on kubectl read failure", async () => {
    expect(await isAlreadyPromoted(opts({ buildId: PREV, previousBuildId: "older" }))).toBe(false);
    expect(await isAlreadyPromoted(opts(null))).toBe(false);
    expect(vi.mocked(execCapture)).not.toHaveBeenCalled();

    vi.mocked(execCapture).mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "services is forbidden",
    });
    expect(await isAlreadyPromoted(opts({ buildId: BUILD, previousBuildId: PREV }))).toBe(false);
  });

  it("returns false when any pool or portable origin selector disagrees on version, release name, or component", async () => {
    // Version mismatch on one pool
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) =>
      serviceJson({
        "app.kubernetes.io/name": RELEASE,
        "app.kubernetes.io/component": args[2] === "my-app-api" ? "api" : "ssr",
        "app.kubernetes.io/version": args[2] === "my-app-api" ? PREV : BUILD,
      }),
    );
    expect(await isAlreadyPromoted(opts({ buildId: BUILD, previousBuildId: PREV }))).toBe(false);

    // Wrong release name
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) =>
      serviceJson({
        "app.kubernetes.io/name": "other-release",
        "app.kubernetes.io/component": args[2] === "my-app-api" ? "api" : "ssr",
        "app.kubernetes.io/version": BUILD,
      }),
    );
    expect(await isAlreadyPromoted(opts({ buildId: BUILD, previousBuildId: PREV }))).toBe(false);

    // Portable origin: missing component is rejected; matching build + defaultPool is required.
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) =>
      args[2] === "my-app-origin"
        ? serviceJson({ "app.kubernetes.io/name": RELEASE, "app.kubernetes.io/version": BUILD })
        : serviceJson({
            "app.kubernetes.io/name": RELEASE,
            "app.kubernetes.io/component": "ssr",
            "app.kubernetes.io/version": BUILD,
          }),
    );
    expect(
      await isAlreadyPromoted({
        ...opts({ buildId: BUILD, previousBuildId: PREV }, ["ssr"]),
        originDefaultPool: "ssr",
      }),
    ).toBe(false);

    vi.mocked(execCapture).mockImplementation(async (_cmd, args) =>
      serviceJson({
        "app.kubernetes.io/name": RELEASE,
        "app.kubernetes.io/component":
          args[2] === "my-app-origin" ? "api" : args[2] === "my-app-api" ? "api" : "ssr",
        "app.kubernetes.io/version": BUILD,
      }),
    );
    const promoted = opts({ buildId: BUILD, previousBuildId: PREV });
    await expect(isAlreadyPromoted({ ...promoted, originDefaultPool: "ssr" })).resolves.toBe(false);
    await expect(isAlreadyPromoted({ ...promoted, originDefaultPool: "api" })).resolves.toBe(true);
  });
});

describe("readPreviousReplicas — N64 live capacity read", () => {
  const opts = (previousPools = ["ssr"]) => ({
    releaseName: RELEASE,
    namespace: "default",
    previousBuildId: PREV,
    previousPools,
  });
  const deployment = (replicas: unknown) => ({
    exitCode: 0,
    stdout: JSON.stringify({ kind: "Deployment", spec: { replicas } }),
    stderr: "",
  });

  it("reads live replica counts per pool by template-derived name and skips genuinely absent Deployments", async () => {
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      if (args[2] === "my-app-ssr-buildm") return deployment(6);
      if (args[2] === "my-app-api-buildm") return { exitCode: 0, stdout: "", stderr: "" };
      return deployment(2);
    });
    const out = await readPreviousReplicas(opts(["ssr", "api", "worker"]));
    expect(out).toEqual(new Map([["ssr", 6] as const, ["worker", 2] as const]));
    expect(vi.mocked(execCapture).mock.calls[0]![1]).toContain("--ignore-not-found");
  });

  it("fails closed on unreadable, unparseable, or non-positive/non-integer replica counts", async () => {
    vi.mocked(execCapture).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "connection refused",
    });
    await expect(readPreviousReplicas(opts())).rejects.toThrow(
      /Could not read the currently-serving deployment my-app-ssr-buildm.*Nothing was cut over/s,
    );

    for (const bad of [0, -1, 1.5, "3", null]) {
      vi.mocked(execCapture).mockResolvedValueOnce(deployment(bad));
      await expect(readPreviousReplicas(opts())).rejects.toThrow(
        /Could not read the live replica count/,
      );
    }

    vi.mocked(execCapture).mockResolvedValueOnce({ exitCode: 0, stdout: "{oops", stderr: "" });
    await expect(readPreviousReplicas(opts())).rejects.toThrow(
      /Could not parse the live deployment/,
    );
  });
});

describe("buildCutoverInputsFromCluster", () => {
  const metadata = (): JobEmitMetadata => readJobEmitMetadata(mount(metadataFixture()));

  it("configures cluster-only mode, wires capability flags, and preserves compositionSnapshot", () => {
    const snapshot = {
      plan: { metadata: { buildId: BUILD } },
      digest: `sha256:${"a".repeat(64)}`,
      source: "ConfigMap default/my-app-composition-buildn",
    } as never;

    const inputs = buildCutoverInputsFromCluster({
      metadata: metadata(),
      state: { buildId: PREV, previousBuildId: "older", poolTopologies: { [PREV]: ["ssr"] } },
      previousReplicasByPool: new Map([["ssr", 3]]),
      compositionSnapshot: snapshot,
    });
    expect(inputs).toMatchObject({
      stateStore: "cluster-only",
      projectDir: "/tmp",
      outputDir: "/tmp",
      compositionSnapshot: snapshot,
      unretainedManifestBuild: null,
      previousReplicasByPool: new Map([["ssr", 3]]),
      hasRouteExtJob: true,
      hasEnvoyExtensionPolicy: true,
      cdnEnabled: true,
      hasRoutingTier: true,
    });
  });

  it("prefers cluster serving build over emit assumption, falls back when state is null, and avoids self-revert", () => {
    // Cluster state wins over emit's previousBuildId (N25).
    const fromCluster = buildCutoverInputsFromCluster({
      metadata: metadata(),
      state: {
        buildId: "buildx",
        previousBuildId: PREV,
        poolTopologies: { buildx: ["ssr", "api"] },
      },
      previousReplicasByPool: new Map(),
    });
    expect(fromCluster.previousBuildId).toBe("buildx");
    expect(fromCluster.previousPools).toEqual(["ssr", "api"]);

    // No state yet -> fall back to emit's previousBuildId with empty previousPools.
    const noState = buildCutoverInputsFromCluster({
      metadata: metadata(),
      state: null,
      previousReplicasByPool: new Map(),
    });
    expect(noState.previousBuildId).toBe(PREV);
    expect(noState.previousPools).toEqual([]);

    // State already naming THIS build -> previousBuildId null (never self-revert).
    const sameBuild = buildCutoverInputsFromCluster({
      metadata: metadata(),
      state: { buildId: BUILD, previousBuildId: PREV, poolTopologies: { [BUILD]: ["ssr"] } },
      previousReplicasByPool: new Map(),
    });
    expect(sameBuild.previousBuildId).toBeNull();
  });
});
