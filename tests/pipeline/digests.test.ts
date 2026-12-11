// tests/pipeline/digests.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/cli/exec.js");

import * as exec from "../../src/cli/exec.js";
import {
  resolveDeployImageDigests,
  resolveImageDigest,
  resolveRegistryDigest,
  resolveRegistryDigestAny,
} from "../../src/pipeline/digests.js";

const SHA_A = "sha256:" + "a".repeat(64);
const SHA_B = "sha256:" + "b".repeat(64);
const SHA_D = "sha256:" + "d".repeat(64);
const craneIndex = (digest: string, architecture = "amd64") => ({
  exitCode: 0,
  stdout: JSON.stringify({
    schemaVersion: 2,
    manifests: [{ digest, platform: { os: "linux", architecture } }],
  }),
  stderr: "",
});
const dockerOk = (ref: string, sha: string) => ({
  exitCode: 0,
  stdout: `linux/amd64\n${ref.slice(0, ref.lastIndexOf(":"))}@${sha}\n`,
  stderr: "",
});

describe("resolveRegistryDigestAny (S28)", () => {
  const REF = "myregistry.example.com/ns/app:b1";
  const singleManifest = JSON.stringify({
    schemaVersion: 2,
    config: { digest: SHA_D },
    layers: [],
  });
  const imageConfig = (architecture = "amd64") => JSON.stringify({ os: "linux", architecture });

  beforeEach(() => vi.mocked(exec.execCapture).mockReset());

  it("probes crane, then skopeo, then docker manifest inspect -v", async () => {
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (cmd !== "crane") return { exitCode: 127, stdout: "", stderr: "not found" };
      if (args[0] === "manifest") return { exitCode: 0, stdout: singleManifest, stderr: "" };
      if (args[0] === "config") return { exitCode: 0, stdout: imageConfig(), stderr: "" };
      return { exitCode: 0, stdout: SHA_D + "\n", stderr: "" };
    }) as never);
    await expect(resolveRegistryDigestAny(REF, "docker")).resolves.toBe(SHA_D);

    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string) =>
      cmd === "skopeo"
        ? {
            exitCode: 0,
            stdout: JSON.stringify({
              Digest: SHA_D,
              Os: "linux",
              Architecture: "amd64",
              Variant: "",
            }),
            stderr: "",
          }
        : { exitCode: 127, stdout: "", stderr: "not found" }) as never);
    await expect(resolveRegistryDigestAny(REF, "podman")).resolves.toBe(SHA_D);

    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) =>
      cmd === "docker" && args.includes("manifest")
        ? {
            exitCode: 0,
            stdout: JSON.stringify({
              Descriptor: {
                digest: SHA_D,
                size: 1995,
                platform: { os: "linux", architecture: "amd64" },
              },
            }),
            stderr: "",
          }
        : { exitCode: 127, stdout: "", stderr: "not found" }) as never);
    await expect(resolveRegistryDigestAny(REF, "docker")).resolves.toBe(SHA_D);
  });

  it("picks the target platform child from a manifest list (default amd64 or explicit arm64)", async () => {
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) =>
      cmd === "docker" && args.includes("manifest")
        ? {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                Descriptor: {
                  digest: SHA_A,
                  platform: { os: "linux", architecture: "arm64", variant: "v8" },
                },
              },
              { Descriptor: { digest: SHA_D, platform: { os: "linux", architecture: "amd64" } } },
            ]),
            stderr: "",
          }
        : { exitCode: 127, stdout: "", stderr: "x" }) as never);

    await expect(resolveRegistryDigestAny(REF, "docker")).resolves.toBe(SHA_D);
    await expect(resolveRegistryDigestAny(REF, "docker", "linux/arm64")).resolves.toBe(SHA_A);
  });

  it("rejects mismatched or missing platform evidence across docker, crane, and skopeo", async () => {
    // Manifest list with no matching platform
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) =>
      cmd === "docker" && args.includes("manifest")
        ? {
            exitCode: 0,
            stdout: JSON.stringify([
              { Descriptor: { digest: SHA_A, platform: { os: "linux", architecture: "arm64" } } },
            ]),
            stderr: "",
          }
        : { exitCode: 127, stdout: "", stderr: "x" }) as never);
    await expect(resolveRegistryDigestAny(REF, "docker")).resolves.toBeNull();

    // amd64-only crane index when arm64 requested
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) =>
      cmd === "crane" && args[0] === "manifest"
        ? craneIndex(SHA_D, "amd64")
        : { exitCode: 127, stdout: "", stderr: "not found" }) as never);
    await expect(resolveRegistryDigestAny(REF, "docker", "linux/arm64")).resolves.toBeNull();

    // skopeo reporting wrong platform
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string) =>
      cmd === "skopeo"
        ? {
            exitCode: 0,
            stdout: JSON.stringify({ Digest: SHA_D, Os: "linux", Architecture: "amd64" }),
            stderr: "",
          }
        : { exitCode: 127, stdout: "", stderr: "not found" }) as never);
    await expect(resolveRegistryDigestAny(REF, "podman", "linux/arm64")).resolves.toBeNull();

    // Single docker manifest without platform metadata
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) =>
      cmd === "docker" && args.includes("manifest")
        ? { exitCode: 0, stdout: JSON.stringify({ Descriptor: { digest: SHA_D } }), stderr: "" }
        : { exitCode: 127, stdout: "", stderr: "not found" }) as never);
    await expect(resolveRegistryDigestAny(REF, "docker", "linux/arm64")).resolves.toBeNull();
  });

  it("skips manifest inspect for non-docker CLIs and returns null on missing probes or malformed digests", async () => {
    vi.mocked(exec.execCapture).mockResolvedValue({
      exitCode: 127,
      stdout: "",
      stderr: "x",
    } as never);
    await expect(resolveRegistryDigestAny(REF, "nerdctl")).resolves.toBeNull();
    expect(vi.mocked(exec.execCapture).mock.calls.map(([c]) => c)).not.toContain("nerdctl");
    await expect(resolveRegistryDigestAny(REF, "docker")).resolves.toBeNull();

    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (cmd !== "crane") return { exitCode: 127, stdout: "", stderr: "x" };
      if (args[0] === "manifest") return { exitCode: 0, stdout: singleManifest, stderr: "" };
      if (args[0] === "config") return { exitCode: 0, stdout: imageConfig(), stderr: "" };
      return { exitCode: 0, stdout: "not-a-digest\n", stderr: "" };
    }) as never);
    await expect(resolveRegistryDigestAny(REF, "docker")).resolves.toBeNull();
  });
});

describe("resolveRegistryDigest (S23: Artifact Registry)", () => {
  const REF = "us-central1-docker.pkg.dev/proj/nextjs/routing-service:build1";

  beforeEach(() => vi.mocked(exec.execCapture).mockReset());

  it("resolves platform-matched digest from Artifact Registry and rejects mismatched architectures", async () => {
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (cmd === "gcloud") return { exitCode: 0, stdout: SHA_A + "\n", stderr: "" };
      if (cmd === "crane" && args[0] === "manifest") return craneIndex(SHA_A, "amd64");
      return { exitCode: 127, stdout: "", stderr: "not found" };
    }) as never);

    await expect(resolveRegistryDigest(REF, "proj")).resolves.toBe(SHA_A);
    expect(vi.mocked(exec.execCapture).mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(["--format=value(image_summary.digest)", REF]),
    );
    await expect(resolveRegistryDigest(REF, "proj", "linux/arm64")).resolves.toBeNull();
  });

  it("returns null when the registry is unreachable or returns a malformed digest", async () => {
    vi.mocked(exec.execCapture).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "denied",
    });
    await expect(resolveRegistryDigest(REF, "proj")).resolves.toBeNull();

    vi.mocked(exec.execCapture).mockResolvedValueOnce({
      exitCode: 0,
      stdout: "not-a-digest\n",
      stderr: "",
    });
    await expect(resolveRegistryDigest(REF, "proj")).resolves.toBeNull();
  });
});

describe("resolveDeployImageDigests (S23/S25/S27/S28)", () => {
  const REFS: Array<[string, string]> = [
    ["ssr", "reg/nextjs-app-ssr:build1"],
    ["routingService", "reg/routing-service:build1"],
  ];
  const LOCAL = "sha256:" + "e".repeat(64);
  const REGISTRY = "sha256:" + "7".repeat(64);

  beforeEach(() => vi.mocked(exec.execCapture).mockReset());

  it("prefers platform-validated registry digests over a disagreeing or empty local daemon (GCP & generic)", async () => {
    // GCP Artifact Registry beats disagreeing local daemon (podman converts manifests on push).
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (cmd === "gcloud") {
        const ref = args.find((a) => a.includes("/")) ?? "";
        return {
          exitCode: 0,
          stdout: (ref.includes("routing") ? SHA_B : SHA_A) + "\n",
          stderr: "",
        };
      }
      if (cmd === "crane" && args[0] === "manifest") {
        return craneIndex(args[1]!.includes("routing") ? SHA_B : SHA_A);
      }
      if (cmd === "docker" && args[0] === "inspect") return dockerOk(args.at(-1)!, LOCAL);
      return { exitCode: 127, stdout: "", stderr: "not found" };
    }) as never);
    await expect(resolveDeployImageDigests({ refs: REFS, projectId: "proj" })).resolves.toEqual({
      ssr: SHA_A,
      routingService: SHA_B,
    });

    // Generic registry (no GCP project) also prefers registry over local daemon.
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (cmd === "crane" && args[0] === "manifest") return craneIndex(REGISTRY);
      if (cmd === "docker" && args.includes("inspect")) return dockerOk(args.at(-1)!, LOCAL);
      return { exitCode: 127, stdout: "", stderr: "x" };
    }) as never);
    await expect(
      resolveDeployImageDigests({
        refs: [["ssr", "myregistry.example.com/ns/app:b1"]],
        projectId: "",
        containerCli: "docker",
      }),
    ).resolves.toEqual({ ssr: REGISTRY });
  });

  it("falls back to local docker daemon when registry is unreachable, but never trusts non-docker local daemons (S25/S27/S28)", async () => {
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (cmd === "docker" && args[0] === "inspect") return dockerOk(args.at(-1)!, LOCAL);
      return { exitCode: 127, stdout: "", stderr: "offline" };
    }) as never);

    // Works for both GCP and generic (empty projectId) builds under docker.
    await expect(resolveDeployImageDigests({ refs: REFS, projectId: "proj" })).resolves.toEqual({
      ssr: LOCAL,
      routingService: LOCAL,
    });
    await expect(
      resolveDeployImageDigests({
        refs: [["ssr", "registry.example.com/ns/app:b1"]],
        projectId: "",
        containerCli: "docker",
      }),
    ).resolves.toEqual({ ssr: LOCAL });

    // Podman local RepoDigest can diverge from the registry manifest; refuse it.
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (cmd === "podman" && args.includes("inspect")) {
        const ref = args.at(-1)!;
        return {
          exitCode: 0,
          stdout: `${ref.slice(0, ref.lastIndexOf(":"))}@sha256:${"f".repeat(64)}\n`,
          stderr: "",
        };
      }
      return { exitCode: 127, stdout: "", stderr: "x" };
    }) as never);
    await expect(
      resolveDeployImageDigests({
        refs: [["ssr", "myregistry.example.com/ns/app:b1"]],
        projectId: "",
        containerCli: "podman",
      }),
    ).rejects.toThrow(/crane|skopeo/);
  });

  it("runs platform probe chain once per image and skips gcloud when digestLookup is oci-distribution", async () => {
    vi.mocked(exec.execCapture).mockImplementation((async (command: string) =>
      command === "gcloud"
        ? { exitCode: 0, stdout: LOCAL + "\n", stderr: "" }
        : { exitCode: 127, stdout: "", stderr: "not found" }) as never);

    await expect(
      resolveDeployImageDigests({
        refs: [["ssr", "us-central1-docker.pkg.dev/proj/repo/app:b1"]],
        projectId: "proj",
        allowMutableTags: true,
      }),
    ).resolves.toEqual({});
    const craneCalls = vi
      .mocked(exec.execCapture)
      .mock.calls.filter(([cmd, args]) => cmd === "crane" && args?.[0] === "manifest");
    expect(craneCalls).toHaveLength(1);

    vi.mocked(exec.execCapture).mockReset();
    vi.mocked(exec.execCapture).mockImplementation((async (command: string, args: string[]) =>
      command === "crane" && args[0] === "manifest"
        ? craneIndex(SHA_D)
        : { exitCode: 127, stdout: "", stderr: "not found" }) as never);

    await expect(
      resolveDeployImageDigests({
        refs: [["ssr", "us-central1-docker.pkg.dev/proj/repo/app:b1"]],
        projectId: "proj",
        digestLookup: { kind: "oci-distribution" },
      }),
    ).resolves.toEqual({ ssr: SHA_D });
    expect(vi.mocked(exec.execCapture).mock.calls.some(([cmd]) => cmd === "gcloud")).toBe(false);
  });

  it("rejects an amd64-only registry and local image when targetPlatform is arm64", async () => {
    const INDEX = "sha256:" + "1".repeat(64);
    vi.mocked(exec.execCapture).mockImplementation((async (cmd: string, args: string[]) => {
      if (cmd === "gcloud") return { exitCode: 0, stdout: INDEX + "\n", stderr: "" };
      if (cmd === "crane" && args[0] === "manifest") return craneIndex(SHA_A, "amd64");
      if (cmd === "skopeo") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ Digest: INDEX, Os: "linux", Architecture: "amd64" }),
          stderr: "",
        };
      }
      if (cmd === "docker" && args.includes("manifest")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { Descriptor: { digest: SHA_A, platform: { os: "linux", architecture: "amd64" } } },
          ]),
          stderr: "",
        };
      }
      if (cmd === "docker" && args[0] === "inspect") return dockerOk(args.at(-1)!, SHA_A);
      return { exitCode: 127, stdout: "", stderr: "not found" };
    }) as never);

    await expect(
      resolveDeployImageDigests({
        refs: [["ssr", "us-docker.pkg.dev/p/r/app:b1"]],
        projectId: "p",
        targetPlatform: "linux/arm64",
      }),
    ).rejects.toThrow(/No registry probe could pin/);
  });

  it("fails closed naming unpinned images (GCP & generic) unless --allow-mutable-tags opts out", async () => {
    vi.mocked(exec.execCapture).mockResolvedValue({ exitCode: 1, stdout: "", stderr: "nope" });

    const err = await resolveDeployImageDigests({ refs: REFS, projectId: "proj" }).catch((e) => e);
    expect(err.message).toMatch(/--allow-mutable-tags/);
    expect(err.message).toMatch(/routing-service:build1/);

    await expect(
      resolveDeployImageDigests({
        refs: [["ssr", "registry.example.com/ns/app:b1"]],
        projectId: "",
      }),
    ).rejects.toThrow(/--allow-mutable-tags/);

    await expect(
      resolveDeployImageDigests({ refs: REFS, projectId: "proj", allowMutableTags: true }),
    ).resolves.toEqual({});
  });
});

describe("resolveImageDigest", () => {
  function mockInspect(stdout: string, exitCode = 0) {
    vi.mocked(exec.execCapture).mockResolvedValue({
      exitCode,
      stdout: exitCode === 0 ? `linux/amd64\n${stdout}` : stdout,
      stderr: "",
    });
  }

  it("selects the RepoDigest entry whose repository matches the pushed image", async () => {
    mockInspect(`other.registry/nextjs-app-ssr@${SHA_B}\ngcr.io/proj/nextjs-app-ssr@${SHA_A}\n`);
    await expect(resolveImageDigest("gcr.io/proj/nextjs-app-ssr:b1")).resolves.toBe(SHA_A);
  });

  it("returns null on unmatched repo, failed/empty inspect, malformed digest, or platform mismatch", async () => {
    mockInspect(`other.registry/nextjs-app-ssr@${SHA_B}\n`);
    await expect(resolveImageDigest("gcr.io/proj/nextjs-app-ssr:b1")).resolves.toBeNull();

    mockInspect("", 1);
    await expect(resolveImageDigest("gcr.io/proj/nextjs-app-ssr:b1")).resolves.toBeNull();

    mockInspect("\n");
    await expect(resolveImageDigest("gcr.io/proj/nextjs-app-ssr:b1")).resolves.toBeNull();

    mockInspect("gcr.io/proj/nextjs-app-ssr@sha256:nope\n");
    await expect(resolveImageDigest("gcr.io/proj/nextjs-app-ssr:b1")).resolves.toBeNull();

    mockInspect(`gcr.io/proj/nextjs-app-ssr@${SHA_A}\n`);
    await expect(
      resolveImageDigest("gcr.io/proj/nextjs-app-ssr:b1", "docker", "linux/arm64"),
    ).resolves.toBeNull();
  });
});
