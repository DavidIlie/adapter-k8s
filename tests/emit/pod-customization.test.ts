// Operator pod-template additions: podAnnotations, podLabels, runtimeClassName,
// initContainers. The properties that matter: they can never change what a selector
// matches (invariant 3), never run a Helm action, and never smuggle a pod-spec key.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { validateConfig } from "../../src/config.js";
import { generateHelmChart } from "../../src/emit/helm.js";
import { renderDeployment } from "../../src/emit/templates/deployment.js";
import {
  assertSafeInitContainers,
  assertSafePodAnnotations,
  assertSafePodLabels,
  assertSafeRuntimeClassName,
  RESERVED_POD_LABEL_KEYS,
} from "../../src/emit/templates/pod-customization.js";
import { renderRoutingServiceDeployment } from "../../src/emit/templates/routing-service-deployment.js";
import type { K8sAdapterConfig, PoolDefinition, RoutingManifest } from "../../src/types.js";

const pool = (extra: Record<string, unknown> = {}) =>
  renderDeployment({ poolName: "ssr", buildId: "b1", releaseName: "my-app", ...extra });

const routing = (extra: Record<string, unknown> = {}) =>
  renderRoutingServiceDeployment({
    releaseName: "my-app",
    buildId: "b1",
    imageRegistry: "registry.example.com/ns",
    ...extra,
  });

/** The Deployment's `spec.selector.matchLabels` block, exactly as rendered. */
const selectorOf = (yaml: string) =>
  /\n {2}selector:\n {4}matchLabels:\n((?: {6}.*\n)+)/.exec(yaml)?.[1];

function helmVersion(): string | null {
  try {
    return execFileSync("helm", ["version", "--short"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function helmTemplate(template: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pod-custom-helm-"));
  try {
    mkdirSync(path.join(dir, "templates"));
    writeFileSync(path.join(dir, "Chart.yaml"), "apiVersion: v2\nname: d\nversion: 0.0.0\n");
    writeFileSync(path.join(dir, "values.yaml"), "{}\n");
    writeFileSync(path.join(dir, "templates", "deployment.yaml"), template);
    return execFileSync("helm", ["template", "d", dir], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Parse a rendered pool Deployment the way Helm does (Go `fromYaml`, YAML 1.1) and report the
 * TYPE each init container name and env name came out as: `name:string=init;env:bool=true`.
 */
function helmYaml11Probe(deployment: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pod-custom-yaml11-"));
  try {
    mkdirSync(path.join(dir, "templates"));
    mkdirSync(path.join(dir, "files"));
    writeFileSync(path.join(dir, "Chart.yaml"), "apiVersion: v2\nname: d\nversion: 0.0.0\n");
    writeFileSync(path.join(dir, "values.yaml"), "{}\n");
    writeFileSync(path.join(dir, "files", "deployment.yaml"), deployment);
    writeFileSync(
      path.join(dir, "templates", "probe.yaml"),
      [
        `{{- $d := tpl (.Files.Get "files/deployment.yaml") . | fromYaml }}`,
        `{{- $parts := list }}`,
        `{{- range $d.spec.template.spec.initContainers }}`,
        `{{- $parts = append $parts (printf "name:%s=%v" (kindOf .name) .name) }}`,
        `{{- range .env }}`,
        `{{- $parts = append $parts (printf "env:%s=%v" (kindOf .name) .name) }}`,
        `{{- end }}`,
        `{{- end }}`,
        `apiVersion: v1`,
        `kind: ConfigMap`,
        `metadata:`,
        `  name: probe`,
        `data:`,
        `  probe: {{ join ";" $parts | quote }}`,
        ``,
      ].join("\n"),
    );
    const out = execFileSync("helm", ["template", "d", dir], { encoding: "utf8" });
    return /probe: "(.*)"/.exec(out)?.[1] ?? out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A fully literal pool render, so real helm needs no values. */
const literalPool = (extra: Record<string, unknown>) =>
  pool({
    image: "registry.example.com/ns/app:b1",
    replicas: 1,
    resources: { cpu: "250m", memory: "256Mi", cpuLimit: "1", memoryLimit: "512Mi" },
    ...extra,
  });

describe("charts without the options are unchanged", () => {
  it("renders nothing extra when every option is absent or empty", () => {
    const bare = pool();
    expect(pool({ podAnnotations: {}, podLabels: {}, initContainers: [] })).toBe(bare);
    expect(bare).not.toContain("initContainers:");
    expect(bare).not.toContain("runtimeClassName");
    // The only pod annotation is the adapter's own: it points `kubectl logs|exec` at the app
    // container of a pod that also runs the compression proxy.
    expect(bare).toMatch(
      /template:\n {4}metadata:\n {6}annotations:\n {8}"kubectl\.kubernetes\.io\/default-container": "pool-server"\n {6}labels:/,
    );
    expect(routing({ podAnnotations: {}, podLabels: {} })).toBe(routing());
    // The routing pod has one container, so it needs no annotation at all.
    expect(routing()).not.toMatch(/template:\n {4}metadata:\n {6}annotations:/);
  });
});

describe("podLabels", () => {
  it("adds labels to the pod template and never to the selector", () => {
    const yaml = pool({ podLabels: { team: "web", "example.com/tier": "frontend" } });
    expect(yaml).toMatch(
      /template:\n {4}metadata:\n {6}annotations:\n.*\n {6}labels:\n {8}app\.kubernetes\.io\/name: "my-app"\n {8}app\.kubernetes\.io\/component: "ssr"\n {8}app\.kubernetes\.io\/version: "b1"\n {8}"team": "web"\n {8}"example\.com\/tier": "frontend"\n {4}spec:/,
    );
    // Invariant 3: the selector is what the cutover patches Services against. It must be the
    // adapter's three keys and nothing else, with or without user labels.
    expect(selectorOf(yaml)).toBe(selectorOf(pool()));
    expect(selectorOf(yaml)).not.toContain("team");
    // Same for the topology-spread selector and the Deployment's own metadata labels.
    expect(yaml.match(/"team": "web"/g)).toHaveLength(1);
  });

  it("applies to the routing service pod template, not its selector or PDB", () => {
    const yaml = routing({ podLabels: { team: "web" } });
    expect(yaml).toMatch(/app\.kubernetes\.io\/version: "b1"\n {8}"team": "web"\n {4}spec:/);
    expect(yaml.match(/"team": "web"/g)).toHaveLength(1);
    expect(selectorOf(yaml)).toBe(selectorOf(routing()));
  });

  it("rejects every key the adapter stamps or selects on", () => {
    for (const key of [...RESERVED_POD_LABEL_KEYS, "adapter-k8s.dev/anything"]) {
      expect(() => assertSafePodLabels({ [key]: "x" }), key).toThrow(/podLabels sets/);
      expect(() => pool({ podLabels: { [key]: "x" } }), key).toThrow(/podLabels sets/);
      expect(() => routing({ podLabels: { [key]: "x" } }), key).toThrow(/podLabels sets/);
    }
    // The cutover's whole mechanism is this one label.
    expect(() => assertSafePodLabels({ "app.kubernetes.io/version": "old-build" })).toThrow(
      /detach the pods from the Service/,
    );
  });

  it("rejects invalid keys and values", () => {
    expect(() => assertSafePodLabels({ 'team"\n        app.kubernetes.io/version': "x" })).toThrow(
      /invalid key/,
    );
    expect(() => assertSafePodLabels({ team: "has space" })).toThrow(/invalid value/);
    expect(() => assertSafePodLabels({ team: "{{ .Release.Name }}" })).toThrow(/invalid value/);
    expect(() => assertSafePodLabels({ team: "x".repeat(64) })).toThrow(/invalid value/);
    expect(() => assertSafePodLabels({ team: true })).toThrow(/must be a string/);
    expect(() => assertSafePodLabels(["team"])).toThrow(/must be an object/);
  });

  it("quotes keys and values that YAML 1.1 would read as booleans or numbers", () => {
    const yaml = pool({ podLabels: { on: "yes", "123": "456" } });
    expect(yaml).toContain('"on": "yes"');
    expect(yaml).toContain('"123": "456"');
  });
});

describe("podAnnotations", () => {
  it("renders annotations on the pod template of both tiers", () => {
    const annotations = { "prometheus.io/scrape": "true", "linkerd.io/inject": "enabled" };
    // Pool: after the adapter's own default-container annotation.
    expect(pool({ podAnnotations: annotations })).toMatch(
      /template:\n {4}metadata:\n {6}annotations:\n {8}"kubectl\.kubernetes\.io\/default-container": "pool-server"\n {8}"prometheus\.io\/scrape": "true"\n {8}"linkerd\.io\/inject": "enabled"\n {6}labels:/,
    );
    expect(routing({ podAnnotations: annotations })).toMatch(
      /template:\n {4}metadata:\n {6}annotations:\n {8}"prometheus\.io\/scrape": "true"\n {8}"linkerd\.io\/inject": "enabled"\n {6}labels:/,
    );
  });

  it("rejects the annotation the adapter renders itself, which would be a duplicate key", () => {
    expect(() =>
      assertSafePodAnnotations({ "kubectl.kubernetes.io/default-container": "compression" }),
    ).toThrow(/the adapter renders itself/);
    expect(() =>
      pool({ podAnnotations: { "kubectl.kubernetes.io/default-container": "compression" } }),
    ).toThrow(/the adapter renders itself/);
  });

  it.skipIf(!helmVersion())("a value with Helm actions is rendered literally (real helm)", () => {
    const value = '{{ index (lookup "v1" "Secret" "ns" "name").data "token" }} and {{ mul 7 6 }}';
    const out = helmTemplate(
      literalPool({
        podAnnotations: { "example.com/note": value, "example.com/multi": "a\nb: c" },
      }),
    );
    // Neither evaluated (`42`) nor dropped: the text survives byte for byte.
    expect(out).toContain(`"example.com/note": ${JSON.stringify(value)}`);
    expect(out).not.toContain("42");
    // A newline stays inside the scalar instead of opening a sibling key.
    expect(out).toContain('"example.com/multi": "a\\nb: c"');
  });

  it("rejects invalid or reserved keys and oversized values", () => {
    expect(() => assertSafePodAnnotations({ "bad key": "x" })).toThrow(/invalid key/);
    expect(() => assertSafePodAnnotations({ '{{ "x" }}': "x" })).toThrow(/invalid key/);
    expect(() => assertSafePodAnnotations({ "adapter-k8s.dev/build-id": "x" })).toThrow(/reserved/);
    expect(() => assertSafePodAnnotations({ note: "x".repeat(8193) })).toThrow(/at most 8192/);
    expect(() => assertSafePodAnnotations({ note: 1 })).toThrow(/must be a string/);
  });
});

describe("runtimeClassName", () => {
  it("renders on the pod spec of both tiers", () => {
    expect(pool({ runtimeClassName: "gvisor" })).toMatch(
      /automountServiceAccountToken: false\n {6}runtimeClassName: "gvisor"\n/,
    );
    // Middleware is tenant code and runs in the routing service: a sandbox that skips it
    // sandboxes half the app.
    expect(routing({ runtimeClassName: "gvisor" })).toMatch(
      /automountServiceAccountToken: false\n {6}runtimeClassName: "gvisor"\n/,
    );
  });

  it("rejects anything that is not a RuntimeClass name", () => {
    for (const bad of ["gVisor", 'gvisor"\n      hostNetwork: true', "{{ .Values.x }}", "", 7]) {
      expect(() => assertSafeRuntimeClassName(bad), String(bad)).toThrow(
        /Invalid runtimeClassName/,
      );
    }
    expect(() => pool({ runtimeClassName: "hostNetwork: true" })).toThrow(
      /Invalid runtimeClassName/,
    );
  });
});

describe("initContainers", () => {
  const initDb = {
    name: "init-db",
    image: "ghcr.io/home-operations/postgres-init:17.6",
    envFrom: [{ secret: "app-secret" }],
  };

  it("renders before the pool server with the fixed hardened security context", () => {
    const yaml = pool({ initContainers: [initDb] });
    expect(yaml).toMatch(
      /\n {6}initContainers:\n {8}- name: "init-db"\n {10}image: "ghcr\.io\/home-operations\/postgres-init:17\.6"\n {10}securityContext:\n {12}allowPrivilegeEscalation: false\n {12}readOnlyRootFilesystem: true\n {12}capabilities:\n {14}drop: \["ALL"\]\n {10}envFrom:\n {12}- secretRef:\n {16}name: "app-secret"\n {10}volumeMounts:\n {12}- name: tmp\n {14}mountPath: \/tmp\n {10}resources:\n {12}requests:\n {14}cpu: "100m"\n {14}memory: "128Mi"\n {12}limits:\n {14}memory: "256Mi"\n {6}containers:\n {8}- name: pool-server/,
    );
  });

  it("renders command, args, env and resources", () => {
    const yaml = pool({
      initContainers: [
        {
          name: "migrate",
          image: "registry.example.com/app/migrate@sha256:" + "a".repeat(64),
          command: ["node", "migrate.js"],
          args: ["--to", "latest"],
          env: { DATABASE_URL: { secret: "db", key: "url" }, http_proxy: "http://proxy:3128" },
          resources: { cpu: "250m", memory: "512Mi", cpuLimit: "1" },
        },
      ],
    });
    expect(yaml).toContain('command: ["node","migrate.js"]');
    expect(yaml).toContain('args: ["--to","latest"]');
    expect(yaml).toMatch(
      /- name: "DATABASE_URL"\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "db"\n\s+key: "url"/,
    );
    expect(yaml).toMatch(/- name: "http_proxy"\n\s+value: "http:\/\/proxy:3128"/);
    // A memory request with no configured limit gets a limit equal to it: the default 256Mi
    // under a 512Mi request is a pod the API server rejects.
    expect(yaml).toMatch(
      /cpu: "250m"\n\s+memory: "512Mi"\n\s+limits:\n\s+cpu: "1"\n\s+memory: "512Mi"/,
    );
  });

  it.skipIf(!helmVersion())(
    "command, args and env values cannot run Helm actions (real helm)",
    () => {
      const out = helmTemplate(
        literalPool({
          initContainers: [
            {
              name: "init",
              image: "busybox:1.36",
              command: ["sh", "-c", 'echo "{{ mul 7 6 }}"'],
              args: ["{{ .Release.Namespace }}"],
              env: { TEMPLATE: "{{ .Values.secret }}" },
            },
          ],
        }),
      );
      expect(out).toContain('command: ["sh","-c","echo \\"{{ mul 7 6 }}\\""]');
      expect(out).toContain('args: ["{{ .Release.Namespace }}"]');
      expect(out).toContain('value: "{{ .Values.secret }}"');
      expect(out).not.toContain("42");
    },
  );

  it.skipIf(!helmVersion())(
    "names and env keys survive Helm's YAML 1.1 parser as strings (real helm)",
    () => {
      // `no`, `on`, `true`, `123` and `0x10` are valid container/env names and YAML 1.1
      // booleans or integers when bare. Helm parses rendered templates with a YAML 1.1
      // parser, so an unquoted `- name: no` reached the API server as `name: false` and the
      // whole Deployment was rejected ("cannot unmarshal bool into … of type string").
      const probed = helmYaml11Probe(
        literalPool({
          initContainers: [
            {
              name: "no",
              image: "busybox:1.36",
              env: { on: "1", NO: "0", true: "yes", http_proxy: "http://proxy:3128" },
            },
            { name: "123", image: "busybox:1.36", env: { y: { secret: "s", key: "k" } } },
            { name: "0x10", image: "busybox:1.36" },
          ],
        }),
      );
      expect(probed).toBe(
        [
          "name:string=no",
          "env:string=on",
          "env:string=NO",
          "env:string=true",
          "env:string=http_proxy",
          "name:string=123",
          "env:string=y",
          "name:string=0x10",
        ].join(";"),
      );
    },
  );

  it("accepts env names an app container may not use, because nothing adapter-owned is in an init container", () => {
    // Lowercase (`http_proxy`) and names the adapter reserves for the pool server (`PORT`,
    // `VALKEY_URL`, `CONFIG_DIR`, `NODE_ENV`) are ordinary variables to somebody else's image.
    // The init renderer therefore has its own name check and does not go through the app
    // containers' env helper, whatever that helper rejects.
    const env = {
      http_proxy: "http://proxy:3128",
      no_proxy: "localhost",
      PORT: "5432",
      VALKEY_URL: "redis://cache:6379",
      CONFIG_DIR: "/tmp/config",
      NODE_ENV: "production",
      ADAPTER_K8S_SHUTDOWN_GRACE_MS: "1",
    };
    const container = { name: "init", image: "busybox:1.36", env };
    expect(() => assertSafeInitContainers([container])).not.toThrow();
    const yaml = pool({ initContainers: [container] });
    for (const name of Object.keys(env)) {
      expect(yaml, name).toContain(`- name: "${name}"\n              value: `);
    }
  });

  it("treats an explicit undefined resource as not set", () => {
    const container = {
      name: "init",
      image: "busybox:1.36",
      resources: { cpu: "100m", cpuLimit: undefined, memoryLimit: undefined },
    };
    expect(() => assertSafeInitContainers([container])).not.toThrow();
    expect(pool({ initContainers: [container] })).toMatch(
      /requests:\n {14}cpu: "100m"\n {14}memory: "128Mi"\n {12}limits:\n {14}memory: "256Mi"\n {6}containers:/,
    );
  });

  it("is an allowlist: fields that widen privilege or lifetime are rejected", () => {
    for (const field of [
      { securityContext: { privileged: true } },
      { volumeMounts: [{ name: "host", mountPath: "/host" }] },
      { restartPolicy: "Always" },
      { ports: [{ containerPort: 80 }] },
      { lifecycle: {} },
      { imagePullPolicy: "Never" },
    ]) {
      expect(
        () => assertSafeInitContainers([{ ...initDb, ...field }]),
        JSON.stringify(field),
      ).toThrow(/is not supported.*security context is fixed/s);
    }
  });

  it("rejects unsafe names, images, argv and env at the point of consumption", () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ name: "Init_DB" }, /name .* is invalid/],
      [{ name: 'x"\n          securityContext: {privileged: true}' }, /name .* is invalid/],
      [{ name: "pool-server" }, /reserved/],
      [{ name: "compression" }, /reserved/],
      [{ image: undefined }, /image is required/],
      [{ image: 'busybox"\n          privileged: true' }, /Invalid image reference/],
      [{ image: "{{ .Values.image }}" }, /Invalid image reference/],
      [{ command: "sh -c true" }, /command must be an array/],
      [{ args: ["ok", 5] }, /args entries must be strings/],
      [{ env: { "BAD NAME": "x" } }, /invalid environment variable name/],
      [{ env: { "X\n            - name: Y": "x" } }, /invalid environment variable name/],
      [{ env: { A: 1 } }, /must be a string, or a/],
      [{ env: { A: { secret: "s" } } }, /must be a string, or a/],
      [{ envFrom: [{ secret: "a", configMap: "b" }] }, /exactly one of/],
      [{ resources: { cpu: "1 core" } }, /Invalid Kubernetes quantity/],
      [{ resources: { gpu: "1" } }, /resources\.gpu is not supported/],
    ];
    for (const [field, message] of bad) {
      const container = { ...initDb, ...field };
      expect(() => assertSafeInitContainers([container]), JSON.stringify(field)).toThrow(message);
      expect(() => pool({ initContainers: [container] }), JSON.stringify(field)).toThrow(message);
    }
    expect(() => assertSafeInitContainers([initDb, initDb])).toThrow(/used more than once/);
    expect(() =>
      assertSafeInitContainers(Array.from({ length: 9 }, (_, i) => ({ ...initDb, name: `i${i}` }))),
    ).toThrow(/at most 8/);
    expect(() => assertSafeInitContainers({})).toThrow(/must be an array/);
  });
});

describe("config wiring", () => {
  const base = {
    pools: { web: { routes: ["appPages"] } },
    provider: {
      generic: { gateway: { hosts: [{ hostname: "app.example.com", tls: { enabled: false } }] } },
    },
  };

  it("validateConfig rejects a selector-label override before any build work", () => {
    expect(() =>
      validateConfig({ ...base, podLabels: { "app.kubernetes.io/component": "other" } }),
    ).toThrow(/podLabels sets "app\.kubernetes\.io\/component"/);
    expect(() => validateConfig({ ...base, runtimeClassName: "Not Valid" })).toThrow(
      /Invalid runtimeClassName/,
    );
    expect(() =>
      validateConfig({
        ...base,
        podAnnotations: { "prometheus.io/scrape": "true" },
        podLabels: { team: "web" },
        runtimeClassName: "gvisor",
        initContainers: [{ name: "init-db", image: "ghcr.io/org/db-init:1" }],
      }),
    ).not.toThrow();
  });

  it("the chart puts annotations, labels and the RuntimeClass on both tiers and init containers on pools only", () => {
    const files = generateHelmChart({
      pools: new Map<string, PoolDefinition>([
        ["web", { name: "web", outputs: [], config: { routes: ["appPages"] } }],
      ]),
      buildId: "b1",
      nextVersion: "16.3.8",
      config: {
        ...base,
        podAnnotations: { "prometheus.io/scrape": "true" },
        podLabels: { team: "web" },
        runtimeClassName: "gvisor",
        initContainers: [{ name: "init-db", image: "ghcr.io/org/db-init:1" }],
      } as unknown as K8sAdapterConfig,
      imageRegistry: "registry.example.com/ns",
      routingManifest: {
        routeGraph: { rsc: {} },
        pathnames: ["/"],
        i18n: null,
        buildId: "b1",
        basePath: "",
        middleware: { filePath: "middleware.js" },
        poolAssignments: { "/": "web" },
        pprRoutes: {},
        nextVersion: "16.3.8",
      } as unknown as RoutingManifest,
      releaseName: "site",
      internalSecret: "s".repeat(64),
    });
    const poolYaml = files["templates/web-deployment.yaml"]!;
    const routingYaml = files["templates/routing-service-deployment.yaml"]!;
    for (const yaml of [poolYaml, routingYaml]) {
      expect(yaml).toContain('"prometheus.io/scrape": "true"');
      expect(yaml).toContain('"team": "web"');
      expect(yaml).toContain('runtimeClassName: "gvisor"');
    }
    expect(poolYaml).toContain('- name: "init-db"');
    expect(routingYaml).not.toContain("initContainers:");
    // Nothing else in the chart selects on, or carries, the user label: Services,
    // NetworkPolicies and PDBs keep matching the adapter's own keys.
    for (const [name, body] of Object.entries(files)) {
      if (name.endsWith("-deployment.yaml")) continue;
      expect(body, name).not.toContain("team");
    }
  });
});
