// tests/pipeline/images.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/cli/exec.js");

import {
  assertSafePoolName,
  buildDockerCommands,
  refreshFetchCacheStaging,
} from "../../src/pipeline/images.js";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

describe("refreshFetchCacheStaging", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(path.join(os.tmpdir(), "deploy-fetch-cache-"));
  });
  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  const write = (rel: string, content = "x") => {
    const abs = path.join(projectDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };

  it("refreshes from a sibling relocated build source via symlinks and replaces stale entries", () => {
    const workspace = projectDir;
    write("build/cache/fetch-cache/late", "late write");
    const appDir = path.join(workspace, "App");
    mkdirSync(path.join(appDir, ".k8s-adapter/relocated-next-dist/cache/fetch-cache"), {
      recursive: true,
    });
    writeFileSync(
      path.join(appDir, ".k8s-adapter/relocated-next-dist/cache/fetch-cache/stale"),
      "x",
    );
    const alias = path.join(workspace, "app");
    if (!existsSync(alias)) symlinkSync(appDir, alias);
    symlinkSync("build", path.join(workspace, "build-link"));

    const output = path.join(appDir, ".k8s-adapter/output");
    const seed = "pools/ssr/context/.k8s-adapter/fetch-cache-seed";
    mkdirSync(path.join(output, seed), { recursive: true });
    writeFileSync(path.join(output, seed, "stale"), "x");

    refreshFetchCacheStaging(alias, output, {
      distDir: ".k8s-adapter/relocated-next-dist",
      fetchCacheSource: { workspace: "..", dist: "build-link" },
      pools: ["ssr"],
      containerStrategy: "traced-assets",
    });
    expect(readFileSync(path.join(output, seed, "late"), "utf8")).toBe("late write");
    expect(existsSync(path.join(output, seed, "stale"))).toBe(false);
  });

  it("stages fetch-cache into traced-assets pools and shared-image context, replacing stale files wholesale", () => {
    const output = path.join(projectDir, ".k8s-adapter/output");
    write(".next/cache/fetch-cache/abc123", "entry-bytes");
    write(".k8s-adapter/output/pools/ssr/context/pool-server.cjs");
    write(".k8s-adapter/output/pools/api/context/pool-server.cjs");
    write(".k8s-adapter/output/shared-context/pool-server.cjs");
    write(".k8s-adapter/output/shared-context/.k8s-adapter/fetch-cache-seed/stale", "stale");

    refreshFetchCacheStaging(projectDir, output, {
      distDir: ".next",
      pools: ["ssr", "api"],
      containerStrategy: "traced-assets",
    });
    for (const pool of ["ssr", "api"]) {
      expect(
        readFileSync(
          path.join(output, `pools/${pool}/context/.k8s-adapter/fetch-cache-seed/abc123`),
          "utf8",
        ),
      ).toBe("entry-bytes");
    }

    refreshFetchCacheStaging(projectDir, output, {
      distDir: ".next",
      pools: ["default"],
      containerStrategy: "shared-image",
    });
    const sharedSeed = path.join(output, "shared-context/.k8s-adapter/fetch-cache-seed");
    expect(readFileSync(path.join(sharedSeed, "abc123"), "utf8")).toBe("entry-bytes");
    expect(existsSync(path.join(sharedSeed, "stale"))).toBe(false);
  });

  it("stages into shared-base-v1 and layered-pool-v1 layers while clearing stale context seeds", () => {
    const output = path.join(projectDir, ".k8s-adapter/output");
    write(".next/cache/fetch-cache/abc123", "entry-bytes");
    write(".k8s-adapter/output/pool-base/fetch-cache/.keep");
    write(".k8s-adapter/output/pools/ssr/context/.k8s-adapter/fetch-cache-seed/stale", "old");
    write(".k8s-adapter/output/pools/api/context/.k8s-adapter/fetch-cache-seed/stale", "old");

    refreshFetchCacheStaging(projectDir, output, {
      distDir: ".next",
      pools: ["ssr", "api"],
      containerStrategy: "traced-assets",
      poolImageLayout: "shared-base-v1",
    });
    expect(
      readFileSync(
        path.join(output, "pool-base/fetch-cache/.k8s-adapter/fetch-cache-seed/abc123"),
        "utf8",
      ),
    ).toBe("entry-bytes");
    for (const pool of ["ssr", "api"]) {
      expect(
        existsSync(path.join(output, `pools/${pool}/context/.k8s-adapter/fetch-cache-seed`)),
      ).toBe(false);
    }

    mkdirSync(path.join(output, "pools/app/fetch-cache"), { recursive: true });
    write(".k8s-adapter/output/pools/app/context/.k8s-adapter/fetch-cache-seed/stale", "old");
    refreshFetchCacheStaging(projectDir, output, {
      distDir: ".next",
      pools: ["app"],
      containerStrategy: "traced-assets",
      poolImageLayout: "layered-pool-v1",
    });
    expect(
      readFileSync(
        path.join(output, "pools/app/fetch-cache/.k8s-adapter/fetch-cache-seed/abc123"),
        "utf8",
      ),
    ).toBe("entry-bytes");
    expect(existsSync(path.join(output, "pools/app/context/.k8s-adapter/fetch-cache-seed"))).toBe(
      false,
    );
  });

  it("no-ops when no fetch-cache exists and rejects escaping distDir or unsupported layouts", () => {
    const output = path.join(projectDir, ".k8s-adapter/output");
    write(".k8s-adapter/output/pools/ssr/context/pool-server.cjs");
    refreshFetchCacheStaging(projectDir, output, {
      distDir: ".next",
      pools: ["ssr", "ghost"],
      containerStrategy: "traced-assets",
    });
    expect(existsSync(path.join(output, "pools/ssr/context/.k8s-adapter/fetch-cache-seed"))).toBe(
      false,
    );

    // Path traversal guard on build-controlled distDir
    write(".next/cache/fetch-cache/abc", "x");
    const victim = path.join(path.dirname(projectDir), `victim-${path.basename(projectDir)}`);
    mkdirSync(path.join(victim, "cache/fetch-cache"), { recursive: true });
    writeFileSync(path.join(victim, "cache/fetch-cache/leak"), "outside");
    try {
      expect(() =>
        refreshFetchCacheStaging(projectDir, output, {
          distDir: `../${path.basename(victim)}`,
          pools: ["ssr"],
          containerStrategy: "traced-assets",
        }),
      ).toThrow(/distDir/);
    } finally {
      rmSync(victim, { recursive: true, force: true });
    }

    expect(() =>
      refreshFetchCacheStaging(projectDir, output, {
        pools: ["ssr"],
        containerStrategy: "traced-assets",
        poolImageLayout: "shared-base-v2",
      }),
    ).toThrow(/Unsupported.*shared-base-v2.*Upgrade/);
  });
});

describe("buildDockerCommands", () => {
  it("generates traced-assets build/push/auth commands with docker default, routing image, and --platform on builds only", () => {
    const registry = "us-central1-docker.pkg.dev/my-project/nextjs";
    const commands = buildDockerCommands({
      pools: ["ssr", "api"],
      buildId: "abc123",
      registry,
      outputDir: ".k8s-adapter/output",
      containerStrategy: "traced-assets",
    });

    // 1 auth + 2 pools × (build + push) + 2 routing = 7 commands
    expect(commands).toHaveLength(7);
    expect(commands[0]!.description).toContain("Docker authentication");
    expect(
      commands.filter((c) => c.command !== "gcloud").every((c) => c.command === "docker"),
    ).toBe(true);
    expect(commands[1]!.args).toEqual(
      expect.arrayContaining([
        "build",
        ".k8s-adapter/output/pools/ssr",
        `${registry}/nextjs-ssr:abc123`,
      ]),
    );
    expect(commands[2]!.args).toEqual(
      expect.arrayContaining(["push", `${registry}/nextjs-ssr:abc123`]),
    );
    expect(commands.find((c) => c.description.includes("routing service"))!.args).toContain(
      `${registry}/nextjs-routing-service:abc123`,
    );

    const builds = commands.filter((c) => c.args.includes("build"));
    expect(builds).toHaveLength(3);
    for (const b of builds) expect(b.args).toContain("--platform=linux/amd64");
    for (const p of commands.filter((c) => c.args.includes("push"))) {
      expect(p.args.join(" ")).not.toContain("--platform");
    }
  });

  it("honors containerCli, targetPlatform, includeRoutingService: false, and shared-image strategy", () => {
    const podman = buildDockerCommands({
      pools: ["ssr"],
      buildId: "abc123",
      registry: "ghcr.io/example/app",
      outputDir: "out",
      containerStrategy: "traced-assets",
      containerCli: "podman",
      targetPlatform: "linux/arm64",
      includeRoutingService: false,
    });
    expect(podman).toHaveLength(2);
    expect(podman.every((c) => c.command === "podman")).toBe(true);
    expect(podman[0]!.args).toContain("--platform=linux/arm64");
    expect(podman.some((c) => c.description.includes("routing service"))).toBe(false);

    const registry = "us-central1-docker.pkg.dev/my-project/nextjs";
    const shared = buildDockerCommands({
      pools: ["ssr", "api"],
      buildId: "abc123",
      registry,
      outputDir: ".k8s-adapter/output",
      containerStrategy: "shared-image",
    });
    expect(shared).toHaveLength(5);
    expect(shared[1]!.args).toEqual(
      expect.arrayContaining([
        "build",
        ".k8s-adapter/output/shared-context",
        `${registry}/nextjs:abc123`,
      ]),
    );
  });

  it("builds one local shared-base-v1 image, verifies visibility, and wires POOL_BASE_IMAGE to thin pools", () => {
    const commands = buildDockerCommands({
      pools: ["web", "api"],
      buildId: "abc123",
      registry: "ghcr.io/example/app",
      outputDir: ".k8s-adapter/output",
      containerStrategy: "traced-assets",
      poolImageLayout: "shared-base-v1",
      includeRoutingService: false,
    });

    expect(commands).toHaveLength(6);
    expect(commands[0]!.description).toBe("Build shared pool base");
    expect(commands[0]!.args.at(-1)).toBe(".k8s-adapter/output/pool-base");
    const baseTag = commands[0]!.args[commands[0]!.args.indexOf("-t") + 1]!;
    expect(baseTag).toMatch(/^localhost\/adapter-k8s-pool-base:[a-f0-9]{24}$/);
    expect(commands.filter((c) => c.description.includes("Push shared"))).toEqual([]);
    expect(commands[1]).toEqual({
      description: "Verify shared pool base is visible in the container CLI image store",
      command: "docker",
      args: ["image", "inspect", baseTag],
    });
    for (const pool of ["web", "api"]) {
      const build = commands.find((c) => c.description === `Build ${pool} image`)!;
      expect(build.args).toEqual(
        expect.arrayContaining(["--build-arg", `POOL_BASE_IMAGE=${baseTag}`]),
      );
      expect(build.args.at(-1)).toBe(`.k8s-adapter/output/pools/${pool}`);
    }
  });

  it("derives release-scoped repository names and honors explicit repository overrides", () => {
    const registry = "ghcr.io/my-org";
    const byRelease = buildDockerCommands({
      releaseName: "blog",
      pools: ["ssr"],
      buildId: "b1",
      registry,
      outputDir: "out",
      containerStrategy: "traced-assets",
    });
    expect(byRelease.some((c) => c.args.includes(`${registry}/blog-ssr:b1`))).toBe(true);
    expect(byRelease.some((c) => c.args.includes(`${registry}/blog-routing-service:b1`))).toBe(
      true,
    );

    const legacy = buildDockerCommands({
      releaseName: "blog",
      pools: ["ssr"],
      buildId: "b1",
      registry,
      outputDir: "out",
      containerStrategy: "traced-assets",
      repositoryPrefix: "nextjs-app",
      routingServiceRepository: "routing-service",
    });
    expect(legacy.some((c) => c.args.includes(`${registry}/nextjs-app-ssr:b1`))).toBe(true);
    expect(legacy.some((c) => c.args.includes(`${registry}/routing-service:b1`))).toBe(true);
  });

  it("uses composed registryAuthentication instead of hostname inference and rejects host mismatch", () => {
    const registry = "us-central1-docker.pkg.dev/my-project/nextjs";
    const ambient = buildDockerCommands({
      pools: ["ssr"],
      buildId: "abc123",
      registry,
      outputDir: "out",
      containerStrategy: "traced-assets",
      registryAuthentication: { kind: "ambient-credentials" },
    });
    expect(ambient.some((c) => c.command === "gcloud")).toBe(false);

    expect(() =>
      buildDockerCommands({
        pools: ["ssr"],
        buildId: "abc123",
        registry,
        outputDir: "out",
        containerStrategy: "traced-assets",
        registryAuthentication: {
          kind: "gcloud-docker-helper",
          registryHost: "europe-west1-docker.pkg.dev",
        },
      }),
    ).toThrow(/authentication names host.*repository uses/i);
  });

  it("rejects unknown poolImageLayout and colliding explicit imageRepositories maps", () => {
    expect(() =>
      buildDockerCommands({
        pools: ["web", "api"],
        buildId: "abc123",
        registry: "ghcr.io/example/app",
        outputDir: "out",
        containerStrategy: "traced-assets",
        poolImageLayout: "shared-base-v2" as never,
      }),
    ).toThrow(/Unsupported.*shared-base-v2.*Upgrade/);

    for (const [containerStrategy, imageRepositories] of [
      ["traced-assets", { shared: "blog", pools: { ssr: "blog-ssr" }, routingService: "blog-ssr" }],
      ["shared-image", { shared: "blog", pools: { ssr: "blog" }, routingService: "blog" }],
    ] as const) {
      expect(() =>
        buildDockerCommands({
          pools: ["ssr"],
          buildId: "abc123",
          registry: "ghcr.io/example",
          outputDir: "out",
          containerStrategy,
          imageRepositories,
        }),
      ).toThrow(/Image repository collision/);
    }
  });

  it("skips POOL_BASE_IMAGE build-arg and fetch-cache re-staging for goOnlyPools", () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), "images-go-only-"));
    try {
      mkdirSync(path.join(projectDir, ".next/cache/fetch-cache"), { recursive: true });
      writeFileSync(path.join(projectDir, ".next/cache/fetch-cache/entry"), "cached");
      mkdirSync(path.join(projectDir, ".k8s-adapter/output/pools/go/context"), { recursive: true });
      mkdirSync(path.join(projectDir, ".k8s-adapter/output/pools/web/context"), {
        recursive: true,
      });

      refreshFetchCacheStaging(projectDir, path.join(projectDir, ".k8s-adapter/output"), {
        distDir: ".next",
        pools: ["go", "web"],
        goOnlyPools: ["go"],
        containerStrategy: "traced-assets",
      });

      expect(
        existsSync(
          path.join(
            projectDir,
            ".k8s-adapter/output/pools/go/context/.k8s-adapter/fetch-cache-seed",
          ),
        ),
      ).toBe(false);
      expect(
        existsSync(
          path.join(
            projectDir,
            ".k8s-adapter/output/pools/web/context/.k8s-adapter/fetch-cache-seed/entry",
          ),
        ),
      ).toBe(true);

      const commands = buildDockerCommands({
        pools: ["go", "web", "api"],
        goOnlyPools: ["go"],
        buildId: "abc123",
        registry: "ghcr.io/example",
        outputDir: "out",
        containerStrategy: "traced-assets",
        poolImageLayout: "shared-base-v1",
      });
      expect(
        commands.find((c) => c.description === "Build go image")?.args.join(" "),
      ).not.toContain("POOL_BASE_IMAGE");
      expect(commands.find((c) => c.description === "Build web image")?.args.join(" ")).toContain(
        "POOL_BASE_IMAGE=",
      );
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe("assertSafePoolName (L15)", () => {
  it("accepts valid lowercase DNS-label pool names and rejects traversal/metacharacter names", () => {
    expect(() => assertSafePoolName("default")).not.toThrow();
    expect(() => assertSafePoolName("web-1")).not.toThrow();

    for (const bad of ["../evil", "pool/sub", "pool,evil", "Pool", ""]) {
      expect(() => assertSafePoolName(bad)).toThrow(/Invalid pool name/);
    }
  });
});
