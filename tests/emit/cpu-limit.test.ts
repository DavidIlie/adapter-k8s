// `resources.cpuLimit: false` — omit the CPU limit so a pod is not CFS-throttled through
// its first server renders. Covers every sink: config validation, values.yaml, the pool
// Deployment (values-driven and literal) and the routing tier.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { validateConfig } from "../../src/config.js";
import { renderDeployment } from "../../src/emit/templates/deployment.js";
import { renderRoutingServiceDeployment } from "../../src/emit/templates/routing-service-deployment.js";
import { renderValuesYaml } from "../../src/emit/templates/values-yaml.js";
import type { K8sAdapterConfig, PoolDefinition } from "../../src/types.js";

const config = {
  pools: { ssr: { routes: ["appPages"] } },
  provider: { gke: {} },
} as unknown as K8sAdapterConfig;

const poolsMap = (resources?: Record<string, unknown>) =>
  new Map<string, PoolDefinition>([
    [
      "ssr",
      {
        name: "ssr",
        outputs: [],
        config: { routes: ["appPages"], ...(resources ? { resources } : {}) },
      } as unknown as PoolDefinition,
    ],
  ]);

const values = (resources?: Record<string, unknown>) =>
  renderValuesYaml({
    pools: poolsMap(resources),
    buildId: "b1",
    nextVersion: "16.3.8",
    config,
    imageRegistry: "us-docker.pkg.dev/p/r",
  });

const parsedLimits = (resources?: Record<string, unknown>) => {
  const text = values(resources);
  return JSON.parse(text.slice(text.indexOf("{"))).pools.ssr.resources.limits;
};

/** The pool-server container's `limits:` block from a rendered manifest. */
const poolLimits = (yaml: string) =>
  /ephemeral-storage: "[^"]+"\n\s+limits:\n((?:\s+(?:cpu|memory): "[^"]+"\n)+)/.exec(yaml)?.[1];

function helmVersion(): string | null {
  try {
    return execFileSync("helm", ["version", "--short"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function helmRender(resources?: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cpu-limit-helm-"));
  try {
    mkdirSync(path.join(dir, "templates"));
    writeFileSync(path.join(dir, "Chart.yaml"), "apiVersion: v2\nname: d\nversion: 0.0.0\n");
    writeFileSync(path.join(dir, "values.yaml"), values(resources));
    writeFileSync(
      path.join(dir, "templates", "ssr-deployment.yaml"),
      renderDeployment({ poolName: "ssr", buildId: "b1", releaseName: "my-app" }),
    );
    return execFileSync("helm", ["template", "d", dir], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("values.yaml", () => {
  it("keeps the default CPU limit when nothing is configured", () => {
    expect(parsedLimits()).toEqual({ cpu: "1", memory: "512Mi" });
    expect(parsedLimits({ cpuLimit: "2" })).toEqual({ cpu: "2", memory: "512Mi" });
  });

  it("drops limits.cpu for cpuLimit: false and nothing else", () => {
    expect(parsedLimits({ cpuLimit: false })).toEqual({ memory: "512Mi" });
    // Only the literal `false`: an empty string is an invalid quantity, not an opt-out.
    expect(() => values({ cpuLimit: "" })).toThrow(/Invalid Kubernetes quantity/);
    expect(() => values({ cpuLimit: 0 })).toThrow(/Invalid Kubernetes quantity/);
  });

  it("still validates the limit when one is set", () => {
    expect(() => values({ cpuLimit: '1"\n      hostNetwork: true' })).toThrow(
      /Invalid Kubernetes quantity/,
    );
  });
});

describe("pool Deployment", () => {
  it.skipIf(!helmVersion())("renders the limit from values by default (real helm)", () => {
    const out = helmRender();
    expect(poolLimits(out)).toBe('              cpu: "1"\n              memory: "512Mi"\n');
  });

  it.skipIf(!helmVersion())("renders no cpu limit for cpuLimit: false (real helm)", () => {
    const out = helmRender({ cpuLimit: false });
    // No blank line, no `<no value>`, no empty scalar: the limits block is just memory, and
    // the CPU REQUEST the HPA sizes against is untouched.
    expect(poolLimits(out)).toBe('              memory: "512Mi"\n');
    expect(out).not.toContain("<no value>");
    expect(out).toMatch(/requests:\n\s+cpu: "250m"/);
  });

  it("a literal render honours false, a quantity, and rejects anything else", () => {
    const render = (cpuLimit: string | false) =>
      renderDeployment({
        poolName: "ssr",
        buildId: "b1",
        releaseName: "my-app",
        resources: { cpu: "250m", memory: "256Mi", cpuLimit, memoryLimit: "512Mi" },
      });
    expect(poolLimits(render(false))).toBe('              memory: "512Mi"\n');
    expect(poolLimits(render("2"))).toBe('              cpu: "2"\n              memory: "512Mi"\n');
    expect(() => render('2"\n              privileged: "true')).toThrow(
      /Invalid Kubernetes quantity/,
    );
  });
});

describe("routing service Deployment", () => {
  const render = (resources?: Record<string, unknown>) =>
    renderRoutingServiceDeployment({
      releaseName: "my-app",
      buildId: "b1",
      imageRegistry: "us-docker.pkg.dev/p/r",
      ...(resources ? { resources: resources as never } : {}),
    });

  it("defaults the limit to the request (the Autopilot-stable shape)", () => {
    expect(render()).toMatch(/limits:\n\s+cpu: "500m"\n\s+memory: "512Mi"/);
  });

  it("omits the limit for cpuLimit: false and keeps the request", () => {
    const yaml = render({ cpuLimit: false });
    expect(yaml).toMatch(
      /requests:\n\s+cpu: "500m"\n\s+memory: "512Mi"\n\s+limits:\n\s+memory: "512Mi"/,
    );
  });
});

describe("validateConfig", () => {
  const base = (resources: Record<string, unknown>, routing?: Record<string, unknown>) => ({
    pools: { ssr: { routes: ["appPages"], resources } },
    ...(routing ? { routingService: { resources: routing } } : {}),
    provider: {
      generic: { gateway: { hosts: [{ hostname: "app.example.com", tls: { enabled: false } }] } },
    },
  });

  it("accepts cpuLimit: false on a pool and on the routing service", () => {
    expect(() => validateConfig(base({ cpuLimit: false }, { cpuLimit: false }))).not.toThrow();
  });

  it("refuses to drop the memory limit or a request", () => {
    expect(() => validateConfig(base({ memoryLimit: false }))).toThrow(
      /resources\.memoryLimit cannot be false: only cpuLimit can be omitted.*OOM-killed/s,
    );
    expect(() => validateConfig(base({ cpu: false }))).toThrow(/resources\.cpu cannot be false/);
    expect(() => validateConfig(base({}, { memoryLimit: false }))).toThrow(
      /routingService\.resources\.memoryLimit cannot be false/,
    );
  });

  it("rejects true: there is no implicit limit to turn on", () => {
    expect(() => validateConfig(base({ cpuLimit: true }))).toThrow(/Invalid Kubernetes quantity/);
  });
});
