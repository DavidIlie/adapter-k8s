// tests/emit/go-only-pool.test.ts
import { describe, it, expect } from "vitest";
import {
  DEFAULT_GO_FRONT_BUILDER_IMAGE,
  DEFAULT_GO_ONLY_BASE_IMAGE,
  renderGoOnlyPoolDockerfile,
} from "../../src/emit/dockerfiles.js";
import { renderDeployment } from "../../src/emit/templates/deployment.js";
import {
  renderNetworkPolicies,
  STRICT_INGRESS_CIDRS,
} from "../../src/emit/templates/network-policy.js";
import { resolveGoOnlyPools } from "../../src/next-runtime/go-outputs.js";

describe("resolveGoOnlyPools", () => {
  it("promotes Go-only pools only when a sibling Node fallback pool exists", () => {
    const goOnlyApp = new Map([["go", { outputs: [{ runtime: "go" }] }]]);
    const none = resolveGoOnlyPools(goOnlyApp, {
      goRoutesEnabled: true,
      sharedImage: false,
      hasRoutingService: true,
    });
    expect([...none.goOnlyPools]).toEqual([]);
    expect(none.fallbackNodePool).toBeUndefined();
  });

  it("prefers a non-empty Node pool as fallbackNodePool, falling back to an empty non-Go pool", () => {
    const withEmptyFirst = new Map([
      ["go", { outputs: [{ runtime: "go" }] }],
      ["empty", { outputs: [] }],
      ["web", { outputs: [{ runtime: "nodejs" }] }],
    ]);
    const preferred = resolveGoOnlyPools(withEmptyFirst, {
      goRoutesEnabled: true,
      sharedImage: false,
      hasRoutingService: true,
    });
    expect([...preferred.goOnlyPools]).toEqual(["go"]);
    expect(preferred.fallbackNodePool).toBe("web");

    const onlyEmptyFallback = new Map([
      ["go", { outputs: [{ runtime: "go" }] }],
      ["empty", { outputs: [] }],
    ]);
    const fallback = resolveGoOnlyPools(onlyEmptyFallback, {
      goRoutesEnabled: true,
      sharedImage: false,
      hasRoutingService: true,
    });
    expect([...fallback.goOnlyPools]).toEqual(["go"]);
    expect(fallback.fallbackNodePool).toBe("empty");
  });
});

describe("renderGoOnlyPoolDockerfile", () => {
  it("emits a multi-stage golang:1.26-bookworm -> distroless/static-debian12:nonroot image with zero Node.js", () => {
    const dockerfile = renderGoOnlyPoolDockerfile({
      poolName: "go-api",
      buildId: "build-123",
    });

    expect(DEFAULT_GO_FRONT_BUILDER_IMAGE).toBe("golang:1.26-bookworm");
    expect(DEFAULT_GO_ONLY_BASE_IMAGE).toBe("gcr.io/distroless/static-debian12:nonroot");

    // Stage 1: build static go-front binary with CGO_ENABLED=0 from pool-root go-front.go
    expect(dockerfile).toContain("FROM golang:1.26-bookworm AS go-front-build");
    expect(dockerfile).toContain("COPY go-front.go ./main.go");
    expect(dockerfile).not.toContain("context/config/go-front.go");
    expect(dockerfile).toContain(
      'CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /go-front .',
    );

    // Stage 2: distroless final image with zero Node.js (UID 1000 matching deployment.ts runAsUser)
    const finalStage = dockerfile.slice(
      dockerfile.indexOf("FROM gcr.io/distroless/static-debian12:nonroot"),
    );
    expect(finalStage).toContain("FROM gcr.io/distroless/static-debian12:nonroot");
    expect(finalStage).toContain(
      "COPY --from=go-front-build --chown=0:0 --chmod=0555 /go-front /usr/local/bin/go-front",
    );
    expect(dockerfile).toContain("chmod -R a=rX /runtime");
    expect(dockerfile).toContain(
      "chmod 0444 /runtime/config/routing-manifest.json /runtime/config/pool-manifest.json",
    );
    expect(finalStage).toContain("COPY --from=go-front-build --chown=0:0 /runtime/ .");
    expect(finalStage).toContain("ENV POOL_NAME=go-api");
    expect(finalStage).toContain("ENV NEXT_BUILD_ID=build-123");
    expect(finalStage).toContain("ENV BAKED_CONFIG_DIR=/app/config");
    expect(finalStage).not.toContain("ENV CONFIG_DIR=");
    expect(finalStage).not.toContain("GO_ROUTES_EXECUTABLE");
    expect(finalStage).not.toContain("FALLBACK_POOL_URL");
    expect(finalStage).toContain("EXPOSE 3000");
    expect(finalStage).toContain("USER 1000");
    expect(finalStage).toContain('ENTRYPOINT ["/usr/local/bin/go-front"]');

    // Zero Node.js or shell tooling anywhere in the Dockerfile.
    expect(dockerfile).not.toMatch(/node:|\bnode\b|npm|pool-server\.cjs|apt-get|\/bin\/sh/);
  });

  it("validates paths, buildId, poolName, and base images at consumption", () => {
    const base = {
      poolName: "go-api",
      buildId: "build-123",
    };

    expect(() => renderGoOnlyPoolDockerfile({ ...base, goFrontSource: "/etc/passwd" })).toThrow(
      /Invalid goFrontSource/,
    );
    expect(() => renderGoOnlyPoolDockerfile({ ...base, contextDir: "../escape" })).toThrow(
      /Invalid contextDir/,
    );
    expect(() => renderGoOnlyPoolDockerfile({ ...base, baseImage: "evil image\nRUN pwn" })).toThrow(
      /Invalid image reference/,
    );
  });
});

describe("renderDeployment — Go-only distroless pool support", () => {
  it("emits go-front --sleep preStop, runtime=go label, and omits Node/Next-only env and next-cache", () => {
    const yaml = renderDeployment({
      poolName: "go-api",
      buildId: "build-123",
      releaseName: "myapp",
      compression: false,
      cacheEnabled: true,
      isGoOnlyPool: true,
    });

    // Pod label identifies distroless Go-only pods for retention/cutover gates.
    expect(yaml).toContain('app.kubernetes.io/runtime: "go"');

    // Distroless has no shell: preStop invokes go-front --sleep <seconds> directly.
    expect(yaml).toContain("preStop:\n");
    expect(yaml).toContain('command: ["/usr/local/bin/go-front", "--sleep", "120"]');
    expect(yaml).not.toContain("/bin/sh");
    expect(yaml).not.toContain("path: /drain");
    expect(yaml).not.toContain("ADAPTER_K8S_PRESTOP_DRAIN_MS");

    // Keeps Go-front essentials, omits Node/Next/Valkey-only env and duplicate BAKED_CONFIG_DIR.
    expect(yaml).toContain('- name: NEXT_BUILD_ID\n              value: "build-123"');
    expect(yaml).toContain('- name: POOL_NAME\n              value: "go-api"');
    expect(yaml).toContain('- name: RELEASE_NAME\n              value: "myapp"');
    expect(yaml).toContain("- name: INTERNAL_HEADER_SECRET");
    expect(yaml).toContain('- name: PORT\n              value: "3000"');
    expect(yaml).toContain("- name: ADAPTER_K8S_SHUTDOWN_GRACE_MS");
    for (const omitted of [
      "NODE_ENV",
      "TRUST_INTERNAL_HEADERS",
      "__NEXT_PRIVATE_ORIGIN",
      "__NEXT_PREVIEW_MODE_ID",
      "__NEXT_PREVIEW_MODE_SIGNING_KEY",
      "__NEXT_PREVIEW_MODE_ENCRYPTION_KEY",
      "NEXT_ENABLE_ADAPTER",
      "ADAPTER_K8S_DEBUG_ACTIONS",
      "ADAPTER_K8S_MIDDLE_CACHE",
      "VALKEY_URL",
      "VALKEY_AUTH",
      "VALKEY_CA_CERT",
      "BAKED_CONFIG_DIR",
      "FALLBACK_POOL_URL",
      "GO_ROUTES_EXECUTABLE",
    ]) {
      expect(yaml).not.toContain(omitted);
    }

    // Keeps /tmp emptyDir and omits the unused 1 GiB next-cache emptyDir.
    expect(yaml).toContain("mountPath: /tmp");
    expect(yaml).not.toContain("name: next-cache");
  });

  it("keeps PORT=3001 and ADAPTER_K8S_LISTEN_HOST=127.0.0.1 when compression sidecar is enabled", () => {
    const yaml = renderDeployment({
      poolName: "go-api",
      buildId: "build-123",
      releaseName: "myapp",
      compression: true,
      isGoOnlyPool: true,
    });

    expect(yaml).toContain('- name: PORT\n              value: "3001"');
    expect(yaml).toContain('- name: ADAPTER_K8S_LISTEN_HOST\n              value: "127.0.0.1"');
    expect(yaml).not.toContain("ADAPTER_K8S_MIDDLE_CACHE");
  });

  it("keeps standard Node pools unchanged when isGoOnlyPool is omitted", () => {
    const yaml = renderDeployment({
      poolName: "default",
      buildId: "build-123",
      releaseName: "myapp",
      compression: false,
    });

    expect(yaml).toContain('command: ["/bin/sh", "-c", "sleep 120"]');
    expect(yaml).not.toContain("app.kubernetes.io/runtime");
    expect(yaml).not.toContain("path: /drain");
    expect(yaml).not.toContain("ADAPTER_K8S_PRESTOP_DRAIN_MS");
    expect(yaml).toContain("name: next-cache");
    expect(yaml).not.toContain("GOMEMLIMIT");
  });

  it("derives the Go memory ceiling and defers to an explicit env value", () => {
    const options = {
      poolName: "go-api",
      buildId: "build-123",
      releaseName: "myapp",
      isGoOnlyPool: true,
      resources: { memoryLimit: "512Mi" },
    };
    expect(renderDeployment(options)).toContain(
      '- name: GOMEMLIMIT\n              value: "409MiB"',
    );

    const overridden = renderDeployment({ ...options, env: { GOMEMLIMIT: "250MiB" } });
    expect(overridden.match(/- name: "?GOMEMLIMIT"?\n/g)).toHaveLength(1);
    expect(overridden).toContain('- name: "GOMEMLIMIT"\n              value: "250MiB"');
  });
});

describe("renderNetworkPolicies — Go-only pool port 3000 isolation", () => {
  it("admits ingress to Go-only and Node pools exclusively on TCP port 3000", () => {
    const template = renderNetworkPolicies({
      releaseName: "myapp",
      poolNames: ["default", "go-api"],
      ingressSources: { cidrs: STRICT_INGRESS_CIDRS, podSelectors: [] },
      emitRoutingPolicy: true,
    });

    const docs = template.split("\n---\n");
    const goPoolDoc = docs.find((d) => d.includes("name: myapp-go-api"));
    expect(goPoolDoc).toBeDefined();

    // Every port entry on the Go pool NetworkPolicy must be exclusively TCP 3000,
    // ensuring Next's supervised child binary is unreachable off-pod.
    const portMatches = [...goPoolDoc!.matchAll(/port:\s*(\d+)/g)].map((m) => Number(m[1]));
    expect(portMatches).toEqual([3000]);
  });
});
