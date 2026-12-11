import { describe, it, expect } from "vitest";
import {
  deriveRoutingMaxOldSpaceSizeMb,
  renderRoutingServiceDeployment,
} from "../../../src/emit/templates/routing-service-deployment.js";
import { renderRoutingServiceService } from "../../../src/emit/templates/routing-service-service.js";
import { renderRoutingServiceHPA } from "../../../src/emit/templates/routing-service-hpa.js";

const BASE = { releaseName: "my-app", buildId: "abc123", imageRegistry: "us-docker.pkg.dev/p/r" };
const yamlOnly = (doc: string) =>
  doc
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");

describe("renderRoutingServiceDeployment", () => {
  it("renders hardened default Deployment with Autopilot resources, probes, preStop drain, TLS env, PDB, and hostname spread", () => {
    const yaml = renderRoutingServiceDeployment(BASE);
    const body = yamlOnly(yaml);

    expect(yaml).toContain("kind: Deployment");
    expect(yaml).toContain("my-app-routing-service");
    expect(yaml).toContain("containerPort: 8443");
    expect(yaml).toContain("containerPort: 8081");
    expect(yaml).toContain("routing-manifest");
    expect(yaml).toContain("ROUTING_REQUEST_TIMEOUT_MS");
    expect(yaml).toMatch(/ROUTING_FAIL_OPEN[\s\S]*?value: "true"/);
    expect(yaml).toMatch(/- name: TLS_CERT_FILE\n\s+value: \/tmp\/tls\/tls-cert\.pem/);
    expect(yaml).toMatch(/- name: TLS_KEY_FILE\n\s+value: \/tmp\/tls\/tls-key\.pem/);
    expect(yaml).toMatch(/- name: RELEASE_NAME\n\s+value: "my-app"/);
    expect(yaml).toMatch(
      /- name: NAMESPACE\n\s+valueFrom:\n\s+fieldRef:\n\s+fieldPath: metadata\.namespace/,
    );

    // Hardened security posture + bounded /tmp emptyDir (node-disk-backed, not Memory).
    expect(yaml).toContain("automountServiceAccountToken: false");
    expect(yaml).toContain("runAsNonRoot: true");
    expect(yaml).toContain("runAsUser: 1000");
    expect(yaml).toContain("fsGroup: 1000");
    expect(yaml).toContain("type: RuntimeDefault");
    expect(yaml).toContain("allowPrivilegeEscalation: false");
    expect(yaml).toContain("readOnlyRootFilesystem: true");
    expect(yaml).toContain('drop: ["ALL"]');
    expect(yaml).toContain('kubernetes.io/arch: "amd64"');
    expect(yaml).not.toContain("imagePullSecrets");
    expect(yaml).toMatch(/volumeMounts:[\s\S]*?name: tmp\n\s+mountPath: \/tmp/);
    expect(yaml).toMatch(/volumes:[\s\S]*?name: tmp\n\s+emptyDir:\n\s+sizeLimit: 64Mi/);
    expect(body).not.toContain("medium: Memory");

    // N60/N70: quoted quantities, requests == limits at Autopilot 512Mi floor.
    expect(yaml).toMatch(
      /resources:\n\s+requests:\n\s+cpu: "500m"\n\s+memory: "512Mi"\n\s+limits:\n\s+cpu: "500m"\n\s+memory: "512Mi"/,
    );
    expect(yaml).not.toMatch(/^\s+(?:cpu|memory): [^"]/m);
    expect(yaml).not.toContain('memory: "256Mi"');

    // N63/N71: httpGet probes (never tcpSocket or 1s timeout) + preStop readiness withdrawal.
    expect(yaml).not.toContain("tcpSocket");
    expect(body).not.toMatch(/timeoutSeconds: 1$/m);
    expect(yaml).toMatch(
      /startupProbe:\n\s+httpGet:\n\s+path: \/readyz\n\s+port: 8081\n\s+periodSeconds: 5\n\s+timeoutSeconds: 3\n\s+failureThreshold: 30/,
    );
    expect(yaml).toMatch(/readinessProbe:[\s\S]*?timeoutSeconds: 3/);
    expect(yaml).toMatch(
      /livenessProbe:\n\s+httpGet:\n\s+path: \/healthz[\s\S]*?timeoutSeconds: 5/,
    );
    expect(yaml).toContain("http://127.0.0.1:8081/drain");
    expect(yaml).toContain("Math.max(0, 120000 - (Date.now() - start))");
    expect(yaml).toMatch(/name: ROUTING_DRAIN_DELAY_MS\n\s+value: "120000"/);
    expect(yaml).toContain("terminationGracePeriodSeconds: 210");
    expect(body).not.toContain("sleep 25");

    // N65: PDB (maxUnavailable: 1, never minAvailable) + soft hostname spread only by default.
    expect(yaml).toContain("kind: PodDisruptionBudget");
    expect(yaml).toContain("name: my-app-routing-service-pdb");
    const pdbSpec = yamlOnly(yaml.slice(yaml.indexOf("kind: PodDisruptionBudget")));
    expect(pdbSpec).toMatch(
      /spec:\n\s+maxUnavailable: 1\n\s+unhealthyPodEvictionPolicy: AlwaysAllow\n\s+selector:/,
    );
    expect(pdbSpec).not.toContain("minAvailable");
    expect(yaml).toContain("topologyKey: kubernetes.io/hostname");
    expect(yaml).not.toContain("topologyKey: topology.kubernetes.io/zone");
    expect(yaml).toContain("whenUnsatisfiable: ScheduleAnyway");

    // N72: digest-aware pullPolicy deferred to Helm when unpinned.
    expect(yaml).toContain(
      "{{ with .Values.routingService.image.digest }}IfNotPresent{{ else }}Always{{ end }}",
    );
  });

  it("honors h2c transport, fail-closed policy, burst resources, zone spread, digest pinning, and imagePullSecrets", () => {
    const digest = `sha256:${"b".repeat(64)}`;
    const yaml = renderRoutingServiceDeployment({
      ...BASE,
      transport: "h2c",
      failOpen: false,
      requestTimeoutMs: 3000,
      resources: { cpu: "500m", memory: "512Mi", cpuLimit: "2", memoryLimit: "1Gi" },
      zoneSpread: true,
      imageDigest: digest,
      pullSecrets: ["docker-regcred"],
    });

    expect(yaml).not.toContain("TLS_CERT_FILE");
    expect(yaml).not.toContain("TLS_KEY_FILE");
    expect(yaml).toMatch(/ROUTING_FAIL_OPEN[\s\S]*?value: "false"/);
    expect(yaml).toContain('value: "3000"');
    expect(yaml).toContain('cpu: "500m"');
    expect(yaml).toContain('cpu: "2"');
    expect(yaml).toContain('memory: "1Gi"');
    expect(yaml).toContain(
      `image: "{{ .Values.global.image.registry }}/my-app-routing-service@${digest}"`,
    );
    expect(yaml).toContain("imagePullPolicy: IfNotPresent");
    expect(yaml).toMatch(
      /automountServiceAccountToken: false\n\s+imagePullSecrets:\n\s+- name: "docker-regcred"\n/,
    );
    expect(yaml.indexOf("topologyKey: topology.kubernetes.io/zone")).toBeLessThan(
      yaml.indexOf("topologyKey: kubernetes.io/hostname"),
    );

    // Partial resource override still keeps requests == limits (N70).
    const partial = renderRoutingServiceDeployment({ ...BASE, resources: { cpu: "1" } });
    expect(partial).toMatch(
      /requests:\n\s+cpu: "1"\n\s+memory: "512Mi"\n\s+limits:\n\s+cpu: "1"\n\s+memory: "512Mi"/,
    );
  });

  it("N60: rejects YAML-injection payloads across quantities, releaseName, buildId, registry, timeout, and pullSecrets", () => {
    for (const field of ["cpu", "memory", "cpuLimit", "memoryLimit"] as const) {
      expect(() =>
        renderRoutingServiceDeployment({
          ...BASE,
          resources: { [field]: "250m\n              INJECTED: yes" },
        }),
      ).toThrow(/Invalid Kubernetes quantity/);
    }
    expect(() => renderRoutingServiceDeployment({ ...BASE, releaseName: "Bad" })).toThrow(
      /Invalid releaseName/,
    );
    expect(() => renderRoutingServiceDeployment({ ...BASE, buildId: 'a"\nx: y' })).toThrow(
      /Invalid buildId/,
    );
    expect(() => renderRoutingServiceDeployment({ ...BASE, imageRegistry: "REG!/x" })).toThrow(
      /Invalid image registry/,
    );
    expect(() =>
      renderRoutingServiceDeployment({ ...BASE, imageRegistry: "REGISTRY" }),
    ).not.toThrow();
    expect(() =>
      renderRoutingServiceDeployment({
        ...BASE,
        requestTimeoutMs: '4000"\n            - name: X' as unknown as number,
      }),
    ).toThrow(/requestTimeoutMs/);
    expect(() => renderRoutingServiceDeployment({ ...BASE, pullSecrets: ["Bad_Name"] })).toThrow(
      /Invalid Secret name/,
    );
  });

  it("R2-3: derives NODE_OPTIONS heap ceiling from memory limit, merges user flags, and honors explicit heap overrides/refs", () => {
    const count = (doc: string) => doc.match(/- name: "?NODE_OPTIONS\b/g)?.length ?? 0;

    expect(deriveRoutingMaxOldSpaceSizeMb("512Mi")).toBe(320);
    expect(deriveRoutingMaxOldSpaceSizeMb("768Mi")).toBe(576);
    expect(deriveRoutingMaxOldSpaceSizeMb("1Gi")).toBe(768);
    expect(deriveRoutingMaxOldSpaceSizeMb("2Gi")).toBe(1536);
    expect(deriveRoutingMaxOldSpaceSizeMb("256Mi")).toBe(160);
    expect(deriveRoutingMaxOldSpaceSizeMb("500M")).toBe(298);
    expect(deriveRoutingMaxOldSpaceSizeMb("32Mi")).toBeUndefined();

    expect(renderRoutingServiceDeployment(BASE)).toMatch(
      /- name: NODE_OPTIONS\n\s+value: "--max-old-space-size=320"/,
    );
    expect(
      renderRoutingServiceDeployment({
        ...BASE,
        resources: { memory: "512Mi", memoryLimit: "1Gi" },
      }),
    ).toMatch(/- name: NODE_OPTIONS\n\s+value: "--max-old-space-size=768"/);

    // Non-heap flags merge into a single NODE_OPTIONS entry; similar non-heap prefix merges too.
    const merged = renderRoutingServiceDeployment({
      ...BASE,
      env: { NODE_OPTIONS: "--enable-source-maps --max-old-space-sizer=1", OTHER_VAR: "1" },
    });
    expect(count(merged)).toBe(1);
    expect(merged).toContain(
      'value: "--max-old-space-size=320 --enable-source-maps --max-old-space-sizer=1"',
    );
    expect(merged).toContain('- name: "OTHER_VAR"\n              value: "1"');

    // Every heap-sizing spelling or Secret/ConfigMap ref wins verbatim without duplicates.
    for (const flags of [
      "--max-old-space-size=400 --trace-warnings",
      "--max_old_space_size=512",
      "--max-old_space-size 512",
      "--max-old-space-size-percentage=60",
      "--trace-warnings --max_old_space_size_percentage=60",
    ]) {
      const yaml = renderRoutingServiceDeployment({ ...BASE, env: { NODE_OPTIONS: flags } });
      expect(count(yaml), flags).toBe(1);
      expect(yaml, flags).not.toContain("--max-old-space-size=320");
    }

    const secretYaml = renderRoutingServiceDeployment({
      ...BASE,
      env: { NODE_OPTIONS: { secret: "runtime-flags", key: "node-options" } },
    });
    expect(count(secretYaml)).toBe(1);
    expect(secretYaml).toContain('name: "runtime-flags"');
    expect(secretYaml).not.toContain("--max-old-space-size=320");
  });

  it("R2-3: suppresses derived NODE_OPTIONS with a notice when envFrom can supply it, but keeps it for app-prefixed envFrom or explicit env", () => {
    const count = (doc: string) => doc.match(/- name: "?NODE_OPTIONS\b/g)?.length ?? 0;

    for (const prefix of [undefined, "", "NODE_", "NODE_OPTIONS"]) {
      const yaml = renderRoutingServiceDeployment({
        ...BASE,
        envFrom: [{ configMap: "runtime", ...(prefix === undefined ? {} : { prefix }) }],
      });
      expect(count(yaml), String(prefix)).toBe(0);
      expect(yaml).not.toContain("--max-old-space-size");
    }

    const notices: string[] = [];
    renderRoutingServiceDeployment({
      ...BASE,
      envFrom: [{ secret: "app-secrets" }, { configMap: "tuned", prefix: "APP_" }],
      onNotice: (m) => notices.push(m),
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Secret "app-secrets"');
    expect(notices[0]).not.toContain("tuned");
    expect(notices[0]).toContain("--max-old-space-size=320");

    // Prefixed envFrom keeps derived ceiling without notice; explicit env still merges cleanly.
    const quiet: string[] = [];
    const prefixed = renderRoutingServiceDeployment({
      ...BASE,
      envFrom: [{ secret: "app-secrets", prefix: "APP_" }],
      onNotice: (m) => quiet.push(m),
    });
    expect(count(prefixed)).toBe(1);
    expect(prefixed).toContain('value: "--max-old-space-size=320"');

    const withExplicit = renderRoutingServiceDeployment({
      ...BASE,
      env: { NODE_OPTIONS: "--enable-source-maps" },
      envFrom: [{ configMap: "runtime" }],
      onNotice: (m) => quiet.push(m),
    });
    expect(count(withExplicit)).toBe(1);
    expect(withExplicit).toContain('value: "--max-old-space-size=320 --enable-source-maps"');
    expect(quiet).toEqual([]);
  });
});

describe("renderRoutingServiceService", () => {
  it("emits gRPC Service with no default cloud annotations, and quotes/escapes explicit provider annotations", () => {
    const bare = renderRoutingServiceService({ releaseName: "my-app" });
    expect(bare).toContain("kind: Service");
    expect(bare).toContain("my-app-routing-service");
    expect(bare).toContain("port: 8443");
    expect(bare).toContain("appProtocol: grpc");
    expect(bare).not.toContain("cloud.google.com/neg");

    const annotated = renderRoutingServiceService({
      releaseName: "my-app",
      annotations: {
        "cloud.google.com/neg": '{"exposed_ports":{"8443":{"name":"my-app-routing-neg"}}}',
        "example.com/note": "it's line one\n{{ mul 7 6 }}",
      },
    });
    expect(annotated).toContain("my-app-routing-neg");
    expect(annotated).toContain('"example.com/note": "it\'s line one\\n');
    expect(annotated).toContain('{{ "{{" }} mul 7 6 }}');
  });

  it("rejects invalid annotation qualified names and non-string values", () => {
    expect(() =>
      renderRoutingServiceService({ releaseName: "my-app", annotations: { "bad key": "value" } }),
    ).toThrow(/annotation name/i);
    expect(() =>
      renderRoutingServiceService({
        releaseName: "my-app",
        annotations: { "example.com/count": 7 } as never,
      }),
    ).toThrow(/annotation value/i);
  });
});

describe("renderRoutingServiceHPA", () => {
  it("renders HPA with safe default scaling behavior and honors targetMemory/behavior overrides", () => {
    const defaults = renderRoutingServiceHPA({
      releaseName: "my-app",
      minReplicas: 2,
      maxReplicas: 10,
    });
    expect(defaults).toContain("kind: HorizontalPodAutoscaler");
    expect(defaults).toContain("minReplicas: 2");
    expect(defaults).toContain("maxReplicas: 10");
    expect(defaults).toContain("stabilizationWindowSeconds: 300");
    expect(defaults).toContain("selectPolicy: Max");
    expect(defaults).not.toContain("name: memory");

    const custom = renderRoutingServiceHPA({
      releaseName: "my-app",
      minReplicas: 2,
      maxReplicas: 10,
      targetCPU: 65,
      targetMemory: 80,
      behavior: {
        scaleDown: {
          stabilizationWindowSeconds: 600,
          selectPolicy: "Min",
          policies: [{ type: "Pods", value: 1, periodSeconds: 120 }],
        },
      },
    });
    expect(custom).toContain("name: memory");
    expect(custom).toContain("averageUtilization: 80");
    expect(custom).toContain("stabilizationWindowSeconds: 600");
    expect(custom).toContain("selectPolicy: Min");
    expect(custom).toContain("periodSeconds: 120");
    expect(custom).toContain("scaleUp:");
    expect(custom).toContain("stabilizationWindowSeconds: 0");
  });
});
