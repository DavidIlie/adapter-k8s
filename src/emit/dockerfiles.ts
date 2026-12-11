// src/emit/dockerfiles.ts
import { DEFAULT_TARGET_PLATFORM, targetNodeCpu, type TargetPlatform } from "../target-platform.js";

import {
  assertSafeBaseImage,
  assertSafeBuildId,
  assertSafePoolName,
  assertSafeSystemPackageName,
} from "./templates/utils.js";

// Node 24 (>= 24.12.0) is the tested and required serving runtime: generated custom-route regexes
// use scoped `(?i:...)` modifiers (SyntaxError on Node <= 22) to preserve Next's split
// custom/filesystem case policy across `@next/routing`'s single global flag, and Node 24 < 24.12.0
// has a V8 regexp interpreter bug where the first interpreted run of `(?i:...)` can miss
// case-insensitive matches.
//
// Deliberately track the floating `node:24-slim` tag instead of pinning an exact patch release:
// every official Node 24 image published since Dec 2025 (>= 24.12.0) includes the V8 fix, while
// an exact patch tag freezes Node security patches (e.g. 24.22.1 / 24.22.3). Both serving
// runtimes enforce `assertSupportedNodeVersion` + `probeScopedCaseInsensitiveRegex` at boot so a
// stale local cache, registry mirror, or old `ADAPTER_K8S_NODE_BASE_DIGEST` pin (< 24.12.0) fails
// closed before readiness.
export const DEFAULT_EMITTED_NODE_VERSION = "24";

/**
 * S31 (SUPPLY CHAIN). Optional immutable digest for the emitted base image, e.g.
 * `sha256:…`. When set, every emitted `FROM` becomes `node:<version>-slim@<digest>` so a
 * rebuild of the same source cannot silently pick up a different base — a `node:24-slim` tag
 * moves on every upstream patch release, and compromise of that tag is code execution inside
 * every pool and the routing service.
 *
 * NOT defaulted to a pinned value on purpose: a digest or patch tag baked into this repo would go
 * stale the moment upstream publishes a security patch, and an adapter that pins its users to an
 * unpatched base is worse than one that tracks the tag. This is the seam for a deployer who
 * wants reproducibility (set ADAPTER_K8S_NODE_BASE_DIGEST in CI to a Node >= 24.12.0 digest and
 * update it deliberately); the honest default is to track `node:24-slim` and rely on
 * `imagePullPolicy`, rebuilds, and the boot-time `(?i:...)` self-test.
 */
export const NODE_BASE_DIGEST_ENV = "ADAPTER_K8S_NODE_BASE_DIGEST";

export function resolveBaseImageRef(baseImage?: string): string {
  if (baseImage !== undefined) {
    assertSafeBaseImage(baseImage);
    return baseImage;
  }
  const digest = process.env[NODE_BASE_DIGEST_ENV];
  if (!digest) return `node:${DEFAULT_EMITTED_NODE_VERSION}-slim`;
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) {
    throw new Error(
      `Invalid ${NODE_BASE_DIGEST_ENV}: ${JSON.stringify(digest)} — expected sha256:<64 hex>. ` +
        `It is interpolated into the emitted Dockerfile's FROM line.`,
    );
  }
  return `node:${DEFAULT_EMITTED_NODE_VERSION}-slim@${digest}`;
}

/**
 * Cached OS-package install layer placed BEFORE `COPY` and BEFORE `USER node`, so BuildKit
 * reuses the layer across application code rebuilds whenever the required package set is
 * unchanged. Every package name is validated at the point of consumption (AGENTS.md).
 */
function systemPackagesInstallStep(systemPackages?: readonly string[]): string {
  if (!systemPackages || systemPackages.length === 0) return "";
  const unique = new Set<string>();
  for (const pkg of systemPackages) {
    assertSafeSystemPackageName(pkg);
    unique.add(pkg);
  }
  const sorted = [...unique].sort();
  return `RUN apt-get update && apt-get install -y --no-install-recommends ${sorted.join(" ")} \\
 && rm -rf /var/lib/apt/lists/*
`;
}

// installSharpVersion lands inside a Dockerfile RUN instruction — validate at the
// point of consumption (repo convention): npm version strings only, so a tampered
// sharp package.json can't inject shell into the emitted Dockerfile.
function assertSafeSharpVersion(version: string): void {
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)) {
    throw new Error(
      `Unsafe sharp version for the emitted Dockerfile: ${JSON.stringify(version)} — ` +
        `expected an npm version string ([0-9A-Za-z.+-] only).`,
    );
  }
}

// Build inside the target image so local builds need no Go toolchain. The final binary
// is static and shared by the Node container and its Go-only sidecar.
function middleCacheBuild(source: string, enabled: boolean): string {
  if (!enabled) return "";
  return `FROM golang:1.26-bookworm AS middle-cache-build
WORKDIR /build
COPY ${source}/config/middle-cache.go ./main.go
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /middle-cache main.go
`;
}

function middleCacheCopy(enabled: boolean): string {
  return enabled
    ? "COPY --from=middle-cache-build /middle-cache /usr/local/bin/middle-cache\n"
    : "";
}

// The in-image sharp install, shared by both emitted app Dockerfiles.
// Keep it outside /app: npm would otherwise prune traced packages that are deliberately
// absent from the minimal staged package.json before the container ever starts.
function sharpInstallStep(installSharpVersion: string, targetPlatform: TargetPlatform): string {
  assertSafeSharpVersion(installSharpVersion);
  const cpu = targetNodeCpu(targetPlatform);
  return `# Build host had no ${targetPlatform} sharp binding to stage — install it in-image so
# /_next/image gets the native package matching this single-platform image.
RUN npm install --prefix /tmp/adapter-k8s-sharp --no-save --no-audit --no-fund \\
    --os=linux --cpu=${cpu} --libc=glibc sharp@${installSharpVersion} \\
 && cp -R /tmp/adapter-k8s-sharp/node_modules/. /app/node_modules/ \\
 && rm -rf /tmp/adapter-k8s-sharp \\
 && npm cache clean --force
`;
}

export function generateDockerfile({
  containerStrategy: _containerStrategy,
  targetPlatform = DEFAULT_TARGET_PLATFORM,
  buildId,
  installSharpVersion,
  middleCache = false,
  baseImage,
  systemPackages,
}: {
  containerStrategy: "shared-image" | "traced-assets";
  targetPlatform?: TargetPlatform;
  buildId: string;
  /**
   * See generatePoolDockerfile. N50 (review #30): the shared-image context copies the app's
   * node_modules, which contains the BUILD HOST's @img/* platform packages — on a
   * host platform, which may not match the selected Linux/glibc target,
   * so this strategy needs the same in-image install fallback.
   */
  installSharpVersion?: string;
  middleCache?: boolean;
  baseImage?: string;
  systemPackages?: readonly string[];
}): string {
  assertSafeBuildId(buildId);
  // `=== undefined` (not falsy): an EMPTY version string must reach the validator, which
  // rejects it, rather than silently skipping the install step.
  const sharpInstall =
    installSharpVersion === undefined ? "" : sharpInstallStep(installSharpVersion, targetPlatform);
  const aptInstall = systemPackagesInstallStep(systemPackages);
  return `${middleCacheBuild(".", middleCache)}FROM ${resolveBaseImageRef(baseImage)}
${middleCacheCopy(middleCache)}WORKDIR /app
${aptInstall}COPY --chown=node:node . .
${sharpInstall}ENV NODE_ENV=production
ENV NEXT_BUILD_ID=${buildId}
ENV CONFIG_DIR=/app/config
EXPOSE 3000
USER node
CMD ["node", "pool-server.cjs"]
`;
}

export function generatePoolDockerfile({
  poolName,
  targetPlatform = DEFAULT_TARGET_PLATFORM,
  buildId,
  installSharpVersion,
  middleCache = false,
  layered = false,
  baseImage,
  systemPackages,
}: {
  poolName: string;
  targetPlatform?: TargetPlatform;
  buildId: string;
  /**
   * When the build host could not supply the target platform's native sharp packages
   * (adapter.ts stageSharpRuntimePackages), install sharp inside the image —
   * npm running in the target container resolves the correct platform binding.
   * Pinned to the app's resolved sharp version so the native ABI matches the
   * staged sharp JS package.
   */
  installSharpVersion?: string;
  middleCache?: boolean;
  /**
   * True when the standalone pool context was partitioned into `dependencies/`, `content/`,
   * and `fetch-cache/` (single-pool `layered-pool-v1` builds) so code-only edits preserve
   * the cached dependency layer and optional sharp install layer.
   */
  layered?: boolean;
  baseImage?: string;
  systemPackages?: readonly string[];
}): string {
  assertSafeBuildId(buildId);
  assertSafePoolName(poolName);
  // `=== undefined` (not falsy): an EMPTY version string must reach the validator, which
  // rejects it, rather than silently skipping the install step.
  const sharpInstall =
    installSharpVersion === undefined ? "" : sharpInstallStep(installSharpVersion, targetPlatform);
  const aptInstall = systemPackagesInstallStep(systemPackages);
  if (layered) {
    return `${middleCacheBuild("content", middleCache)}FROM ${resolveBaseImageRef(baseImage)}
${middleCacheCopy(middleCache)}WORKDIR /app
${aptInstall}COPY --chown=node:node dependencies/ .
${sharpInstall}COPY --chown=node:node content/ .
${/* keep fetch-cache last so rebuilds reuse dependency and content layers */ ""}COPY --chown=node:node fetch-cache/ .
ENV NODE_ENV=production
ENV POOL_NAME=${poolName}
ENV NEXT_BUILD_ID=${buildId}
ENV CONFIG_DIR=/app/config
EXPOSE 3000
USER node
CMD ["node", "pool-server.cjs"]
`;
  }
  // context/ is prepared by the adapter with exactly what's needed.
  return `${middleCacheBuild("context", middleCache)}FROM ${resolveBaseImageRef(baseImage)}
${middleCacheCopy(middleCache)}WORKDIR /app
${aptInstall}COPY --chown=node:node context/ .
${sharpInstall}ENV NODE_ENV=production
ENV POOL_NAME=${poolName}
ENV NEXT_BUILD_ID=${buildId}
ENV CONFIG_DIR=/app/config
EXPOSE 3000
USER node
CMD ["node", "pool-server.cjs"]
`;
}

/** Parent image for traced-assets builds with more than one pool. */
export function generatePoolBaseDockerfile({
  targetPlatform = DEFAULT_TARGET_PLATFORM,
  buildId,
  installSharpVersion,
  middleCache = false,
  baseImage,
  systemPackages,
}: {
  targetPlatform?: TargetPlatform;
  buildId: string;
  installSharpVersion?: string;
  middleCache?: boolean;
  baseImage?: string;
  systemPackages?: readonly string[];
}): string {
  assertSafeBuildId(buildId);
  const sharpInstall =
    installSharpVersion === undefined ? "" : sharpInstallStep(installSharpVersion, targetPlatform);
  const aptInstall = systemPackagesInstallStep(systemPackages);
  return `${middleCacheBuild("content", middleCache)}FROM ${resolveBaseImageRef(baseImage)}
${middleCacheCopy(middleCache)}WORKDIR /app
${aptInstall}COPY --chown=node:node dependencies/ .
${sharpInstall}COPY --chown=node:node content/ .
${/* keep fetch-cache last so rebuilds reuse dependency and content layers */ ""}COPY --chown=node:node fetch-cache/ .
ENV NODE_ENV=production
ENV NEXT_BUILD_ID=${buildId}
ENV CONFIG_DIR=/app/config
EXPOSE 3000
USER node
CMD ["node", "pool-server.cjs"]
`;
}

/** Thin pool delta layered over the local parent built by the deploy command. */
export function generateLayeredPoolDockerfile({
  poolName,
  buildId,
}: {
  poolName: string;
  buildId: string;
}): string {
  assertSafeBuildId(buildId);
  assertSafePoolName(poolName);
  return `ARG POOL_BASE_IMAGE=localhost/adapter-k8s-pool-base-required--update-cli:latest
FROM \${POOL_BASE_IMAGE}
COPY --chown=node:node context/ .
ENV POOL_NAME=${poolName}
ENV NEXT_BUILD_ID=${buildId}
ENV CONFIG_DIR=/app/config
EXPOSE 3000
USER node
CMD ["node", "pool-server.cjs"]
`;
}

export const DEFAULT_GO_FRONT_BUILDER_IMAGE = "golang:1.26-bookworm";
export const DEFAULT_GO_ONLY_BASE_IMAGE = "gcr.io/distroless/static-debian12:nonroot";

const SAFE_DOCKER_PATH_RE = /^[A-Za-z0-9._/@-]+$/;

function assertSafeDockerPath(
  value: string,
  field: string,
  { allowAbsolute }: { allowAbsolute: boolean },
): void {
  if (
    value.length === 0 ||
    value.length > 512 ||
    !SAFE_DOCKER_PATH_RE.test(value) ||
    (!allowAbsolute && value.startsWith("/")) ||
    value.split("/").includes("..")
  ) {
    throw new Error(
      `Invalid ${field} ${JSON.stringify(value)}: expected a safe ${allowAbsolute ? "POSIX" : "relative"} path ` +
        `matching ${SAFE_DOCKER_PATH_RE} with no ".." segments.`,
    );
  }
}

/**
 * Multi-stage distroless Dockerfile for a dedicated zero-Node Go-only pool.
 *
 * Stage 1 compiles `go-front` (zero external dependencies, `CGO_ENABLED=0`) from
 * `go-front.go` staged at the pool build-context root (outside `context/` so the Go
 * source file does not ship into `/app/config/` of the final runtime image). Stage 2
 * uses `gcr.io/distroless/static-debian12:nonroot` with ZERO Node.js runtime or shell,
 * running as UID 1000 (matching `deployment.ts` `runAsUser: 1000`), staging `go-front`,
 * Next's compiled Go routes binary, traced assets, and the baked manifests under `/app/config`.
 */
export function renderGoOnlyPoolDockerfile({
  poolName,
  buildId,
  goFrontSource = "go-front.go",
  contextDir = "context",
  goBuilderImage = DEFAULT_GO_FRONT_BUILDER_IMAGE,
  baseImage = DEFAULT_GO_ONLY_BASE_IMAGE,
}: {
  poolName: string;
  buildId: string;
  /** Build-context-relative path to the staged `go-front.go` source file. */
  goFrontSource?: string;
  /** Build-context-relative directory holding the Go routes binary, traced assets, and `config/{routing,pool}-manifest.json`. */
  contextDir?: string;
  goBuilderImage?: string;
  baseImage?: string;
}): string {
  assertSafeBuildId(buildId);
  assertSafePoolName(poolName);
  assertSafeDockerPath(goFrontSource, "goFrontSource", { allowAbsolute: false });
  assertSafeDockerPath(contextDir, "contextDir", { allowAbsolute: false });
  assertSafeBaseImage(goBuilderImage, "goBuilderImage");
  assertSafeBaseImage(baseImage, "baseImage");

  const normalizedContext = contextDir.endsWith("/") ? contextDir : `${contextDir}/`;

  return `FROM ${goBuilderImage} AS go-front-build
WORKDIR /build
COPY ${goFrontSource} ./main.go
RUN go mod init adapter-k8s/go-front \\
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /go-front .
COPY --chown=0:0 ${normalizedContext} /runtime/
# Preserve execute permission on the staged Go routes binary at its manifest-defined path.
RUN chmod -R a=rX /runtime \\
 && chmod 0444 /runtime/config/routing-manifest.json /runtime/config/pool-manifest.json

FROM ${baseImage}
WORKDIR /app
COPY --from=go-front-build --chown=0:0 --chmod=0555 /go-front /usr/local/bin/go-front
COPY --from=go-front-build --chown=0:0 /runtime/ .
ENV POOL_NAME=${poolName}
ENV NEXT_BUILD_ID=${buildId}
ENV BAKED_CONFIG_DIR=/app/config
EXPOSE 3000
USER 1000
ENTRYPOINT ["/usr/local/bin/go-front"]
`;
}

export function generateRoutingServiceDockerfile({
  buildId,
  baseImage,
  systemPackages,
}: {
  buildId: string;
  baseImage?: string;
  systemPackages?: readonly string[];
}): string {
  assertSafeBuildId(buildId);
  const extras = new Set<string>();
  for (const pkg of systemPackages ?? []) {
    assertSafeSystemPackageName(pkg);
    if (pkg !== "openssl") extras.add(pkg);
  }
  const pkgList = ["openssl", ...[...extras].sort()].join(" ");
  // GCP ext_proc callouts reach the routing service over HTTP/2 *with TLS* (a plaintext
  // gRPC health check still passes, which is why an h2c server looks healthy but the
  // callout silently fails). The cert is NOT baked into the image: the routing service
  // generates a per-replica self-signed cert at container start (GCP does not validate
  // the backend certificate for callouts) and writes it under /tmp/tls, which the pod
  // spec backs with an emptyDir (the root filesystem is read-only). openssl is kept
  // installed for that runtime generation. The Deployment supplies the TLS file paths for
  // TLS transport; h2c deployments omit them.
  return `FROM ${resolveBaseImageRef(baseImage)}
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ${pkgList} \\
 && rm -rf /var/lib/apt/lists/*
COPY --chown=node:node context/ .
ENV NODE_ENV=production
ENV NEXT_BUILD_ID=${buildId}
ENV CONFIG_DIR=/app/config
# S1 (SECURITY). The IMMUTABLE, build-authored copy of this build's routing manifest.
# The pod spec overrides CONFIG_DIR to /config and mounts the mutable
# <release>-routing-manifest ConfigMap there, so the mount SHADOWS the staged copy — and
# the manifest carries the middleware matchers that decide whether the edge stamps the
# trusted \`x-mw-evaluated: skip-nomatch\` verdict (plus the internal secret) that makes the
# pool skip its own middleware. Anyone with configmaps/update could therefore turn the
# secret-holding stamper into an attacker-controlled one. This env names the baked copy at
# a path the mount cannot shadow so index.ts can refuse to serve a manifest that does not
# match the image it shipped with. Rollback reverts the routing IMAGE alongside the
# snapshot ConfigMap, so the pair always matches for a legitimate revert.
ENV BAKED_CONFIG_DIR=/app/config
EXPOSE 8443
USER node
CMD ["node", "routing-service.cjs"]
`;
}
