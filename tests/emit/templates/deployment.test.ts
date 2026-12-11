import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { READINESS_PATH } from "../../../src/pool-server/server.js";
import {
  renderDeployment,
  POOL_READINESS_PATH,
  EPHEMERAL_STORAGE_REQUEST,
  NEXT_CACHE_SIZE_LIMIT,
  PRESTOP_DRAIN_SECONDS,
  TERMINATION_GRACE_SECONDS,
  TMP_SIZE_LIMIT,
} from "../../../src/emit/templates/deployment.js";
import { renderValuesYaml } from "../../../src/emit/templates/values-yaml.js";
import type { K8sAdapterConfig, PoolDefinition } from "../../../src/types.js";

const yamlOnly = (doc: string) =>
  doc
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");

describe("renderDeployment", () => {
  const BASE = { poolName: "ssr", buildId: "b1", releaseName: "my-app" };

  it("renders hardened default Deployment (securityContext, optional Valkey, TRUST_INTERNAL_HEADERS=0, bounded emptyDirs, drain/rollout safety, probes)", () => {
    const yaml = renderDeployment(BASE);
    const body = yamlOnly(yaml);

    // Optional Valkey env (toggling cache.enabled must not roll retained deployments) & trust pin.
    expect(yaml).toContain("name: VALKEY_URL");
    expect(yaml).toContain("name: VALKEY_AUTH");
    expect(yaml).toContain("name: my-app-valkey");
    expect(yaml).toContain("optional: true");
    expect(yaml).toContain('- name: TRUST_INTERNAL_HEADERS\n              value: "0"');

    // Hardened pod/container security posture.
    expect(yaml).toContain("automountServiceAccountToken: false");
    expect(yaml).toContain("runAsNonRoot: true");
    expect(yaml).toContain("runAsUser: 1000");
    expect(yaml).toContain("fsGroup: 1000");
    expect(yaml).toContain("type: RuntimeDefault");
    expect(yaml).toContain("allowPrivilegeEscalation: false");
    expect(yaml).toContain("readOnlyRootFilesystem: true");
    expect(yaml).toContain('drop: ["ALL"]');
    expect(yaml).toContain('kubernetes.io/arch: "amd64"');

    // N69: bounded disk-backed emptyDirs + ephemeral-storage request > sum of caps.
    expect(yaml).toMatch(/volumeMounts:[\s\S]*?name: tmp\n\s+mountPath: \/tmp/);
    expect(yaml).toMatch(/name: next-cache\n\s+mountPath: "\/app\/\.next\/cache"/);
    expect(yaml).toContain(`sizeLimit: ${TMP_SIZE_LIMIT}`);
    expect(yaml).toContain(`sizeLimit: ${NEXT_CACHE_SIZE_LIMIT}`);
    expect(yaml).toContain(`ephemeral-storage: "${EPHEMERAL_STORAGE_REQUEST}"`);
    expect(body).not.toContain("medium: Memory");
    const mib = (q: string) => (q.endsWith("Gi") ? parseInt(q) * 1024 : parseInt(q));
    expect(mib(TMP_SIZE_LIMIT) + mib(NEXT_CACHE_SIZE_LIMIT)).toBeLessThan(
      mib(EPHEMERAL_STORAGE_REQUEST),
    );

    // N63: preStop drain + matching grace period + zero-dip RollingUpdate.
    expect(PRESTOP_DRAIN_SECONDS).toBe(120);
    expect(TERMINATION_GRACE_SECONDS).toBe(210);
    expect(TERMINATION_GRACE_SECONDS).toBeGreaterThan(PRESTOP_DRAIN_SECONDS);
    expect(yaml).toContain(`terminationGracePeriodSeconds: ${TERMINATION_GRACE_SECONDS}`);
    expect(yaml).toMatch(
      /lifecycle:\n\s+preStop:\n(?:\s+#.*\n)*\s+exec:\n\s+command: \["\/bin\/sh", "-c", "sleep 120"\]/,
    );
    expect(yaml).toMatch(
      /strategy:\n\s+type: RollingUpdate\n\s+rollingUpdate:\n\s+maxUnavailable: 0\n\s+maxSurge: 1/,
    );
    expect(yaml).toContain("minReadySeconds: 30");

    // N71: startupProbe + explicit timings (no 1s timeout / initialDelaySeconds) + /readyz parity.
    expect(POOL_READINESS_PATH).toBe(READINESS_PATH);
    expect(yaml).toMatch(
      /startupProbe:\n\s+httpGet:\n\s+path: \/healthz\n\s+port: 3000\n\s+periodSeconds: 5\n\s+timeoutSeconds: 3\n\s+failureThreshold: 30/,
    );
    expect(yaml).toMatch(/readinessProbe:\n\s+httpGet:\n\s+path: \/readyz/);
    expect(yaml).toMatch(/livenessProbe:\n\s+httpGet:\n\s+path: \/healthz/);
    expect(body).not.toMatch(/timeoutSeconds: 1$/m);
    expect(body).not.toContain("initialDelaySeconds");
    for (const probe of ["readinessProbe", "livenessProbe"]) {
      const block = body.slice(body.indexOf(`${probe}:`));
      expect(block).toMatch(/periodSeconds: \d+/);
      expect(block).toMatch(/timeoutSeconds: [2-9]/);
      expect(block).toMatch(/failureThreshold: \d+/);
    }
  });

  it("N64: seeds replicas from HPA floor (gated under cutover.mode: job), honors literal retained replicas, and supports custom distDir", () => {
    const current = renderDeployment(BASE);
    expect(current).toMatch(
      /spec:\n\{\{- if not \(and \.Values\.cutover \(eq \.Values\.cutover\.mode "job"\)\) \}\}\n {2}replicas: \{\{ \(index \.Values\.pools "ssr"\)\.replicas\.min \}\}\n\{\{- end \}\}\n {2}# N63/,
    );

    const retained = renderDeployment({
      poolName: "ssr",
      buildId: "old123",
      releaseName: "my-app",
      imageTag: "old123",
      replicas: 3,
      distDir: "build/output",
    });
    expect(retained).toMatch(/spec:\n {2}replicas: 3\n {2}# N63/);
    expect(retained).not.toContain("replicas.min }}");
    expect(retained).not.toContain("if not (and .Values.cutover");
    expect(retained).toContain('value: "old123"');
    expect(retained).toContain('adapter-k8s.dev/release: "my-app"');
    expect(retained).toContain(':old123{{ end }}"');
    expect(retained).toContain('.resources.requests.cpu }}"');
    expect(retained).toContain('.resources.limits.memory }}"');
    expect(retained).toMatch(/name: next-cache\n\s+mountPath: "\/app\/build\/output\/cache"/);
  });

  it("N65: spreads a build's replicas across hostnames by default and adds zone spread when enabled", () => {
    const hostnameOnly = renderDeployment(BASE);
    expect(hostnameOnly).toContain("topologySpreadConstraints:");
    expect(hostnameOnly).toContain("topologyKey: kubernetes.io/hostname");
    expect(hostnameOnly).not.toContain("topologyKey: topology.kubernetes.io/zone");
    expect(hostnameOnly).toContain("whenUnsatisfiable: ScheduleAnyway");
    expect(yamlOnly(hostnameOnly)).not.toContain("DoNotSchedule");
    expect(hostnameOnly).toMatch(
      /topologySpreadConstraints:[\s\S]*?labelSelector:\n\s+matchLabels:\n\s+app\.kubernetes\.io\/name: "my-app"\n\s+app\.kubernetes\.io\/component: "ssr"\n\s+app\.kubernetes\.io\/version: "b1"/,
    );

    const withZone = renderDeployment({ ...BASE, zoneSpread: true });
    expect(withZone.indexOf("topologyKey: topology.kubernetes.io/zone")).toBeLessThan(
      withZone.indexOf("topologyKey: kubernetes.io/hostname"),
    );
    expect(yamlOnly(withZone)).not.toContain("DoNotSchedule");
  });

  it("N61: quotes pool names in every label and selector so YAML-boolean/numeric names survive", () => {
    for (const poolName of ["on", "no", "y", "off", "true", "123"]) {
      const yaml = renderDeployment({ ...BASE, poolName });
      const componentLines = yaml.match(/^\s*app\.kubernetes\.io\/component: .*$/gm) ?? [];
      expect(componentLines.length).toBeGreaterThanOrEqual(4);
      for (const line of componentLines) {
        expect(line).toMatch(/component: "(on|no|y|off|true|123)"$/);
      }
      expect(yaml).not.toMatch(/component: (on|off|no|yes|y|n|true|false|[0-9]+)\s*$/m);
    }
  });

  it("renders fully literal resources + image with no workload .Values lookups", () => {
    const yaml = renderDeployment({
      poolName: "ssr",
      buildId: "old123",
      releaseName: "my-app",
      replicas: 4,
      image: "us-central1-docker.pkg.dev/p/r/nextjs-app-ssr:old123",
      resources: { cpu: "500m", memory: "1Gi", cpuLimit: "2", memoryLimit: "2Gi" },
    });
    const deferred = yaml.match(/\.Values\.[A-Za-z0-9_.]*/g) ?? [];
    expect([...new Set(deferred)]).toEqual([".Values.cutover", ".Values.cutover.mode"]);
    const withoutGate = yaml.replace(
      /\{\{-? if and \.Values\.cutover \(eq \.Values\.cutover\.mode "job"\) \}\}[\s\S]*?\{\{-? end \}\}/g,
      "",
    );
    expect(withoutGate).not.toContain("{{");
    expect(yaml).toContain('image: "us-central1-docker.pkg.dev/p/r/nextjs-app-ssr:old123"');
    expect(yaml).toContain('cpu: "500m"');
    expect(yaml).toContain('memory: "2Gi"');
    expect(yaml).toContain("replicas: 4");
  });

  it("N72: sets imagePullPolicy explicitly — Always for mutable tags, IfNotPresent for digests", () => {
    expect(renderDeployment(BASE)).toContain(
      '{{ with (index .Values.pools "ssr").image.digest }}IfNotPresent{{ else }}Always{{ end }}',
    );

    const digest = `sha256:${"a".repeat(64)}`;
    const pinned = renderDeployment({ ...BASE, imageDigest: digest });
    expect(pinned).toContain(`@${digest}"`);
    expect(pinned).not.toContain(":{{ .Values.global.image.tag }}");
    expect(pinned).toContain("imagePullPolicy: IfNotPresent");

    const literalDigest = renderDeployment({
      ...BASE,
      image: `reg.example.com/p/nextjs-app-ssr@${digest}`,
    });
    expect(literalDigest).toContain("imagePullPolicy: IfNotPresent");
  });

  it("renders quoted imagePullSecrets when configured and stays byte-identical when unset or empty", () => {
    const unset = renderDeployment(BASE);
    expect(unset).not.toContain("imagePullSecrets");
    expect(renderDeployment({ ...BASE, pullSecrets: [] })).toBe(unset);

    const withSecrets = renderDeployment({
      ...BASE,
      pullSecrets: ["docker-regcred", "gh-regcred"],
    });
    expect(withSecrets).toMatch(
      /automountServiceAccountToken: false\n\s+imagePullSecrets:\n\s+- name: "docker-regcred"\n\s+- name: "gh-regcred"\n/,
    );
  });

  it("rejects YAML-injection and invalid inputs across all consumption sinks (N60/N61/N64/N72)", () => {
    const cases: Array<[Partial<Parameters<typeof renderDeployment>[0]>, RegExp]> = [
      [{ distDir: "../escape" }, /distDir/],
      [{ replicas: "1\n  hostNetwork: true" as unknown as number }, /Invalid replicas/],
      [{ replicas: 1.5 }, /Invalid replicas/],
      [{ poolName: "-api" }, /Invalid pool name/],
      [{ poolName: "api-" }, /Invalid pool name/],
      [{ buildId: 'a"\n  x: y' }, /Invalid buildId/],
      [{ releaseName: 'x";rm -rf /;"' }, /Invalid releaseName/],
      [
        { image: 'reg/app:tag"\n      hostNetwork: true\n      _pad: "' },
        /Invalid image reference/,
      ],
      [{ imageDigest: "sha256:nope" }, /Invalid image digest/],
      [
        { resources: { memoryLimit: '512Mi"\n      hostNetwork: true\n      _pad: "' } },
        /Invalid Kubernetes quantity/,
      ],
      [{ pullSecrets: ['regcred"\n      hostNetwork: true'] }, /Invalid Secret name/],
    ];
    for (const [overrides, pattern] of cases) {
      expect(() => renderDeployment({ ...BASE, ...overrides })).toThrow(pattern);
    }
  });
});

// N60 (SECURITY): differential render through real helm.
function helmVersion(): string | null {
  try {
    return execFileSync("helm", ["version", "--short"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

describe("N60: pod-spec injection through pools.*.resources (values.yaml -> helm sink)", () => {
  const poolsMap = (resources?: Record<string, string>) =>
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

  const config = {
    pools: { ssr: { routes: ["appPages"] } },
    provider: { gke: {} },
  } as unknown as K8sAdapterConfig;

  it("renderValuesYaml refuses injected pod-spec quantities", () => {
    expect(() =>
      renderValuesYaml({
        pools: poolsMap({
          memoryLimit:
            '512Mi"\n      hostNetwork: true\n      shareProcessNamespace: true\n      _pad: "',
        }),
        buildId: "b1",
        nextVersion: "16.2.0",
        config,
        imageRegistry: "us-docker.pkg.dev/p/r",
      }),
    ).toThrow(/Invalid Kubernetes quantity/);
  });

  it.skipIf(!helmVersion())(
    "renders no pod-level keys beyond the hardened set through real helm",
    () => {
      const dir = mkdtempSync(path.join(tmpdir(), "dep-helm-"));
      try {
        mkdirSync(path.join(dir, "templates"));
        writeFileSync(path.join(dir, "Chart.yaml"), "apiVersion: v2\nname: d\nversion: 0.0.0\n");
        writeFileSync(
          path.join(dir, "values.yaml"),
          renderValuesYaml({
            pools: poolsMap({ memoryLimit: "512Mi" }),
            buildId: "b1",
            nextVersion: "16.2.0",
            config,
            imageRegistry: "us-docker.pkg.dev/p/r",
          }),
        );
        writeFileSync(
          path.join(dir, "templates", "ssr-deployment.yaml"),
          renderDeployment({ poolName: "ssr", buildId: "b1", releaseName: "my-app" }),
        );
        const out = execFileSync("helm", ["template", "d", dir], { encoding: "utf8" });
        expect(out).not.toContain("hostNetwork");
        expect(out).not.toContain("shareProcessNamespace");
        expect(out).toContain('memory: "512Mi"');
        expect(out).toContain('cpu: "250m"');
        expect(out).toContain("replicas: 1");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
