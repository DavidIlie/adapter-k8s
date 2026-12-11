// src/emit/templates/pod-customization.ts
//
// Operator-supplied additions to the pod templates the chart renders: pod annotations, pod
// labels, a RuntimeClass, and init containers.
//
// These exist because a generated chart is otherwise a dead end the moment a cluster needs
// one more thing on the pod (a scrape annotation, a mesh-injection label, gVisor for a
// semi-trusted app, a database bootstrap before the server starts) — the only way in was to
// post-process the chart, which the next build wipes (clean chart regeneration).
//
// Everything here is an injection sink. The strings come from committed config and land in
// `templates/*.yaml`, which Helm evaluates as Go templates BEFORE parsing the YAML (S5), so
// every user string is JSON-quoted and passed through escapeHelmActions, and every name
// that cannot be quoted into safety (keys, container names, image references) is validated
// against a narrow charset instead. Validation runs in validateConfig AND again in the
// render functions, the point of consumption (AGENTS.md).
import type { EnvFromSource, EnvValue, InitContainerConfig } from "../../types.js";
import {
  ADAPTER_RELEASE_LABEL,
  assertSafeAnnotationName,
  assertSafeImageReference,
  assertSafeKubernetesObjectName,
  assertSafeQuantity,
  escapeHelmActions,
} from "./utils.js";

/**
 * Label keys the adapter itself stamps and SELECTS on. Services, NetworkPolicies,
 * PodDisruptionBudgets, topology spread and the cutover's `kubectl -l` queries all match on
 * these; the blue/green selector patch is a change to `app.kubernetes.io/version` alone
 * (invariant 3). A user value for any of them would either be a duplicate YAML key or, worse,
 * silently win and detach the pod from the Service that is supposed to select it.
 */
export const RESERVED_POD_LABEL_KEYS: ReadonlySet<string> = new Set([
  "app.kubernetes.io/name",
  "app.kubernetes.io/component",
  "app.kubernetes.io/version",
  "app.kubernetes.io/runtime",
  "app.kubernetes.io/instance",
  "app.kubernetes.io/managed-by",
  ADAPTER_RELEASE_LABEL,
  // Stamped by the Deployment controller onto every ReplicaSet's pods.
  "pod-template-hash",
]);

/**
 * Pod annotations the adapter renders itself. A user value would be a duplicate YAML key.
 * `default-container` names the app container for `kubectl logs` / `exec`: a pool pod has up
 * to three containers, and without it kubectl falls back to "the first one" with a notice on
 * stderr (which `adapter-k8s tail` printed in red on every stream).
 */
export const DEFAULT_CONTAINER_ANNOTATION = "kubectl.kubernetes.io/default-container";
const RESERVED_POD_ANNOTATION_KEYS: ReadonlySet<string> = new Set([DEFAULT_CONTAINER_ANNOTATION]);

/** Everything under the adapter's own prefix is reserved, present and future. */
const RESERVED_KEY_PREFIX = "adapter-k8s.dev/";

/** Container names the pool pod already uses. */
const RESERVED_CONTAINER_NAMES: ReadonlySet<string> = new Set([
  "pool-server",
  "middle-cache",
  "compression",
  "routing-service",
]);

const LABEL_VALUE_RE = /^(?:[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?)?$/;
const CONTAINER_NAME_RE = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
// Init containers are arbitrary images, so lowercase names (`http_proxy`) are legitimate
// here even though app-container env is restricted to uppercase in validateConfig.
const INIT_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const MAX_METADATA_ENTRIES = 64;
const MAX_ANNOTATION_VALUE_LENGTH = 8192;
const MAX_INIT_CONTAINERS = 8;
const MAX_ARGV_ENTRIES = 64;
const MAX_ARGV_LENGTH = 4096;

const INIT_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  "name",
  "image",
  "command",
  "args",
  "env",
  "envFrom",
  "resources",
]);

/** Requests an init container gets when none are configured. No CPU limit: it runs once. */
export const DEFAULT_INIT_CONTAINER_RESOURCES = {
  cpu: "100m",
  memory: "128Mi",
  memoryLimit: "256Mi",
} as const;

export interface PodCustomization {
  podAnnotations?: Record<string, string> | undefined;
  podLabels?: Record<string, string> | undefined;
  runtimeClassName?: string | undefined;
  initContainers?: InitContainerConfig[] | undefined;
}

/** A user string as a YAML double-quoted scalar that Helm will not evaluate. */
const yamlString = (value: string): string => escapeHelmActions(JSON.stringify(value));

function assertStringMap(value: unknown, field: string): asserts value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${field} must be an object mapping names to string values`);
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_METADATA_ENTRIES) {
    throw new Error(`${field} has ${entries.length} entries; at most ${MAX_METADATA_ENTRIES}`);
  }
  for (const [key, entry] of entries) {
    if (typeof entry !== "string") {
      throw new Error(
        `${field}[${JSON.stringify(key)}] must be a string, got ${JSON.stringify(entry)}. ` +
          `Kubernetes metadata values are strings: write "true", not true.`,
      );
    }
  }
}

function assertUnreservedKey(key: string, field: string): void {
  if (key.startsWith(RESERVED_KEY_PREFIX)) {
    throw new Error(
      `${field} sets ${JSON.stringify(key)}, but the "${RESERVED_KEY_PREFIX}" prefix is ` +
        `reserved for the adapter's own ownership and lifecycle markers.`,
    );
  }
}

export function assertSafePodAnnotations(annotations: unknown): void {
  if (annotations === undefined) return;
  assertStringMap(annotations, "podAnnotations");
  for (const [key, value] of Object.entries(annotations)) {
    try {
      assertSafeAnnotationName(key);
    } catch {
      throw new Error(
        `podAnnotations has an invalid key ${JSON.stringify(key)}: expected a Kubernetes ` +
          `qualified name such as "prometheus.io/scrape".`,
      );
    }
    assertUnreservedKey(key, "podAnnotations");
    if (RESERVED_POD_ANNOTATION_KEYS.has(key)) {
      throw new Error(
        `podAnnotations sets ${JSON.stringify(key)}, which the adapter renders itself ` +
          `(it points kubectl at the app container). Remove it.`,
      );
    }
    if (value.length > MAX_ANNOTATION_VALUE_LENGTH) {
      throw new Error(
        `podAnnotations[${JSON.stringify(key)}] is ${value.length} characters; at most ` +
          `${MAX_ANNOTATION_VALUE_LENGTH}.`,
      );
    }
  }
}

export function assertSafePodLabels(labels: unknown): void {
  if (labels === undefined) return;
  assertStringMap(labels, "podLabels");
  for (const [key, value] of Object.entries(labels)) {
    try {
      // Label keys and annotation keys share the qualified-name grammar.
      assertSafeAnnotationName(key);
    } catch {
      throw new Error(
        `podLabels has an invalid key ${JSON.stringify(key)}: expected a Kubernetes ` +
          `qualified name such as "team" or "example.com/tier".`,
      );
    }
    if (RESERVED_POD_LABEL_KEYS.has(key)) {
      throw new Error(
        `podLabels sets ${JSON.stringify(key)}, which the adapter stamps and selects on: ` +
          `Services, NetworkPolicies and the blue/green cutover all match pods by it, so ` +
          `overriding it would detach the pods from the Service that routes to them. ` +
          `Choose a different key.`,
      );
    }
    assertUnreservedKey(key, "podLabels");
    if (!LABEL_VALUE_RE.test(value)) {
      throw new Error(
        `podLabels[${JSON.stringify(key)}] has an invalid value ${JSON.stringify(value)}: ` +
          `a label value is at most 63 characters of letters, digits, "-", "_" and ".", ` +
          `starting and ending with a letter or digit (or empty).`,
      );
    }
  }
}

export function assertSafeRuntimeClassName(name: unknown): void {
  if (name === undefined) return;
  try {
    assertSafeKubernetesObjectName(name, "runtimeClassName");
  } catch {
    throw new Error(
      `Invalid runtimeClassName ${JSON.stringify(name)}: expected the name of a RuntimeClass ` +
        `in the cluster (a DNS-1123 subdomain such as "gvisor").`,
    );
  }
}

function assertArgv(value: unknown, field: string): asserts value is string[] {
  if (!Array.isArray(value) || value.length > MAX_ARGV_ENTRIES) {
    throw new Error(`${field} must be an array of at most ${MAX_ARGV_ENTRIES} strings`);
  }
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length > MAX_ARGV_LENGTH) {
      throw new Error(
        `${field} entries must be strings of at most ${MAX_ARGV_LENGTH} characters, got ` +
          `${JSON.stringify(entry)}`,
      );
    }
  }
}

function assertInitEnv(env: unknown, field: string): asserts env is Record<string, EnvValue> {
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    throw new Error(`${field} must be an object mapping variable names to values`);
  }
  for (const [name, value] of Object.entries(env)) {
    // The NAME is interpolated bare into the rendered env list; everything else is quoted.
    if (!INIT_ENV_NAME_RE.test(name)) {
      throw new Error(
        `${field} has an invalid environment variable name ${JSON.stringify(name)}: names ` +
          `must match ${INIT_ENV_NAME_RE.source}.`,
      );
    }
    if (typeof value === "string") continue;
    const ref = value as { secret?: unknown; configMap?: unknown; key?: unknown } | null;
    const hasSecret = typeof ref?.secret === "string" && ref.secret.length > 0;
    const hasConfigMap = typeof ref?.configMap === "string" && ref.configMap.length > 0;
    if (
      typeof ref !== "object" ||
      ref === null ||
      hasSecret === hasConfigMap ||
      typeof ref.key !== "string" ||
      ref.key.length === 0
    ) {
      throw new Error(
        `${field}.${name} must be a string, or a { secret, key } / { configMap, key } reference`,
      );
    }
  }
}

function assertInitEnvFrom(envFrom: unknown, field: string): asserts envFrom is EnvFromSource[] {
  if (!Array.isArray(envFrom)) {
    throw new Error(`${field} must be an array of { secret } / { configMap } sources`);
  }
  for (const source of envFrom as Array<Record<string, unknown> | null>) {
    const hasSecret = typeof source?.secret === "string" && source.secret.length > 0;
    const hasConfigMap = typeof source?.configMap === "string" && source.configMap.length > 0;
    if (hasSecret === hasConfigMap) {
      throw new Error(`${field} entries must reference exactly one of "secret" or "configMap"`);
    }
    if (source!.prefix !== undefined && typeof source!.prefix !== "string") {
      throw new Error(`${field} prefix must be a string`);
    }
  }
}

export function assertSafeInitContainers(initContainers: unknown): void {
  if (initContainers === undefined) return;
  if (!Array.isArray(initContainers)) {
    throw new Error("initContainers must be an array of { name, image, ... } objects");
  }
  if (initContainers.length > MAX_INIT_CONTAINERS) {
    throw new Error(
      `initContainers has ${initContainers.length} entries; at most ${MAX_INIT_CONTAINERS}`,
    );
  }
  const seen = new Set<string>();
  initContainers.forEach((entry: unknown, index) => {
    const where = `initContainers[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`${where} must be an object with a name and an image`);
    }
    const container = entry as Record<string, unknown>;
    for (const key of Object.keys(container)) {
      if (INIT_CONTAINER_KEYS.has(key)) continue;
      // An allowlist, not a passthrough. securityContext, volumeMounts, ports, lifecycle and
      // restartPolicy are the fields that turn "run a bootstrap step" into "run a privileged
      // or long-lived container next to the dispatch secret", so they are not configurable.
      throw new Error(
        `${where}.${key} is not supported. Init containers accept ` +
          `${[...INIT_CONTAINER_KEYS].join(", ")}; the security context is fixed ` +
          `(non-root, no privilege escalation, all capabilities dropped, read-only root ` +
          `filesystem with a writable /tmp) and no volumes can be mounted.`,
      );
    }
    if (typeof container.name !== "string" || !CONTAINER_NAME_RE.test(container.name)) {
      throw new Error(
        `${where}.name ${JSON.stringify(container.name)} is invalid: a container name is a ` +
          `DNS-1123 label (lowercase letters, digits and "-", at most 63 characters).`,
      );
    }
    if (RESERVED_CONTAINER_NAMES.has(container.name)) {
      throw new Error(
        `${where}.name ${JSON.stringify(container.name)} is reserved for a container the ` +
          `adapter renders itself. Choose a different name.`,
      );
    }
    if (seen.has(container.name)) {
      throw new Error(`${where}.name ${JSON.stringify(container.name)} is used more than once`);
    }
    seen.add(container.name);
    if (typeof container.image !== "string") {
      throw new Error(`${where}.image is required (e.g. "ghcr.io/org/db-init:1.2.3")`);
    }
    assertSafeImageReference(container.image);
    if (container.command !== undefined) assertArgv(container.command, `${where}.command`);
    if (container.args !== undefined) assertArgv(container.args, `${where}.args`);
    if (container.env !== undefined) assertInitEnv(container.env, `${where}.env`);
    if (container.envFrom !== undefined) assertInitEnvFrom(container.envFrom, `${where}.envFrom`);
    if (container.resources !== undefined) {
      const resources = container.resources as Record<string, unknown> | null;
      if (typeof resources !== "object" || resources === null || Array.isArray(resources)) {
        throw new Error(`${where}.resources must be an object`);
      }
      for (const key of Object.keys(resources)) {
        if (!["cpu", "memory", "cpuLimit", "memoryLimit"].includes(key)) {
          throw new Error(`${where}.resources.${key} is not supported`);
        }
        // An explicit `undefined` is "not set" (a spread of optional values), as it is for
        // pool resources in validateConfig.
        if (resources[key] === undefined) continue;
        if (key === "cpuLimit" && resources[key] === false) continue;
        assertSafeQuantity(resources[key] as string, `${where}.resources.${key}`);
      }
    }
  });
}

/** Validate the whole block. Called from validateConfig and from every render below. */
export function assertSafePodCustomization(pod: PodCustomization): void {
  assertSafePodAnnotations(pod.podAnnotations);
  assertSafePodLabels(pod.podLabels);
  assertSafeRuntimeClassName(pod.runtimeClassName);
  assertSafeInitContainers(pod.initContainers);
}

/**
 * `annotations:` for a pod template's metadata, or "" when none are configured (so charts
 * without the option stay byte-identical). `indent` is the column of `annotations:`.
 * Keys are quoted as well as validated: `on`/`yes`/`123` are legal names and YAML 1.1
 * booleans/ints when bare (N61).
 */
export function renderPodAnnotations(
  annotations: Record<string, string> | undefined,
  indent: string,
  /** Adapter-owned annotations, rendered first. Keys and values are our own literals. */
  builtIn: Record<string, string> = {},
): string {
  assertSafePodAnnotations(annotations);
  const entries = [...Object.entries(builtIn), ...Object.entries(annotations ?? {})];
  if (entries.length === 0) return "";
  return (
    `${indent}annotations:\n` +
    entries.map(([key, value]) => `${indent}  "${key}": ${yamlString(value)}\n`).join("")
  );
}

/**
 * Extra label lines for a pod template that ALREADY renders the adapter's own labels.
 * Returns "" or lines each starting with "\n", so the caller appends it straight after its
 * last label. These go on the pod template only — never into a selector, which must keep
 * matching exactly the adapter's three keys.
 */
export function renderPodLabelEntries(
  labels: Record<string, string> | undefined,
  indent: string,
): string {
  assertSafePodLabels(labels);
  return Object.entries(labels ?? {})
    .map(([key, value]) => `\n${indent}"${key}": ${yamlString(value)}`)
    .join("");
}

/**
 * `env:` and `envFrom:` for ONE init container (fields at 10 spaces), each "" when empty.
 *
 * Deliberately NOT renderUserEnvBlocks. That helper is the app containers' and carries the
 * app containers' rules: uppercase-only names and the adapter's reserved list (`PORT`,
 * `VALKEY_URL`, `CONFIG_DIR`, …), because there a user value would collide with one the
 * adapter emits. An init container is somebody else's image with nothing adapter-emitted in
 * it: `http_proxy` and `PORT` are legitimate, so its names are checked against
 * INIT_ENV_NAME_RE only (assertInitEnv) and rendered here.
 *
 * Names are QUOTED as well as validated. `no`, `on`, `true`, `y` and `NO` all match the name
 * grammar and are YAML 1.1 booleans when bare; Helm parses the rendered template with a
 * YAML 1.1 parser, so `- name: on` reached the API server as `name: true` and the whole
 * Deployment was rejected (N61, the same failure pool names had).
 */
function renderInitEnv(
  env: Record<string, EnvValue> | undefined,
  envFrom: EnvFromSource[] | undefined,
): { env: string; envFrom: string } {
  const entries = Object.entries(env ?? {}).map(([name, value]) => {
    if (typeof value === "string") {
      return (
        `            - name: ${yamlString(name)}\n` + `              value: ${yamlString(value)}\n`
      );
    }
    const isSecret = "secret" in value;
    return (
      `            - name: ${yamlString(name)}\n` +
      `              valueFrom:\n` +
      `                ${isSecret ? "secretKeyRef" : "configMapKeyRef"}:\n` +
      `                  name: ${yamlString(isSecret ? value.secret : value.configMap)}\n` +
      `                  key: ${yamlString(value.key)}\n` +
      (value.optional === true ? `                  optional: true\n` : "")
    );
  });
  const sources = (envFrom ?? []).map((source) => {
    const isSecret = "secret" in source;
    return (
      `            - ${isSecret ? "secretRef" : "configMapRef"}:\n` +
      `                name: ${yamlString(isSecret ? source.secret : source.configMap)}\n` +
      (source.optional === true ? `                optional: true\n` : "") +
      (source.prefix ? `              prefix: ${yamlString(source.prefix)}\n` : "")
    );
  });
  return {
    env: entries.length > 0 ? `          env:\n${entries.join("")}` : "",
    envFrom: sources.length > 0 ? `          envFrom:\n${sources.join("")}` : "",
  };
}

/** `runtimeClassName:` for a pod spec, or "". `indent` is the pod-spec key column. */
export function renderRuntimeClassName(name: string | undefined, indent: string): string {
  assertSafeRuntimeClassName(name);
  return name === undefined ? "" : `${indent}runtimeClassName: "${name}"\n`;
}

/**
 * `initContainers:` for a pool pod spec whose `containers:` key sits at 6 spaces, or "".
 *
 * Each container gets the same hardened security context as the pool server and the pod's
 * existing `tmp` emptyDir at /tmp (the root filesystem is read-only). The pod-level
 * `runAsNonRoot` / `runAsUser: 1000` applies to them too, so the image must run as a
 * non-root user.
 */
export function renderInitContainers(initContainers: InitContainerConfig[] | undefined): string {
  assertSafeInitContainers(initContainers);
  if (initContainers === undefined || initContainers.length === 0) return "";
  const rendered = initContainers.map((container) => {
    const envBlocks = renderInitEnv(container.env, container.envFrom);
    const argv = (key: "command" | "args") =>
      container[key] !== undefined
        ? `          ${key}: ${escapeHelmActions(JSON.stringify(container[key]))}\n`
        : "";
    const resources = container.resources ?? {};
    const cpuLimit = resources.cpuLimit;
    return (
      // Quoted: `no`, `on`, `123` and `0x10` are valid DNS-1123 labels and YAML 1.1
      // booleans/integers when bare (N61).
      `        - name: "${container.name}"\n` +
      `          image: "${container.image}"\n` +
      argv("command") +
      argv("args") +
      `          securityContext:\n` +
      `            allowPrivilegeEscalation: false\n` +
      `            readOnlyRootFilesystem: true\n` +
      `            capabilities:\n` +
      `              drop: ["ALL"]\n` +
      envBlocks.env +
      envBlocks.envFrom +
      `          volumeMounts:\n` +
      `            - name: tmp\n` +
      `              mountPath: /tmp\n` +
      `          resources:\n` +
      `            requests:\n` +
      `              cpu: "${resources.cpu ?? DEFAULT_INIT_CONTAINER_RESOURCES.cpu}"\n` +
      `              memory: "${resources.memory ?? DEFAULT_INIT_CONTAINER_RESOURCES.memory}"\n` +
      `            limits:\n` +
      (typeof cpuLimit === "string" ? `              cpu: "${cpuLimit}"\n` : "") +
      // A configured memory request with no limit gets a limit EQUAL to it: the default
      // 256Mi limit under a larger request would be a pod the API server rejects.
      `              memory: "${resources.memoryLimit ?? resources.memory ?? DEFAULT_INIT_CONTAINER_RESOURCES.memoryLimit}"\n`
    );
  });
  return `      initContainers:\n${rendered.join("")}`;
}
