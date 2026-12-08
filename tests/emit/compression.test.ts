import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compressionFilters } from "../../src/emit/envoy-compression.js";
import {
  DEFAULT_COMPRESSION_RESOURCES,
  renderDeployment,
} from "../../src/emit/templates/deployment.js";
import { generateHelmChart } from "../../src/emit/helm.js";
import type { K8sAdapterConfig, PoolDefinition, RoutingManifest } from "../../src/types.js";

describe("response compression wiring", () => {
  it.each([false, true])("keeps public probes on Envoy with middleCache=%s", (middleCache) => {
    const yaml = renderDeployment({
      releaseName: "app",
      poolName: "ssr",
      buildId: "b1",
      middleCache,
    });
    expect(yaml).toContain("- name: compression");
    expect(yaml).toContain('name: PORT\n              value: "3001"');
    expect(yaml).toContain('name: ADAPTER_K8S_LISTEN_HOST\n              value: "127.0.0.1"');
    const argument = yaml.split("- --config-yaml\n            - ")[1]!.split("\n")[0]!;
    const config = JSON.parse(JSON.parse(argument));
    expect(
      config.static_resources.clusters[0].load_assignment.endpoints[0].lb_endpoints[0].endpoint
        .address.socket_address,
    ).toEqual({ address: "127.0.0.1", port_value: middleCache ? 3002 : 3001 });
    expect(config.static_resources.listeners[0].address.socket_address.port_value).toBe(3000);
    expect(yaml).not.toMatch(/httpGet:\n\s+path: \S+\n\s+port: 300[12]/);
    if (middleCache) expect(yaml).toContain('value: "127.0.0.1:3002"');
  });

  it.each([false, true])("can disable compression with middleCache=%s", (middleCache) => {
    const yaml = renderDeployment({
      releaseName: "app",
      poolName: "ssr",
      buildId: "b1",
      middleCache,
      compression: false,
    });
    expect(yaml).not.toContain("- name: compression");
    expect(yaml).toContain(`containerPort: ${middleCache ? 3001 : 3000}`);
    if (middleCache) expect(yaml).toContain('value: ":3000"');
  });

  it("uses the same compression filters in emulation and pool proxies", () => {
    const source = readFileSync(new URL("../../integration/envoy.yaml", import.meta.url), "utf8");
    const filters = source
      .split("\n")
      .filter((line) => line.trim().startsWith('- {"name":"envoy.filters.http.compressor.'))
      .map((line) => JSON.parse(line.trim().slice(2)));
    expect(filters).toEqual(compressionFilters());
  });

  it("preserves historical default resources for the compression sidecar", () => {
    expect(DEFAULT_COMPRESSION_RESOURCES).toEqual({
      cpu: "100m",
      memory: "64Mi",
      cpuLimit: "1",
      memoryLimit: "128Mi",
    });
    const yaml = renderDeployment({
      releaseName: "app",
      poolName: "ssr",
      buildId: "b1",
    });
    const sidecar = yaml.split("- name: compression")[1]!;
    expect(sidecar).toContain('cpu: "100m"');
    expect(sidecar).toContain('memory: "64Mi"');
    expect(sidecar).toContain('cpu: "1"');
    expect(sidecar).toContain('memory: "128Mi"');
  });

  it("renders configured compression.resources and supports cpuLimit: false", () => {
    const pools = new Map<string, PoolDefinition>([
      ["web", { name: "web", outputs: [], config: { routes: ["appPages"] } }],
    ]);
    const routingManifest = {
      routeGraph: { rsc: {} },
      pathnames: ["/"],
      i18n: null,
      buildId: "b1",
      basePath: "",
      middleware: null,
      poolAssignments: { "/": "web" },
      pprRoutes: {},
      nextVersion: "16.3.8",
    } as unknown as RoutingManifest;
    const baseConfig = {
      pools: { web: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api" as const,
            className: "gke",
            hosts: [{ hostname: "example.invalid", tls: { enabled: false } }],
          },
        },
      },
    };

    const customChart = generateHelmChart({
      pools,
      buildId: "b1",
      nextVersion: "16.3.8",
      config: {
        ...baseConfig,
        compression: {
          enabled: true,
          resources: { cpu: "75m", memory: "96Mi", cpuLimit: "300m", memoryLimit: "192Mi" },
        },
      } as K8sAdapterConfig,
      imageRegistry: "registry.invalid/app",
      routingManifest,
      releaseName: "site",
      internalSecret: "s".repeat(64),
    });
    const customSidecar =
      customChart["templates/web-deployment.yaml"]!.split("- name: compression")[1]!;
    expect(customSidecar).toContain('cpu: "75m"');
    expect(customSidecar).toContain('memory: "96Mi"');
    expect(customSidecar).toContain('cpu: "300m"');
    expect(customSidecar).toContain('memory: "192Mi"');

    const uncappedYaml = renderDeployment({
      releaseName: "app",
      poolName: "web",
      buildId: "b1",
      compressionResources: { cpu: "50m", cpuLimit: false },
    });
    const uncappedSidecar = uncappedYaml.split("- name: compression")[1]!;
    const limitsBlock = uncappedSidecar.split("limits:")[1]!.split("volumes:")[0]!;
    expect(limitsBlock).not.toContain("cpu:");
    expect(limitsBlock).toContain(`memory: "${DEFAULT_COMPRESSION_RESOURCES.memoryLimit}"`);
  });

  it("validates compressionResources quantities and request<=limit at the point of consumption", () => {
    expect(() =>
      renderDeployment({
        releaseName: "app",
        poolName: "web",
        buildId: "b1",
        compressionResources: { cpuLimit: '100m"\n              hostNetwork: true' },
      }),
    ).toThrow(/Invalid Kubernetes quantity/);
    expect(() =>
      renderDeployment({
        releaseName: "app",
        poolName: "web",
        buildId: "b1",
        compressionResources: { cpu: "300m", cpuLimit: "200m" },
      }),
    ).toThrow(/exceeds compression\.resources\.cpuLimit/);
    expect(() =>
      renderDeployment({
        releaseName: "app",
        poolName: "web",
        buildId: "b1",
        compressionResources: { memory: "256Mi" },
      }),
    ).toThrow(/exceeds compression\.resources\.memoryLimit/);
  });
});
