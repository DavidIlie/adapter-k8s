// src/cli/shared-gateway-preflight.ts
//
// Soft (never-failing) checks on an Envoy Gateway the app attaches to but may not own.
//
// `httpRouteExposure` attaches an HTTPRoute to an EXISTING Gateway, usually in another
// team's namespace. Two properties of that Gateway change how the app behaves, and neither
// can be set from the app's chart (Envoy Gateway policies target a Gateway namespace-locally):
//
//  1. Escaped slashes. Envoy's default for a path like `/a%2Fb` is to unescape it and answer
//     307 to `/a/b` BEFORE the app is consulted (measured on k3d, see
//     emit/templates/client-traffic-policy.ts). Next treats `%2F` as part of a route
//     parameter, so that redirect silently sends the request to a different route. On a
//     gateway the adapter creates it emits a ClientTrafficPolicy with
//     `escapedSlashesAction: KeepUnchanged`; on a shared gateway the config only ATTESTS it
//     (`escapedSlashes: "external"`), and nothing ever checked the attestation.
//  2. Zstd compression. A gateway-wide BackendTrafficPolicy that enables Zstd stalls
//     streamed responses: Envoy's Zstd compressor (verified on 1.38) calls ZSTD_e_continue
//     for every non-final chunk and never flushes, so a response with no Content-Length
//     (RSC payloads, streamed HTML, SSE) is held back until it ends. The adapter's own
//     compression config skips Zstd for those (emit/envoy-compression.ts); a gateway-wide
//     policy does not.
//
// Everything here is read-only and best-effort. A Gateway that cannot be read, a class that
// is not Envoy Gateway, or a namespace the operator has no RBAC for yields no check or a
// "could not verify" warning — never a failure, and never a guess presented as a result.
import type { CompositionPlanCheck } from "./composition-plan.js";
import { EXEC_TIMEOUTS, execCapture } from "./exec.js";
import { sanitizeForTerminal } from "./terminal.js";
import { assertSafeKubernetesObjectName, assertSafeNamespace } from "../emit/templates/utils.js";

const ENVOY_GATEWAY_CONTROLLER = "gateway.envoyproxy.io/gatewayclass-controller";
const GATEWAY_API_GROUP = "gateway.networking.k8s.io";

/** Minimal structural slice of a composition plan these checks need. */
export interface SharedGatewayPlanSlice {
  metadata: { namespace: string };
  operations: {
    resources: {
      objects: Array<{
        apiVersion: string;
        kind: string;
        metadata: { name: string; namespace?: string; labels?: Record<string, string> };
        body?: Record<string, unknown>;
      }>;
    };
  };
}

type Json = Record<string, unknown>;

/**
 * Names that reach `kubectl` argv here come from two places an operator does not type: the
 * deployed composition plan (read back from a cluster ConfigMap) and live Gateway objects
 * (`spec.gatewayClassName`). Validated at the point of consumption (AGENTS.md) so a value
 * shaped like a flag (`--kubeconfig=…`, `-o=…`) can never be parsed as one; a name that
 * fails is simply not checked.
 */
function isSafeObjectName(name: unknown): name is string {
  try {
    assertSafeKubernetesObjectName(name);
    return true;
  } catch {
    return false;
  }
}

function isSafeNamespace(namespace: unknown): namespace is string {
  try {
    assertSafeNamespace(namespace);
    return true;
  } catch {
    return false;
  }
}

const record = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const list = (value: unknown): Json[] =>
  Array.isArray(value)
    ? value.map(record).filter((entry): entry is Json => entry !== undefined)
    : [];
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

async function kubectlJson(args: string[]): Promise<Json | null> {
  const result = await execCapture("kubectl", [...args, "-o", "json"], {
    timeoutMs: EXEC_TIMEOUTS.kubectl,
  }).catch(() => null);
  if (!result || result.exitCode !== 0 || !result.stdout.trim()) return null;
  try {
    return record(JSON.parse(result.stdout)) ?? null;
  } catch {
    return null;
  }
}

interface ParentGateway {
  name: string;
  namespace: string;
  /** Listener names the app's routes attach to; empty means "every listener". */
  sections: Set<string>;
  allSections: boolean;
  routes: Array<{ name: string; namespace: string; labels: Record<string, string> }>;
}

/** The Gateways the plan's HTTPRoutes attach to, with the listeners they name. */
export function parentGatewaysOf(plan: SharedGatewayPlanSlice): ParentGateway[] {
  const parents = new Map<string, ParentGateway>();
  for (const object of plan.operations.resources.objects) {
    if (object.kind !== "HTTPRoute" || !object.apiVersion.startsWith(`${GATEWAY_API_GROUP}/`)) {
      continue;
    }
    const routeNamespace = object.metadata.namespace ?? plan.metadata.namespace;
    for (const ref of list(record(object.body?.spec)?.parentRefs)) {
      const kind = text(ref.kind) ?? "Gateway";
      const group = text(ref.group) ?? GATEWAY_API_GROUP;
      const name = text(ref.name);
      if (kind !== "Gateway" || group !== GATEWAY_API_GROUP || !name) continue;
      const namespace = text(ref.namespace) ?? routeNamespace;
      // All three become kubectl argv below. Unsafe names are dropped, not checked.
      if (!isSafeObjectName(name) || !isSafeNamespace(namespace)) continue;
      if (!isSafeNamespace(routeNamespace)) continue;
      const key = `${namespace}/${name}`;
      const parent =
        parents.get(key) ??
        ({ name, namespace, sections: new Set(), allSections: false, routes: [] } as ParentGateway);
      const section = text(ref.sectionName);
      if (section) parent.sections.add(section);
      else parent.allSections = true;
      if (!parent.routes.some((route) => route.name === object.metadata.name)) {
        parent.routes.push({
          name: object.metadata.name,
          namespace: routeNamespace,
          labels: object.metadata.labels ?? {},
        });
      }
      parents.set(key, parent);
    }
  }
  return [...parents.values()];
}

interface PolicyTarget {
  kind: string;
  name?: string;
  sectionName?: string;
  matchLabels?: Record<string, string>;
  /** A selector this module cannot evaluate (matchExpressions): may or may not match. */
  opaque?: boolean;
}

/** Every target an Envoy Gateway policy names: targetRef, targetRefs and targetSelectors. */
function policyTargets(policy: Json): PolicyTarget[] {
  const spec = record(policy.spec);
  const refs = [
    ...list(spec?.targetRefs),
    ...(record(spec?.targetRef) ? [record(spec?.targetRef)!] : []),
  ];
  const targets: PolicyTarget[] = refs.flatMap((ref) => {
    const kind = text(ref.kind);
    const name = text(ref.name);
    if (!kind || !name) return [];
    const sectionName = text(ref.sectionName);
    return [{ kind, name, ...(sectionName ? { sectionName } : {}) }];
  });
  for (const selector of list(spec?.targetSelectors)) {
    const kind = text(selector.kind);
    if (!kind) continue;
    const matchLabels = record(selector.matchLabels) as Record<string, string> | undefined;
    targets.push({
      kind,
      matchLabels: matchLabels ?? {},
      ...(Array.isArray(selector.matchExpressions) && selector.matchExpressions.length > 0
        ? { opaque: true }
        : {}),
    });
  }
  return targets;
}

function targetMatches(
  target: PolicyTarget,
  kind: string,
  name: string,
  labels: Record<string, string>,
): boolean {
  if (target.kind !== kind) return false;
  if (target.name !== undefined) return target.name === name;
  if (target.opaque) return false;
  return Object.entries(target.matchLabels ?? {}).every(([key, value]) => labels[key] === value);
}

/**
 * Whether the controller has accepted `policy` for `gatewayName`.
 *
 * Envoy Gateway reports per ANCESTOR, and one policy can be accepted on Gateway A and
 * conflicted on Gateway B, so the entries that name this Gateway decide when there are any.
 * Entries naming something else (another Gateway, or a GatewayClass for a merged-gateway
 * policy) only count when none names this one.
 *
 * A policy with no status yet is given the benefit of the doubt: doctor runs against live
 * clusters where "just applied" is normal, and the readiness gates cover the adapter's own
 * policies. `requireProgrammed` additionally refuses a policy whose `Programmed` condition
 * is reported and not True — an EnvoyPatchPolicy is Accepted=False/Programmed=False while
 * the feature is disabled, which is Envoy Gateway's default.
 */
function policyAccepted(
  policy: Json,
  gatewayName?: string,
  options: { requireProgrammed?: boolean } = {},
): boolean {
  const ancestors = list(record(policy.status)?.ancestors);
  if (ancestors.length === 0) return true;
  const naming = ancestors.filter((ancestor) => {
    const ref = record(ancestor.ancestorRef);
    return (
      gatewayName !== undefined &&
      text(ref?.name) === gatewayName &&
      (text(ref?.kind) ?? "Gateway") === "Gateway"
    );
  });
  const condition = (ancestor: Json, type: string): string | undefined =>
    text(list(ancestor.conditions).find((entry) => entry.type === type)?.status);
  return (naming.length > 0 ? naming : ancestors).some(
    (ancestor) =>
      condition(ancestor, "Accepted") === "True" &&
      (!options.requireProgrammed || (condition(ancestor, "Programmed") ?? "True") === "True"),
  );
}

const policyRef = (policy: Json, fallbackNamespace: string): string => {
  const metadata = record(policy.metadata);
  return sanitizeForTerminal(
    `${text(metadata?.namespace) ?? fallbackNamespace}/${text(metadata?.name) ?? "<unnamed>"}`,
  );
};

/** Compression codecs a BackendTrafficPolicy enables (`compressor`, and the older `compression`). */
function compressorTypes(policy: Json): string[] {
  const spec = record(policy.spec);
  return [...list(spec?.compressor), ...list(spec?.compression)].flatMap(
    (entry) => text(entry.type) ?? [],
  );
}

async function escapedSlashCheck(
  gateway: ParentGateway,
  gatewayObject: Json,
  className: string,
): Promise<CompositionPlanCheck> {
  const name = `Escaped slashes (${sanitizeForTerminal(`${gateway.namespace}/${gateway.name}`)})`;
  const gatewayLabels = (record(record(gatewayObject.metadata)?.labels) ?? {}) as Record<
    string,
    string
  >;
  const fix =
    `Have the owner of Gateway ${sanitizeForTerminal(`${gateway.namespace}/${gateway.name}`)} set ` +
    `\`path: { escapedSlashesAction: KeepUnchanged }\` on the ClientTrafficPolicy that targets ` +
    `it (or, when the GatewayClass merges gateways, an EnvoyPatchPolicy setting ` +
    `path_with_escaped_slashes_action: KEEP_UNCHANGED). Until then a request such as ` +
    `/a%2Fb is redirected to /a/b before it reaches the app.`;

  const listed = await kubectlJson([
    "get",
    "clienttrafficpolicies.gateway.envoyproxy.io",
    "-n",
    gateway.namespace,
  ]);
  if (!listed) {
    return {
      name,
      status: "warn",
      message:
        `Could not list ClientTrafficPolicies in namespace ${sanitizeForTerminal(gateway.namespace)}, ` +
        `so the escaped-slash setting the config relies on is unverified`,
      fix:
        `kubectl get clienttrafficpolicies.gateway.envoyproxy.io -n ${gateway.namespace} -o yaml ` +
        `and confirm spec.path.escapedSlashesAction is KeepUnchanged for this Gateway`,
    };
  }
  const targeting = list(listed.items)
    .filter((policy) => policyAccepted(policy, gateway.name))
    .flatMap((policy) =>
      policyTargets(policy)
        .filter((target) => targetMatches(target, "Gateway", gateway.name, gatewayLabels))
        .map((target) => ({ policy, sectionName: target.sectionName })),
    );
  const listenerNames = list(record(gatewayObject.spec)?.listeners).flatMap(
    (listener) => text(listener.name) ?? [],
  );
  const needed = gateway.allSections ? listenerNames : [...gateway.sections];
  // A policy naming a listener wins over one targeting the whole Gateway, for that listener.
  const effective = (listener: string): Json | undefined =>
    targeting.find((entry) => entry.sectionName === listener)?.policy ??
    targeting.find((entry) => entry.sectionName === undefined)?.policy;
  const keeps = (policy: Json | undefined): boolean =>
    record(record(policy?.spec)?.path)?.escapedSlashesAction === "KeepUnchanged";
  const failing = needed.filter((listener) => !keeps(effective(listener)));
  if (needed.length > 0 && failing.length === 0) {
    const policies = [
      ...new Set(needed.map((listener) => policyRef(effective(listener)!, gateway.namespace))),
    ];
    return {
      name,
      status: "pass",
      message: `ClientTrafficPolicy ${policies.join(", ")} keeps escaped slashes (KeepUnchanged)`,
    };
  }

  // Merged gateways reject a per-Gateway ClientTrafficPolicy, so their owners use an
  // EnvoyPatchPolicy instead. Its patch is free-form xDS; finding the setting is evidence,
  // not proof it reaches this listener, and the message says so. What CAN be checked is:
  //   - that it is in force. The feature is off by default in Envoy Gateway, and a policy
  //     applied while it is off sits there Accepted=False / Programmed=False forever;
  //   - that it is aimed here: at this Gateway (same namespace) or at its GatewayClass. A
  //     patch for some other team's Gateway says nothing about this one.
  // Cluster-wide first (a class-level policy lives in the controller's namespace); when that
  // is forbidden, the Gateway's own namespace is still worth reading.
  const patches =
    (await kubectlJson(["get", "envoypatchpolicies.gateway.envoyproxy.io", "-A"])) ??
    (await kubectlJson([
      "get",
      "envoypatchpolicies.gateway.envoyproxy.io",
      "-n",
      gateway.namespace,
    ]));
  const patch = list(patches?.items).find((policy) => {
    const body = JSON.stringify(policy.spec ?? {});
    if (!body.includes("path_with_escaped_slashes_action") || !body.includes("KEEP_UNCHANGED")) {
      return false;
    }
    const namespace = text(record(policy.metadata)?.namespace);
    const aimedHere = policyTargets(policy).some(
      (target) =>
        (target.kind === "Gateway" &&
          target.name === gateway.name &&
          namespace === gateway.namespace) ||
        (target.kind === "GatewayClass" && target.name === className),
    );
    return aimedHere && policyAccepted(policy, gateway.name, { requireProgrammed: true });
  });
  if (patch) {
    return {
      name,
      status: "pass",
      message:
        `EnvoyPatchPolicy ${policyRef(patch, gateway.namespace)} sets ` +
        `path_with_escaped_slashes_action: KEEP_UNCHANGED for this Gateway or its class ` +
        `(accepted; not verified per listener)`,
    };
  }
  return {
    name,
    status: "warn",
    message:
      failing.length > 0
        ? `No accepted ClientTrafficPolicy sets escapedSlashesAction: KeepUnchanged for ` +
          `listener(s) ${failing.map(sanitizeForTerminal).join(", ")}; Envoy's default redirects ` +
          `%2F paths (307) before the app sees them`
        : `Gateway reports no listeners, so the escaped-slash setting could not be checked`,
    fix,
  };
}

async function zstdCheck(
  gateway: ParentGateway,
  gatewayObject: Json,
): Promise<CompositionPlanCheck | null> {
  const gatewayRef = sanitizeForTerminal(`${gateway.namespace}/${gateway.name}`);
  const name = `Gateway compression (${gatewayRef})`;
  const gatewayLabels = (record(record(gatewayObject.metadata)?.labels) ?? {}) as Record<
    string,
    string
  >;
  const listed = await kubectlJson([
    "get",
    "backendtrafficpolicies.gateway.envoyproxy.io",
    "-n",
    gateway.namespace,
  ]);
  if (!listed) {
    return {
      name,
      status: "warn",
      message:
        `Could not list BackendTrafficPolicies in namespace ` +
        `${sanitizeForTerminal(gateway.namespace)}, so whether the Gateway compresses with ` +
        `Zstd (which stalls streamed responses) is unverified`,
      fix:
        `kubectl get backendtrafficpolicies.gateway.envoyproxy.io -n ${gateway.namespace} -o yaml ` +
        `and check spec.compressor for Zstd on policies targeting this Gateway`,
    };
  }
  const targeting = list(listed.items)
    .filter((policy) => policyAccepted(policy, gateway.name))
    .flatMap((policy) =>
      policyTargets(policy)
        .filter((target) => targetMatches(target, "Gateway", gateway.name, gatewayLabels))
        .map((target) => ({ policy, sectionName: target.sectionName })),
    );
  // Only the listeners the app's routes attach to matter: a policy scoped (sectionName) to
  // some other listener never sees this app's responses. As with ClientTrafficPolicy, a
  // listener-scoped policy replaces the Gateway-wide one for that listener.
  const listenerNames = list(record(gatewayObject.spec)?.listeners).flatMap(
    (listener) => text(listener.name) ?? [],
  );
  const needed = gateway.allSections ? listenerNames : [...gateway.sections];
  const gatewayWide = targeting.filter((entry) => entry.sectionName === undefined);
  const effective = [
    ...new Set(
      (needed.length > 0 ? needed : [undefined]).flatMap((listener) => {
        const scoped = targeting.filter(
          (entry) => listener !== undefined && entry.sectionName === listener,
        );
        return (scoped.length > 0 ? scoped : gatewayWide).map((entry) => entry.policy);
      }),
    ),
  ];
  const zstdGatewayPolicy = effective.find((policy) => compressorTypes(policy).includes("Zstd"));
  if (!zstdGatewayPolicy) {
    const codecs = [...new Set(effective.flatMap(compressorTypes))];
    return codecs.length > 0
      ? {
          name,
          status: "pass",
          // L14: codec names are read from live policy objects.
          message: `Gateway-level compression is ${codecs.map(sanitizeForTerminal).join(", ")} (no Zstd)`,
        }
      : null;
  }

  // A BackendTrafficPolicy on the route overrides the Gateway-level one for that route —
  // unless it asks to be merged with it. So a route is exposed when it has no route-level
  // policy, a merging one, or one that enables Zstd itself.
  const exposed: string[] = [];
  const routeNamespaces = [...new Set(gateway.routes.map((route) => route.namespace))];
  const routePolicies = new Map<string, Json[]>();
  for (const namespace of routeNamespaces) {
    routePolicies.set(
      namespace,
      list(
        (
          await kubectlJson([
            "get",
            "backendtrafficpolicies.gateway.envoyproxy.io",
            "-n",
            namespace,
          ])
        )?.items,
      ).filter((policy) => policyAccepted(policy, gateway.name)),
    );
  }
  for (const route of gateway.routes) {
    const own = (routePolicies.get(route.namespace) ?? []).find((policy) =>
      policyTargets(policy).some((target) =>
        targetMatches(target, "HTTPRoute", route.name, route.labels),
      ),
    );
    const overrides =
      own !== undefined &&
      record(own.spec)?.mergeType === undefined &&
      !compressorTypes(own).includes("Zstd");
    if (!overrides) exposed.push(`${route.namespace}/${route.name}`);
  }
  if (exposed.length === 0) {
    return {
      name,
      status: "pass",
      message:
        `Gateway-level Zstd (${policyRef(zstdGatewayPolicy, gateway.namespace)}) is overridden ` +
        `by a route-level BackendTrafficPolicy without Zstd`,
    };
  }
  const routes = exposed.map(sanitizeForTerminal).join(", ");
  return {
    name,
    status: "warn",
    message:
      `BackendTrafficPolicy ${policyRef(zstdGatewayPolicy, gateway.namespace)} enables Zstd for ` +
      `this Gateway and applies to ${routes}. Envoy's Zstd compressor (verified on Envoy 1.38) ` +
      `does not flush between chunks, so responses without a Content-Length (RSC payloads, ` +
      `streamed HTML, server-sent events) stall until they end for clients that accept zstd`,
    fix:
      `Remove Zstd from that policy's compressor list, or attach a BackendTrafficPolicy with ` +
      `only Brotli/Gzip to HTTPRoute ${sanitizeForTerminal(exposed[0]!)} (a route-level policy ` +
      `overrides the ` +
      `Gateway-level one)`,
  };
}

/**
 * Checks for every Envoy Gateway the plan's HTTPRoutes attach to. Returns [] when the plan
 * has no HTTPRoute, the Gateway cannot be read, or its class is not Envoy Gateway.
 */
export async function evaluateSharedGatewayPolicies(
  plan: SharedGatewayPlanSlice,
): Promise<CompositionPlanCheck[]> {
  const checks: CompositionPlanCheck[] = [];
  const objects = plan.operations.resources.objects;
  for (const gateway of parentGatewaysOf(plan)) {
    const gatewayObject = await kubectlJson([
      "get",
      "gateways.gateway.networking.k8s.io",
      gateway.name,
      "-n",
      gateway.namespace,
    ]);
    // An unreadable or missing Gateway is the route-readiness check's finding, not ours.
    if (!gatewayObject) continue;
    // Cluster-sourced, and about to be a kubectl positional argument.
    const className = text(record(gatewayObject.spec)?.gatewayClassName);
    if (!isSafeObjectName(className)) continue;
    const gatewayClass = await kubectlJson([
      "get",
      "gatewayclasses.gateway.networking.k8s.io",
      className,
    ]);
    if (text(record(gatewayClass?.spec)?.controllerName) !== ENVOY_GATEWAY_CONTROLLER) continue;

    // The escaped-slash check is for gateways whose policy the adapter does NOT render. When
    // the plan carries its own ClientTrafficPolicy for this Gateway, the readiness gate
    // already requires it to be Accepted.
    const adapterRendersPolicy = objects.some(
      (object) =>
        object.kind === "ClientTrafficPolicy" &&
        (object.metadata.namespace ?? plan.metadata.namespace) === gateway.namespace &&
        list(record(object.body?.spec)?.targetRefs).some(
          (ref) => ref.kind === "Gateway" && ref.name === gateway.name,
        ),
    );
    if (!adapterRendersPolicy) {
      checks.push(await escapedSlashCheck(gateway, gatewayObject, className));
    }
    const compression = await zstdCheck(gateway, gatewayObject);
    if (compression) checks.push(compression);
  }
  return checks;
}
