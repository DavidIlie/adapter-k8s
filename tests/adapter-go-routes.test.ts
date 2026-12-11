// tests/adapter-go-routes.test.ts
//
// Whole-build tests for `route.go` support: the opt-in, the target-platform gate on the Go
// executable, and what lands in the pool manifests and Docker build contexts. Hermetic, in the
// style of adapter-build-context.test.ts: a mkdtemp project with a synthetic dist dir and
// synthetic adapter bundles.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createK8sAdapter } from "../src/adapter.js";
import {
  defineTarget,
  envoyNativeRouting,
  gatewayApiExposure,
  kubernetesCluster,
} from "../src/target/components.js";
import { envoyGatewayIngressSources } from "../src/target/ingress-sources.js";
import { mockAppPage, mockAppRoute, mockOutputs, mockRouting } from "./helpers/mock-outputs.js";
import type { K8sAdapterConfig } from "../src/types.js";

const baseConfig: K8sAdapterConfig = {
  pools: { web: { routes: ["appPages"] }, api: { routes: ["appRoutes"] } },
  provider: {
    gke: {
      gateway: {
        type: "gateway-api",
        className: "gke",
        hosts: [{ hostname: "example.com", tls: { enabled: true } }],
      },
    },
  },
};
const goConfig: K8sAdapterConfig = { ...baseConfig, experimental: { goRoutes: true } };

const GO_EXECUTABLE = ".next/server/go-routes-0123abcd";

function elf(machine: 0x3e | 0xb7): Buffer {
  const header = Buffer.alloc(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]); // ELF64, little endian, version 1
  header.writeUInt16LE(2, 16); // ET_EXEC
  header.writeUInt16LE(machine, 18);
  header.writeBigUInt64LE(64n, 32); // e_phoff
  header.writeUInt16LE(56, 54); // e_phentsize
  header.writeUInt16LE(1, 56); // e_phnum
  const load = Buffer.alloc(56);
  load.writeUInt32LE(1, 0); // PT_LOAD
  return Buffer.concat([header, load]);
}
const machO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);

let projectDir: string;
let bundleDir: string;
const ENV_KEYS = [
  "ADAPTER_K8S_SKIP_STAGING",
  "ADAPTER_K8S_BUNDLE_DIR",
  "ADAPTER_K8S_INTERNAL_SECRET_KEY",
  "ADAPTER_K8S_TARGET_PLATFORM",
  "SOURCE_DATE_EPOCH",
];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  delete process.env.ADAPTER_K8S_SKIP_STAGING;
  delete process.env.ADAPTER_K8S_TARGET_PLATFORM;
  projectDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "adapter-go-routes-")));
  bundleDir = mkdtempSync(path.join(os.tmpdir(), "adapter-go-bundles-"));
  for (const bundle of [
    "pool-server.cjs",
    "routing-service.cjs",
    "cache-handler.cjs",
    "go-front.go",
  ]) {
    writeFileSync(path.join(bundleDir, bundle), "// bundle");
  }
  process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
  process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "unit-test-key-0123456789abcdef0123456789";
  process.env.SOURCE_DATE_EPOCH = "1750000000";
});

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(bundleDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key]!;
  }
});

function write(rel: string, content: string | Buffer = "x", mode = 0o644): string {
  const abs = path.join(projectDir, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, { mode });
  return abs;
}

/**
 * A build with one Node page, one Node route and two Go routes, shaped like a real Next 16.5.1
 * build: the Go outputs share `filePath` (the executable) and one traced asset list.
 */
function seed(executable: Buffer, { middleware }: { middleware?: Record<string, unknown> } = {}) {
  write(".next/required-server-files.json", JSON.stringify({ config: {} }));
  write("package.json", JSON.stringify({ name: "app", type: "module" }));
  write(".next/BUILD_ID", "b12345");
  write(".next/server/chunks/chunk.js", "chunk");
  write("node_modules/next/package.json", JSON.stringify({ name: "next", version: "16.5.1" }));
  write("node_modules/next/dist/server/setup-node-env.js", "//");
  const page = write(".next/server/app/page.js", "module.exports={}");
  const nodeRoute = write(".next/server/app/api/node/route.js", "module.exports={}");
  // Deliberately not executable on disk: staging must not depend on the build tree's modes.
  const go = write(GO_EXECUTABLE, executable, 0o644);
  const embedded = write("app/api/go/data.txt", "embedded by the Go route");
  const goOutput = (id: string) => ({
    ...mockAppRoute({
      id,
      pathname: id,
      filePath: go,
      assets: { "app/api/go/data.txt": embedded },
    }),
    sourcePage: `${id}/route`,
    runtime: "go",
  });
  return {
    buildId: "b12345",
    routing: mockRouting(),
    outputs: mockOutputs({
      appPages: [mockAppPage({ pathname: "/", filePath: page, assets: {} })],
      appRoutes: [
        mockAppRoute({ id: "/api/node", pathname: "/api/node", filePath: nodeRoute, assets: {} }),
        goOutput("/api/go"),
        goOutput("/api/go/[id]"),
      ] as never,
      ...(middleware ? { middleware: middleware as never } : {}),
    }),
    projectDir,
    repoRoot: projectDir,
    distDir: path.join(projectDir, ".next"),
    config: {},
    nextVersion: "16.5.1",
  } as never;
}

const output = (...rel: string[]) => path.join(projectDir, ".k8s-adapter/output", ...rel);
const manifest = (rel: string) => JSON.parse(readFileSync(output(rel), "utf8"));

/** Every staged copy of `rel` for a pool, whichever image layer it was assigned to. */
function stagedCopies(rel: string): string[] {
  const found: string[] = [];
  for (const root of ["pools/web", "pools/api", "pool-base", "shared-context"]) {
    for (const layer of ["", "context", "content", "dependencies"]) {
      const candidate = output(root, layer, rel);
      if (existsSync(candidate)) found.push(path.relative(output(), candidate));
    }
  }
  return found;
}

describe("route.go builds", () => {
  it("refuses Go routes by default, before anything is staged", async () => {
    await expect(createK8sAdapter(baseConfig).onBuildComplete!(seed(elf(0x3e)))).rejects.toThrow(
      /\/api\/go\/route\.go \(appRoutes\).*experimental: \{ goRoutes: true \}/s,
    );
    expect(existsSync(output("pools"))).toBe(false);
    expect(existsSync(output("chart"))).toBe(false);
  });

  it("refuses proxy.go by default and validates its target ELF when Go routes are enabled", async () => {
    const proxyPath = path.join(projectDir, ".next", "server", "go-proxy-deadbeef");
    mkdirSync(path.dirname(proxyPath), { recursive: true });
    writeFileSync(proxyPath, machO, { mode: 0o755 });
    const goProxyCtx = seed(elf(0x3e), {
      middleware: {
        id: "/_middleware",
        pathname: "/_middleware",
        sourcePage: "/proxy",
        runtime: "go",
        filePath: proxyPath,
        assets: {},
      },
    });
    await expect(createK8sAdapter(baseConfig).onBuildComplete!(goProxyCtx)).rejects.toThrow(
      /proxy\.go \(middleware\)/,
    );
    await expect(createK8sAdapter(goConfig).onBuildComplete!(goProxyCtx)).rejects.toThrow(
      /Go proxy executable .*go-proxy-deadbeef cannot run in the linux\/amd64 routing-service\/pool image: it is a Mach-O executable/,
    );
    expect(existsSync(output("pools"))).toBe(false);
  });

  it("refuses a Go executable built for macOS with a Go-specific message, before staging", async () => {
    await expect(createK8sAdapter(goConfig).onBuildComplete!(seed(machO))).rejects.toThrow(
      /Go route executable .*go-routes-0123abcd cannot run in the linux\/amd64 pool image: it is a Mach-O executable \(macOS\)\. Next\.js 16\.5\.1 does not cross-compile Go executables/,
    );
    expect(existsSync(output("pools"))).toBe(false);
  });

  it("refuses a Go executable of the wrong architecture", async () => {
    process.env.ADAPTER_K8S_TARGET_PLATFORM = "linux/arm64";
    await expect(createK8sAdapter(goConfig).onBuildComplete!(seed(elf(0x3e)))).rejects.toThrow(
      /cannot run in the linux\/arm64 pool image: it is a Linux ELF executable for amd64/,
    );
  });

  it("stages the executable into the pool that owns Go routes and records it in the manifest", async () => {
    await createK8sAdapter(goConfig).onBuildComplete!(seed(elf(0x3e)));

    const api = manifest("pools/api/context/config/pool-manifest-api.json");
    expect(api.goRoutesExecutable).toBe(GO_EXECUTABLE);
    expect(api.outputs["/api/go"]).toEqual({
      id: "/api/go",
      filePath: GO_EXECUTABLE,
      pathname: "/api/go",
      type: 5,
      runtime: "go",
    });
    expect(api.outputs["/api/go/[id]"]).toMatchObject({ runtime: "go", filePath: GO_EXECUTABLE });
    expect(api.outputs["/api/node"]).toMatchObject({ runtime: "nodejs" });

    // The page pool owns no Go route: no executable path, and no copy of the binary.
    const web = manifest("pools/web/context/config/pool-manifest-web.json");
    expect(web.goRoutesExecutable).toBeUndefined();
    expect(
      Object.values(web.outputs).some((o) => (o as { runtime?: string }).runtime === "go"),
    ).toBe(false);

    const copies = stagedCopies(GO_EXECUTABLE);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^pools\/api\//);
    const staged = output(copies[0]!);
    expect(readFileSync(staged).equals(elf(0x3e))).toBe(true);
    // Executable for the image's non-root user even though the build tree's copy was 0644.
    expect(statSync(staged).mode & 0o777).toBe(0o755);

    // Traced assets of the Go routes travel with the executable.
    const assets = stagedCopies("app/api/go/data.txt");
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatch(/^pools\/api\//);
  });

  it("accepts an arm64 executable for an arm64 target", async () => {
    process.env.ADAPTER_K8S_TARGET_PLATFORM = "linux/arm64";
    await createK8sAdapter(goConfig).onBuildComplete!(seed(elf(0xb7)));
    expect(manifest("pools/api/context/config/pool-manifest-api.json").goRoutesExecutable).toBe(
      GO_EXECUTABLE,
    );
  });

  it("stages the executable once, executable, in a shared image", async () => {
    await createK8sAdapter({ ...goConfig, containerStrategy: "shared-image" }).onBuildComplete!(
      seed(elf(0x3e)),
    );
    const staged = output("shared-context", GO_EXECUTABLE);
    expect(statSync(staged).mode & 0o777).toBe(0o755);
    expect(manifest("shared-context/config/pool-manifest-api.json").goRoutesExecutable).toBe(
      GO_EXECUTABLE,
    );
    expect(
      manifest("shared-context/config/pool-manifest-web.json").goRoutesExecutable,
    ).toBeUndefined();
  });

  it("skips the platform gate for local emulation, which runs the host's own binary", async () => {
    process.env.ADAPTER_K8S_SKIP_STAGING = "1";
    await createK8sAdapter(goConfig).onBuildComplete!(seed(machO));
    expect(manifest("pool-manifest-api.json").goRoutesExecutable).toBe(GO_EXECUTABLE);
  });

  it("emits a zero-Node distroless go-front image and shell-less Deployment for a Go-only pool behind Envoy", async () => {
    mkdirSync(path.join(projectDir, ".k8s-adapter"), { recursive: true });
    writeFileSync(
      path.join(projectDir, ".k8s-adapter", "infrastructure.json"),
      JSON.stringify({
        releaseName: "demo",
        containerRegistry: "ghcr.io/example/demo",
        namespace: "default",
      }),
    );
    const envoyGoPoolConfig: K8sAdapterConfig = {
      target: defineTarget({
        cluster: kubernetesCluster(),
        exposure: gatewayApiExposure({
          className: "eg",
          hosts: [{ hostname: "app.example.com" }],
          ingressSources: envoyGatewayIngressSources({
            namespace: "envoy-gateway-system",
            gatewayClasses: ["eg"],
          }),
        }),
        routing: envoyNativeRouting(),
      }),
      experimental: { goRoutes: true },
      pools: {
        go: { routes: ["/api/go", "/api/go/**"] },
        web: { routes: ["**"] },
      },
    };
    await createK8sAdapter(envoyGoPoolConfig).onBuildComplete!(seed(elf(0x3e)));

    const goDockerfile = readFileSync(output("pools/go/Dockerfile"), "utf-8");
    expect(goDockerfile).toContain("FROM golang:1.26-bookworm AS go-front-build");
    expect(goDockerfile).toContain("COPY go-front.go ./main.go");
    expect(goDockerfile).toContain("FROM gcr.io/distroless/static-debian12:nonroot");
    expect(goDockerfile).toContain(
      "COPY --from=go-front-build --chown=0:0 --chmod=0555 /go-front /usr/local/bin/go-front",
    );
    expect(goDockerfile).toContain("COPY --from=go-front-build --chown=0:0 /runtime/ .");
    expect(goDockerfile).not.toContain("--chown=1000:1000");
    expect(goDockerfile).toContain("USER 1000");
    expect(goDockerfile).toContain('ENTRYPOINT ["/usr/local/bin/go-front"]');
    expect(goDockerfile).not.toContain("GO_ROUTES_EXECUTABLE");
    expect(goDockerfile).not.toContain("node:");

    // Go-only pool stages go-front.go at the pool root (NOT inside context/config/) so the Go
    // source never ships into /app/config/ of the runtime image.
    expect(existsSync(output("pools/go/go-front.go"))).toBe(true);
    expect(existsSync(output("pools/go/context/config/go-front.go"))).toBe(false);
    expect(existsSync(output("pools/go/context/config/routing-manifest.json"))).toBe(true);
    expect(existsSync(output("pools/go/context/config/pool-manifest.json"))).toBe(true);
    const goPoolManifest = manifest("pools/go/context/config/pool-manifest.json");
    expect(goPoolManifest.goRoutesExecutable).toBe(GO_EXECUTABLE);
    expect(goPoolManifest.fallbackPool).toBe("web");
    expect(existsSync(output("pools/go/context", GO_EXECUTABLE))).toBe(true);
    expect(existsSync(output("pools/go/context/pool-server.cjs"))).toBe(false);
    expect(existsSync(output("pools/go/context/node_modules"))).toBe(false);

    // Go-only Deployment uses go-front --sleep preStop, runtime=go label, and omits next-cache.
    const goDeployment = readFileSync(output("chart/templates/go-deployment.yaml"), "utf-8");
    expect(goDeployment).toContain('app.kubernetes.io/runtime: "go"');
    expect(goDeployment).toContain('command: ["/usr/local/bin/go-front", "--sleep",');
    expect(goDeployment).not.toContain("path: /drain");
    expect(goDeployment).not.toContain("/bin/sh");
    expect(goDeployment).not.toContain("FALLBACK_POOL_URL");
    expect(goDeployment).not.toContain("name: next-cache");

    // build-metadata.json records goOnlyPools and prefers the Node pool as defaultPool even
    // though `go` was declared first in `pools`.
    const buildMeta = manifest("build-metadata.json");
    expect(buildMeta.goOnlyPools).toEqual(["go"]);
    expect(buildMeta.defaultPool).toBe("web");
    const routingManifest = manifest("routing-manifest.json");
    expect(routingManifest.defaultPool).toBe("web");

    // Node web pool stays a normal layered Node pool.
    const webDockerfile = readFileSync(output("pools/web/Dockerfile"), "utf-8");
    expect(webDockerfile).toContain("pool-server.cjs");
  });

  it("keeps a Go-only pool on the Node image when the app has no sibling Node fallback pool", async () => {
    mkdirSync(path.join(projectDir, ".k8s-adapter"), { recursive: true });
    writeFileSync(
      path.join(projectDir, ".k8s-adapter", "infrastructure.json"),
      JSON.stringify({
        releaseName: "demo",
        containerRegistry: "ghcr.io/example/demo",
        namespace: "default",
      }),
    );
    const goOnlyBuild = (() => {
      write(".next/required-server-files.json", JSON.stringify({ config: {} }));
      write("package.json", JSON.stringify({ name: "app", type: "module" }));
      write(".next/BUILD_ID", "b12345");
      write(".next/server/chunks/chunk.js", "chunk");
      write("node_modules/next/package.json", JSON.stringify({ name: "next", version: "16.5.1" }));
      write("node_modules/next/dist/server/setup-node-env.js", "//");
      const go = write(GO_EXECUTABLE, elf(0x3e), 0o644);
      return {
        buildId: "b12345",
        routing: mockRouting(),
        outputs: mockOutputs({
          appRoutes: [
            {
              ...mockAppRoute({ id: "/api/go", pathname: "/api/go", filePath: go, assets: {} }),
              sourcePage: "/api/go/route",
              runtime: "go",
            },
          ] as never,
        }),
        projectDir,
        repoRoot: projectDir,
        distDir: path.join(projectDir, ".next"),
        config: {},
        nextVersion: "16.5.1",
      } as never;
    })();
    const singleGoPoolConfig: K8sAdapterConfig = {
      target: defineTarget({
        cluster: kubernetesCluster(),
        exposure: gatewayApiExposure({
          className: "eg",
          hosts: [{ hostname: "app.example.com" }],
          ingressSources: envoyGatewayIngressSources({
            namespace: "envoy-gateway-system",
            gatewayClasses: ["eg"],
          }),
        }),
        routing: envoyNativeRouting(),
      }),
      experimental: { goRoutes: true },
      pools: {
        go: { routes: ["**"] },
      },
    };
    await createK8sAdapter(singleGoPoolConfig).onBuildComplete!(goOnlyBuild);

    const goDockerfile = readFileSync(output("pools/go/Dockerfile"), "utf-8");
    expect(goDockerfile).toContain("pool-server.cjs");
    expect(goDockerfile).not.toContain("distroless");
    expect(existsSync(output("pools/go/go-front.go"))).toBe(false);
    expect(manifest("build-metadata.json").goOnlyPools).toBeUndefined();
  });
});
