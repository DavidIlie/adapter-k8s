// src/types.ts
import type { NextAdapter, AdapterOutput } from "next";
import type { ResolveRoutesParams } from "@next/routing";
import type { MiddlewareMatcher } from "./routing-common.js";
import type { KubernetesTargetDefinition } from "./target/types.js";

// Use AdapterOutputs from the stable adapter API
// Re-exported from the BuildCompleteContext parameter type
export type AdapterOutputs = Parameters<NonNullable<NextAdapter["onBuildComplete"]>>[0]["outputs"];

// Re-export Next.js types we use throughout
export type { NextAdapter, AdapterOutput };
export type BuildCompleteContext = Parameters<NonNullable<NextAdapter["onBuildComplete"]>>[0];

// --- Adapter Config ---

/**
 * One runtime environment variable for the app containers.
 *
 * A literal string is rendered inline in the pod template. The reference forms render
 * `secretKeyRef`/`configMapKeyRef` against an object you manage, which is the preferred
 * shape for two reasons: `adapter.config.mjs` is committed, so a literal is the wrong home
 * for a credential; and the chart is emitted during `next build`, so changing a LITERAL
 * requires a rebuild while changing a referenced Secret only needs a pod restart.
 */
export type EnvValue =
  | string
  | { secret: string; key: string; optional?: boolean }
  | { configMap: string; key: string; optional?: boolean };

/** Bulk import of every key in a Secret or ConfigMap, rendered as `envFrom`. */
export type EnvFromSource =
  | { secret: string; prefix?: string; optional?: boolean }
  | { configMap: string; prefix?: string; optional?: boolean };

export interface ResourceConfig {
  cpu?: string;
  memory?: string;
  /** A Kubernetes quantity, or `false` to render no CPU limit at all. */
  cpuLimit?: string | false;
  memoryLimit?: string;
}

/**
 * An init container run to completion before a pool pod's server starts (a schema
 * migration, a database bootstrap, a config fetch).
 *
 * Deliberately a small allowlist rather than a raw Kubernetes container: the security
 * context is fixed (non-root via the pod, no privilege escalation, all capabilities
 * dropped, read-only root filesystem with a writable `/tmp`) and no volumes can be
 * mounted, because the pod it runs in holds the internal dispatch secret.
 */
export interface InitContainerConfig {
  /** DNS-1123 label, unique within the pod. */
  name: string;
  /** Plain OCI reference, e.g. `ghcr.io/org/db-init:1.2.3` or `…@sha256:<digest>`. */
  image: string;
  command?: string[];
  args?: string[];
  env?: Record<string, EnvValue>;
  envFrom?: EnvFromSource[];
  /** Defaults to 100m / 128Mi requested, 256Mi memory limit, no CPU limit. */
  resources?: ResourceConfig;
}

export interface HpaScalingPolicyConfig {
  /** Scale by a fixed pod count ("Pods") or percentage of current replicas ("Percent"). */
  type: "Pods" | "Percent";
  /** Positive integer (1–10000). */
  value: number;
  /** Period length in seconds (1–1800) over which `value` applies. */
  periodSeconds: number;
}

export interface HpaScalingRulesConfig {
  /** Seconds the HPA looks back before acting (0–3600). */
  stabilizationWindowSeconds?: number;
  /** Strategy when multiple policies are present ("Max" | "Min" | "Disabled"). */
  selectPolicy?: "Max" | "Min" | "Disabled";
  /** Scaling rate policies. */
  policies?: HpaScalingPolicyConfig[];
}

export interface ScalingBehaviorConfig {
  scaleUp?: HpaScalingRulesConfig;
  scaleDown?: HpaScalingRulesConfig;
}

export interface PoolConfig {
  /**
   * Output type name (`appPages`, `appRoutes`, `pages`, `pagesApi`) or a glob over the
   * build-time route template pathname. Full Next.js dynamic segments (`[slug]`,
   * `[...slug]`, `[[...slug]]`) are literal template names, not minimatch character classes.
   * The same is true when an interception marker is glued to the segment, such as
   * `(.)[slug]`, `(..)[...slug]`, or `(...)[[...slug]]`.
   */
  routes: string[];
  scaling?: {
    min: number;
    max: number;
    targetCPU: number;
    /** Optional average memory utilization % of requested memory (1–10000). */
    targetMemory?: number;
    /** Optional HPA `spec.behavior` overrides; defaults pace scale-down and allow responsive scale-up. */
    behavior?: ScalingBehaviorConfig;
  };
  /**
   * Container requests (`cpu`, `memory`) and limits (`cpuLimit`, `memoryLimit`).
   *
   * `cpuLimit: false` renders NO CPU limit. A CPU limit is enforced by CFS quota: a pod
   * that needs a burst (the first server render after boot compiles and loads route
   * modules) is throttled for the rest of each 100ms period even when the node is idle,
   * which shows up as slow first requests and failed probes rather than as CPU pressure.
   * The request still reserves capacity and still drives the HPA's CPU target. There is no
   * `memoryLimit: false`: memory cannot be throttled, so an unlimited container is evicted
   * or takes its node down instead.
   */
  resources?: ResourceConfig;
  /** Pool time-to-response-headers budget in seconds. Streaming is unbounded after headers. */
  timeout?: number;
  /** Merged OVER the top-level `env`, so a pool can override a shared default. */
  env?: Record<string, EnvValue>;
  /** Appended AFTER the top-level `envFrom`; later sources win, per Kubernetes. */
  envFrom?: EnvFromSource[];
}

export interface HostConfig {
  hostname: string;
  tls: {
    enabled: boolean;
    managedCert?: boolean;
  };
}

export interface GKEProviderConfig {
  cdn?: {
    enabled: boolean;
    bucket: string;
    origin?: string;
    cacheMode?: "USE_ORIGIN_HEADERS";
    /** Override for the CDN cache-key header set; defaults to the Next.js Vary + dispatch headers. */
    cacheKeyHeaders?: string[];
    /** Invalidate the outgoing build's Cloud CDN entries after a successful cutover/rollback. Default true. */
    invalidateOnDeploy?: boolean;
  };
  gateway?: {
    type: "gateway-api" | "ingress";
    className: string;
    hosts: HostConfig[];
  };
  serviceExtensions?: {
    routeExtension?: { timeout?: number };
  };
}

/**
 * Pool layout: either a named map of route-to-pool definitions, or `"single"` to run every
 * output type (`appPages`, `appRoutes`, `pages`, `pagesApi`) in one `"app"` pool so all routes
 * share one CPU budget with no cross-pool proxy hop.
 */
export type PoolsConfig = "single" | Record<string, PoolConfig>;

export interface K8sAdapterConfig {
  pools: PoolsConfig;
  /** Pool that hosts the stable portable origin. Defaults to the first declared pool. */
  defaultPool?: string;
  /**
   * Runtime environment for every app container. `.env` files are deliberately never staged
   * into an image (they can hold secrets and would be baked into pushed layers), so this is
   * the supported way to give a deployed app its environment.
   *
   * Precedence at runtime matches Next: the pool server calls `loadEnvConfig`, which does NOT
   * overwrite an already-set variable, so anything set here wins over a `.env` file.
   *
   * NOT for `NEXT_PUBLIC_*`. Those are inlined into client bundles at BUILD time; setting one
   * here produces a variable the browser never sees. Validation rejects them for that reason.
   */
  env?: Record<string, EnvValue>;
  /** Bulk `envFrom` sources for every app container. Individual `env` entries win over these. */
  envFrom?: EnvFromSource[];
  cache?: {
    enabled: boolean;
    provider?: "valkey" | "redis";
    /**
     * Bring-your-own connection URL (`redis://` or `rediss://`). When set, the adapter
     * provisions no managed cache and injects this URL into the pods.
     */
    url?: string;
    /** AUTH string for the connection (typically sourced from a secret at deploy time). */
    password?: string;
    /**
     * PEM-encoded CA certificate (or bundle) for verifying a TLS (`rediss://`) cache server
     * signed by a private CA. Mirrors `cache.password`: read from the build environment or a
     * file (`process.env.VALKEY_CA_CERT`, `readFileSync(..., "utf8")`, or `{ file: "..." }`),
     * never hardcoded literally in committed config. Rendered into the `ca` key of
     * `<release>-valkey` and injected into pool pods as `VALKEY_CA_CERT`.
     */
    ca?: string | { file: string };
    /**
     * Name of an operator-managed Kubernetes Secret in the release namespace holding the
     * Valkey connection keys (`url` required; `auth` and `ca` optional). When set, the adapter
     * skips managed cache provisioning, omits `templates/valkey-secret.yaml` (and omits the
     * Valkey `ExternalSecret` under `emit --secrets external`), and wires pool pods'
     * `VALKEY_URL`, `VALKEY_AUTH`, and `VALKEY_CA_CERT` directly to this Secret instead.
     *
     * Mutually exclusive with `url`, `password`, `ca`, and `memorystore`.
     */
    existingSecret?: string;
    /**
     * Managed Memorystore-for-Valkey provisioning, used when `url` is absent (GKE default).
     * The instance's discovery endpoint + AUTH are injected into the pods as `VALKEY_URL` /
     * `VALKEY_AUTH`. This shape firms up alongside the provisioning step.
     */
    memorystore?: {
      region?: string;
      sizeGb?: number;
      tier?: "BASIC" | "STANDARD_HA";
      /**
       * Redis AUTH + in-transit encryption (SERVER_AUTHENTICATION) on the managed instance.
       * The pods connect over `rediss://` with the instance AUTH string and server CA injected
       * as `VALKEY_AUTH` / `VALKEY_CA_CERT`.
       *
       * S8: DEFAULTS TO ON (leave unset). Memorystore's own defaults are authEnabled=false and
       * transitEncryption=disabled, and the chart's NetworkPolicies govern Ingress only — so a
       * plaintext instance is readable and WRITABLE by any workload with VPC reachability,
       * which means reading every cached page and injecting content into the production site by
       * overwriting cached HTML/RSC.
       *
       * AUTH is CREATION-ONLY, so the three states differ:
       *  - unset (recommended): create new instances with AUTH; a pre-existing instance without
       *    it is reused with a loud per-deploy warning rather than a forced cache wipe.
       *  - `true`: require it — refuse to reuse an instance that lacks it.
       *  - `false`: explicit opt-out, warned about on every deploy.
       */
      auth?: boolean;
    };
  };
  /** Serve build assets through a Go sidecar after middleware. Its byte cache is per pod/build. */
  middleCache?: { enabled: boolean };
  /**
   * Compress responses with Envoy outside Node. Enabled by default on every target.
   * `resources` tunes the per-pool Envoy sidecar's requests and limits (`cpu`, `memory`,
   * `cpuLimit` or `false`, `memoryLimit`; defaults to `100m`/`64Mi` requested, `1`/`128Mi` limits).
   */
  compression?: {
    enabled?: boolean;
    resources?: ResourceConfig;
  };
  /** Keep one previous build routable for old tabs. Disabled by default. */
  retention?: { enabled: boolean; gracePeriodSeconds?: number };
  /**
   * Opt-in support for features that Next.js itself still marks experimental. Nothing here is
   * enabled by default, and each flag may change or be removed with the upstream feature.
   */
  experimental?: {
    /**
     * Run `route.go` handlers and `proxy.go` middleware (Next.js `experimental.goRoutes`,
     * Next >= 16.5.1). Defaults to `false`, which refuses a build that contains either.
     *
     * When enabled, pools that own Go routes supervise the build's shared Go routes executable
     * (either inside the Node pool server or as a zero-Node distroless `go-front` pool when
     * an ext_proc routing tier and a sibling Node fallback pool are present), and when `proxy.go`
     * is present both the ext_proc routing tier and pool Phase 1 supervise the Go proxy
     * executable fail-closed. Next.js does not cross-compile Go executables, so `next build` must
     * run on a Linux host or container whose architecture matches `ADAPTER_K8S_TARGET_PLATFORM`.
     */
    goRoutes?: boolean;
  };
  /**
   * Trust an incoming `x-forwarded-host` header from an outer proxy or CDN in front of the
   * cluster's ingress. Defaults to `false`.
   *
   * By default, the adapter owns the forwarding-host trust boundary (matching Vercel's edge
   * semantics): the pool derives the public host from its validated `Host` header and replaces
   * any client-supplied `x-forwarded-host` with it. The routing service never mutates
   * `X-Forwarded-*` (GKE traffic callouts cannot); when it must convey a different host it uses
   * the internal, proof-covered `x-adapter-k8s-forwarded-host` header. Neither GXLB nor Envoy Gateway sets or strips
   * `x-forwarded-host` by default, so leaving client-supplied values intact would let a client
   * trigger Server Action CSRF mismatches or steer same-origin redirect comparisons.
   *
   * Enable ONLY when a trusted proxy/CDN in front of your Gateway/load balancer rewrites `Host`
   * to an internal origin hostname and unconditionally overwrites `x-forwarded-host` with the
   * public host. Even when enabled, malformed values are rejected and fall back to `Host`.
   */
  trustForwardedHost?: boolean;
  containerStrategy?: "traced-assets" | "shared-image";
  /**
   * Container base-image and OS-package controls for emitted Dockerfiles.
   *
   * By default the adapter emits `FROM node:24-slim`. Use this block to add extra Debian
   * packages, pin or customize the base image, or override OCI image repository names.
   */
  image?: {
    /**
     * Base image for emitted Node.js containers (default `node:24-slim`). Accepts a tag
     * and/or `@sha256:<64 hex>` digest (e.g. `node:24-trixie-slim@sha256:…`). When set,
     * takes precedence over `ADAPTER_K8S_NODE_BASE_DIGEST`.
     */
    baseImage?: string;
    /**
     * Additional Debian packages installed via `apt-get install --no-install-recommends` in
     * a cached Dockerfile layer before `COPY`. Merged with any auto-detected packages.
     */
    systemPackages?: string[];
    /**
     * Repository prefix appended to `containerRegistry` for emitted pool, shared, and routing
     * images. Defaults to the release name (`<release>` for `shared-image`, `<release>-<pool>`
     * for `traced-assets` pools, and `<release>-routing-service` for the routing tier) so
     * multiple apps sharing one registry do not share packages/repositories.
     *
     * Override explicitly (e.g. `"my-app"`, `"apps/my-app"`, or `"nextjs-app"` during migration).
     */
    repositoryPrefix?: string;
    /**
     * Optional explicit repository name for the routing-service image (overrides the default
     * `<repositoryPrefix>-routing-service`). Useful when migrating an existing release whose
     * registry package policies are bound to the legacy `"routing-service"` name.
     */
    routingServiceRepository?: string;
  };
  /**
   * Names of `kubernetes.io/dockerconfigjson` Secrets (e.g. `docker-regcred`) in the app
   * namespace, rendered as `imagePullSecrets` on EVERY pod the chart creates — pool
   * Deployments, the routing-service Deployment, and the traffic-extension registration Job.
   * Required when the registry is private and the nodes carry no machine-level credentials
   * (a private ghcr.io image on stock Talos/k3s nodes is ImagePullBackOff on every pod
   * without this). The adapter never creates the Secret — deliver it via your secrets flow
   * (kubectl create secret docker-registry, ExternalSecrets, SealedSecrets) into the target
   * namespace before the first deploy/sync.
   *
   * Kept top-level so the key matches the Kubernetes pod-spec field verbatim and rendered
   * YAML stays directly greppable from config.
   */
  imagePullSecrets?: string[];
  /**
   * Annotations for the POD TEMPLATE of every pool and routing-service pod (a scrape
   * annotation, a mesh sidecar-injection hint). Keys under `adapter-k8s.dev/` are reserved.
   * These are pod annotations: tools that read the Deployment's own metadata (Reloader,
   * for example) do not see them.
   */
  podAnnotations?: Record<string, string>;
  /**
   * Extra labels for the pod template of every pool and routing-service pod. Never added
   * to a selector. The keys the adapter selects on (`app.kubernetes.io/name`, `component`,
   * `version`, `instance`, `managed-by`, `adapter-k8s.dev/*`, `pod-template-hash`) are
   * rejected: overriding one detaches the pods from the Service that routes to them.
   */
  podLabels?: Record<string, string>;
  /**
   * `runtimeClassName` for every pool and routing-service pod, e.g. `"gvisor"` to sandbox
   * a semi-trusted app. The RuntimeClass must already exist in the cluster.
   */
  runtimeClassName?: string;
  /** Init containers added to every POOL pod (not the routing service). */
  initContainers?: InitContainerConfig[];
  /**
   * Pod-termination and rollout timings for every Deployment the chart renders (pools and
   * the routing service). Each key is optional and overrides the target's default.
   *
   * Defaults follow what sits in front of the pods:
   *  - a GKE load balancer (container-native NEGs): `preStopDrainSeconds: 120`,
   *    `terminationGracePeriodSeconds: 210`, `minReadySeconds: 30` — Google's own drain
   *    guidance;
   *  - an in-cluster proxy that follows EndpointSlices (Envoy Gateway, ingress-nginx, a
   *    mesh, a manual exposure): `15` / `105` / `10`.
   *
   * The adapter cannot detect a cloud load balancer that targets pod IPs directly (AWS
   * ALB/NLB in IP target mode, Azure AGIC). Those deregister as slowly as GKE's NEGs, so
   * set `preStopDrainSeconds` to their deregistration delay or terminating pods return
   * 502/503.
   *
   * A target is treated as GKE when its cluster is `gkeCluster()`, its exposure selects a
   * GKE health-check policy, or its routing registers a GCP traffic extension. Set the
   * keys explicitly when that guess is wrong for your data plane (for example Envoy Gateway
   * running inside a GKE cluster).
   */
  rollout?: {
    /**
     * Seconds a Terminating pod keeps serving before SIGTERM (the `preStop` sleep). Size
     * it to how long your load balancer keeps routing to a pod after it is marked
     * Terminating. 0 to 120.
     */
    preStopDrainSeconds?: number;
    /**
     * The kubelet's ceiling on the whole termination. Must leave at least 30 seconds after
     * `preStopDrainSeconds`; defaults to `preStopDrainSeconds + 90`. Up to 900.
     */
    terminationGracePeriodSeconds?: number;
    /** Seconds a new pod must stay Ready before a rollout counts it as available. 0 to 300. */
    minReadySeconds?: number;
  };
  /** ext_proc routing service (the middleware tier) tuning. */
  routingService?: {
    /** Same shape as a pool's `resources`, including `cpuLimit: false`. */
    resources?: ResourceConfig;
    scaling?: {
      min?: number;
      max?: number;
      targetCPU?: number;
      /** Optional average memory utilization % of requested memory (1–10000). */
      targetMemory?: number;
      /** Optional HPA `spec.behavior` overrides. */
      behavior?: ScalingBehaviorConfig;
    };
    /** Per-request handler budget in ms (< the 5s ext_proc deadline). Default 4000. */
    requestTimeoutMs?: number;
    /**
     * Callout-failure policy. "auto" (default) = fail-closed when the app has
     * middleware (never bypass auth), fail-open otherwise. "open"/"closed" force it.
     */
    failureMode?: "auto" | "open" | "closed";
  };
  /**
   * Static NetworkPolicy source ranges, for pipelines with no cluster to ask.
   *
   * Imperative `deploy` DISCOVERS these at deploy time (gcloud on GKE, the Kubernetes API
   * elsewhere) and never needs this block. `adapter-k8s emit` cannot: it renders with no
   * cluster contact at all, so the CIDRs must be config-supplied (GitOps PR1 — see
   * plans/gitops-deployment-strategies.md §4.2, deploy inventory A4 "replaced"). Both keys
   * also flow into build-metadata.json, and deploy prefers them over live discovery the
   * same way `provider.generic.nodeCidrs` already works — which this block supersedes
   * (that key still maps in when this one is absent).
   *
   * The same staleness trade as provider.generic.nodeCidrs applies: a static range does
   * not follow node autoscale. Give the enclosing subnet range(s), not per-node addresses.
   */
  networkPolicy?: {
    /** Cluster pod range(s) for the broad (non-strict) posture's pod-isolation denylist. */
    podCidrs?: string[];
    /** Node/subnet range(s) the strict posture admits for kubelet probes (S22). */
    nodeCidrs?: string[];
  };
  /**
   * Pod topology scheduling options.
   */
  topology?: {
    /**
     * Spread pool and routing-service pods across `topology.kubernetes.io/zone` in addition to
     * `kubernetes.io/hostname`. Defaults to `true` on GKE targets (where every node carries zone
     * labels) and `false` on generic/portable targets: kube-scheduler's `PodTopologySpread`
     * scoring ignores every node lacking *any* constraint's topologyKey, so emitting a zone
     * constraint on unlabeled clusters (k3d, kind, most bare metal) would silently disable
     * hostname spread (N65). Set `true` on multi-AZ EKS/AKS/labeled bare-metal clusters.
     */
    zoneSpread?: boolean;
  };
  /** Build-time Kubernetes composition. Legacy `provider` blocks are translated into this. */
  target?: KubernetesTargetDefinition;
  /**
   * @deprecated Use `target: defineTarget(...)`. Legacy provider blocks remain readable
   * through the 0.x release line and will be removed in 1.0. New adapters must use target
   * components instead of extending this union.
   */
  provider?: { gke: GKEProviderConfig } | { generic: GenericProviderConfig };
}

/**
 * Any conformant Kubernetes cluster — K3s, kind, on-prem, or a managed cluster whose cloud
 * integrations you would rather not use. The ext_proc callout is hosted by an in-cluster Envoy
 * (Envoy Gateway) rather than a cloud load balancer, which is what makes this portable: no
 * cloud IAM, no managed CDN, no provider CRDs.
 */
export interface GenericProviderConfig {
  gateway?: {
    /**
     * GatewayClass to attach to. Defaults to `eg` (Envoy Gateway). It must be a class whose
     * controller is Envoy-based — the routing tier is an ext_proc server, and
     * `EnvoyExtensionPolicy` is an Envoy Gateway API. A non-Envoy class will program the
     * Gateway and then silently never call the routing service.
     */
    className?: string;
    hosts: HostConfig[];
    /**
     * Secret holding the TLS cert/key for the HTTPS listener (cert-manager, or one you
     * create). Without it only an HTTP listener is emitted — see renderGenericGateway for why
     * a certificate-less HTTPS listener is worse than none.
     */
    tlsSecretName?: string;
  };
  /**
   * Namespace where the Gateway controller runs its PROXY pods — the source the emitted
   * NetworkPolicy admits to the routing tier's ext_proc port. Defaults to Envoy Gateway's
   * `envoy-gateway-system`. Note this is the proxies' namespace, not the app's.
   */
  gatewayNamespace?: string;
  /**
   * Ingress ranges the kubelet probes arrive from, for the strict NetworkPolicy posture.
   *
   * WHEN TO SET THIS: leave it unset on a fixed-size cluster and deploy discovers the node
   * addresses itself. Set it if nodes come and go — autoscaling, replacement, or a rolling node
   * upgrade — because discovery snapshots the addresses that exist AT DEPLOY TIME. A node added
   * afterwards is not in the allowlist, so its kubelet cannot reach the pods it hosts and they
   * never become ready. That fails safe rather than open, but it is still an outage on the pods
   * scheduled there.
   *
   * Give the range your nodes draw addresses from (e.g. `["10.0.0.0/16"]`) — usually the node
   * subnet. Wider than per-node addresses by definition, so anything else in that range can also
   * reach the dataplane ports; scope it as tightly as your node addressing allows.
   */
  nodeCidrs?: string[];
}

/**
 * The GKE block when this config targets GKE, else undefined.
 *
 * `provider` is a one-key union, so every pre-existing site that reached for `.gke`
 * unconditionally is now a place that must decide what a non-GKE config means. Most of them
 * are GKE-only features (Cloud CDN, certmap, traffic extensions) and correctly no-op; making
 * that explicit at each site is the point of the union.
 */
export function gkeConfigOf(config: K8sAdapterConfig): GKEProviderConfig | undefined {
  return config.provider && "gke" in config.provider ? config.provider.gke : undefined;
}

/**
 * Gateway hosts for whichever provider is configured. The hosts are where the app is served,
 * so anything deriving public URLs (Server Action allowed origins, DNS/TLS checks) wants this
 * rather than a provider-specific path.
 */
export function providerGatewayHosts(config: K8sAdapterConfig): HostConfig[] {
  if (config.target) return [...config.target.exposure.hosts];
  if (config.provider && "gke" in config.provider) {
    return config.provider.gke?.gateway?.hosts ?? [];
  }
  return config.provider?.generic?.gateway?.hosts ?? [];
}

/** The generic block when this config targets a plain Kubernetes cluster, else undefined. */
export function genericConfigOf(config: K8sAdapterConfig): GenericProviderConfig | undefined {
  return config.provider && "generic" in config.provider ? config.provider.generic : undefined;
}

// --- Internal Types ---

export interface PoolDefinition {
  name: string;
  outputs: Array<
    | AdapterOutput["APP_PAGE"]
    | AdapterOutput["APP_ROUTE"]
    | AdapterOutput["PAGES"]
    | AdapterOutput["PAGES_API"]
  >;
  config: PoolConfig;
}

// The route graph shape passed to resolveRoutes — matches ctx.routing from onBuildComplete
export type RouteGraph = ResolveRoutesParams["routes"] & {
  shouldNormalizeNextData: boolean;
  rsc: BuildCompleteContext["routing"]["rsc"];
};

export interface RoutingManifest {
  routeGraph: RouteGraph;
  pathnames: string[];
  i18n: BuildCompleteContext["config"]["i18n"] | null;
  buildId: string;
  /** ISO timestamp of when this manifest was generated (build time). */
  builtAt: string;
  basePath: string;
  /** Project-relative Next build directory. Absent only on retained pre-contract manifests. */
  distDir?: string;
  trailingSlash?: boolean;
  /** False only when the app set `logging: false`; absent preserves legacy request logging. */
  requestLogging?: false;
  /** True only when the operator explicitly opted into an upstream proxy setting `x-forwarded-host`. */
  trustForwardedHost?: true;
  middleware: {
    filePath: string;
    runtime?: "nodejs" | "edge" | "go";
    /**
     * `runtime: "go"` only: the compiled `proxy.go` executable, relative to the app directory
     * inside the container. Both tiers spawn it instead of importing `filePath`.
     */
    executablePath?: string;
    /** Compiled `config.matcher` — middleware only runs on matching requests. */
    matchers?: MiddlewareMatcher[];
  } | null;
  poolAssignments: Record<string, string>;
  /**
   * Default catch-all pool for unmatched paths, static files, and error documents.
   * Prefers the first non-Go-only pool so Go-only distroless pools do not receive
   * unmatched `/404`, `/500`, or Node-only traffic when listed first.
   */
  defaultPool?: string;
  /** Next route execution limits and pool response-head limits, in milliseconds. */
  routeExecutionTimeouts?: Record<string, number>;
  poolResponseHeadTimeouts?: Record<string, number>;
  pprRoutes: Record<
    string,
    {
      postponedState: string;
      fallbackFilePath: string;
      /** Headers Next requires on the internal resume invocation (currently `next-resume: 1`). */
      chainHeaders?: Record<string, string>;
      /** Headers/status generated with the shell and sent on the combined client response. */
      initialHeaders?: Record<string, string | string[]>;
      initialStatus?: number;
      /**
       * Cache tags baked into the prerendered shell (from the build's
       * `fallback.initialHeaders['x-next-cache-tags']`). The pool checks these against the
       * shared Valkey tag manifest: if any has been revalidated since this build deployed, it
       * does a fresh blocking render instead of resuming the stale shell.
       */
      tags?: string[];
      /** Shell revalidate/expire (seconds) from the build; reserved for shell seeding. */
      revalidate?: number;
      expire?: number;
      /** Params that PARTITION the platform cache key (build's config.allowQuery);
       * never-enumerable params are excluded. Feeds dispatch's seen-key registry. */
      allowQuery?: string[];
    }
  >;
  /**
   * PPR-capable route TEMPLATES (`renderingMode: PARTIALLY_STATIC`) whose build emitted NO
   * fallback shell (`fallback: null`), keyed by template pathname. Disjoint from `pprRoutes`,
   * which carries only the shell-BEARING templates.
   *
   * `rootParams` is the prerender manifest's `fallbackRootParams` — the ROOT params still
   * unresolved when the build declined to emit the shell. The two flavours must be handled
   * OPPOSITELY (see dispatch.ts minimalMode):
   *   - non-empty (`/[lang]/posts/[id]`): upstream keeps unknown root branches blocking and
   *     renders a runtime shell per root-param value, so the pool must run the route NON-minimal
   *     and let Next own that shell lifecycle.
   *   - empty (`/without-io/[slug]` with no Suspense boundary above the params access): the
   *     shell was unemittable for a reason that makes upstream do a plain dynamic render, so the
   *     pool must keep the route MINIMAL. Running it non-minimal makes Next resume a fallback
   *     shell that upstream deliberately does not resume (app-dir/fallback-shells).
   * Membership of EITHER flavour also marks the route as PPR, which keeps it out of the
   * emulated-SSG non-minimal flip (dispatch.ts N13).
   *
   * A route with no unresolved root params stays minimal. If that render postpones, the pool
   * observes the live cache entry through Next's `onCacheEntryV2` callback and completes the
   * response through the generated entrypoint's canonical `POST` resume contract. The runtime
   * result is the discriminator: the build-time `.rsc` sibling state also appears on routes that
   * must not resume, so it cannot select this behavior safely.
   */
  pprCapableRoutes?: Record<string, { rootParams: string[]; allowQuery?: string[] }>;
  nextVersion: string;
}

export interface PoolManifest {
  buildId: string;
  poolName: string;
  outputs: Record<
    string,
    {
      id: string;
      /** Entrypoint module; for a `runtime: "go"` output, the shared Go executable. */
      filePath: string;
      pathname: string;
      type: string;
      /** `"go"` outputs are never imported: the pool proxies them to the Go child process. */
      runtime?: string;
      /**
       * Next 16.5 response-cache owner (`routeModule.cacheOwner`) for Node App Router outputs,
       * computed at build time from the output's `sourcePage` so the pool can derive
       * route-cache keys without importing the page module.
       */
      cacheOwner?: { kind: string; sourceRoute: string };
    }
  >;
  /**
   * Project-relative path of the one executable serving every `runtime: "go"` output of this
   * pool (Next compiles all `route.go` handlers of a build into a single program). Present only
   * when the pool owns at least one Go route; the pool then supervises it as a child process.
   */
  goRoutesExecutable?: string;
}

export interface StaticAssetEntry {
  pathname: string;
  filePath: string;
  cacheControl: string;
  headers?: Record<string, string | string[]>;
  status?: number;
  ppr?: boolean;
  /** Seconds until the prerender is stale (ISR). false/absent = static forever. */
  revalidate?: number | false;
  /**
   * True for prerender outputs (pages/route payloads seeded at build). These are
   * never served from the manifest file: Next's incremental cache owns staleness,
   * draft mode, and revalidatePath/Tag — including for revalidate:false entries.
   */
  prerender?: boolean;
  /**
   * A file of a static export (`output: "export"`). An export has no render path — `next start`
   * refuses to serve one; any static host does — so every such file is served like a static
   * host serves it, byte ranges included. Its copies of public/ files are listed as `out/<file>`
   * (the export entry wins the pathname dedup), which the public/ origin check cannot recognise.
   */
  staticExport?: true;
}
