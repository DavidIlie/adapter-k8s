# Configuration reference

Everything `createK8sAdapter` accepts, and the environment variables that shape a build or deploy. Target composition (`target: defineTarget(...)`) has its own page: [docs/targets.md](./targets.md).

## Pool decomposition

Split routes across independently scaling groups, or pass `pools: "single"` to run every output type (`appPages`, `appRoutes`, `pages`, `pagesApi`) in one `"app"` pool:

```js
// Single-pool preset (recommended when your total CPU budget is small):
pools: "single",

// Or split into independently scaling pools:
pools: {
  ssr:   { routes: ["appPages"], scaling: { min: 2, max: 20, targetCPU: 70 } },
  api:   { routes: ["appRoutes", "pagesApi"], scaling: { min: 2, max: 10, targetCPU: 60 } },
  heavy: { routes: ["/api/generate-report", "/api/export/*"], scaling: { min: 1, max: 5, targetCPU: 50 } },
},
```

Routes match by output type (`appPages`, `appRoutes`, `pages`, `pagesApi`) or a glob over the build-time route template pathname, first-match-wins in config order. Next.js dynamic segments are literal: `/blog/[slug]` selects that template and `/[locale]/lab/**` selects templates below it. Dynamic segments glued to interception markers are literal too, including `(.)[user]`, `(..)[...slug]`, `(...)[[...slug]]`, and `(..)(..)[slug]`. Ordinary glob syntax remains available outside these Next-specific segment forms, such as `/api/v[12]/**`.

Per-pool options beyond `routes` and `scaling`:

- `resources` — container requests/limits (`cpu`, `memory`, `cpuLimit`, `memoryLimit`). Defaults: `250m` / `256Mi` requested, `1` / `512Mi` limits. See [CPU limits](#cpu-limits) for `cpuLimit: false`.
- `timeout` — pool time-to-response-headers budget in seconds. Streaming is unbounded after headers.
- `env` / `envFrom` — merged over/appended after the top-level maps (see below).

### Scaling, HPA behavior, and topology spread

Both pool HPAs (`pools.<name>.scaling`) and the routing-service HPA (`routingService.scaling`) accept:

- `min` / `max` / `targetCPU` — replica bounds and average CPU utilization percentage (relative to requested CPU).
- `targetMemory` _(optional)_ — average memory utilization percentage (relative to requested memory, `1–10000`). When set, adds a `memory` `Resource` metric alongside `cpu` so memory-bound SSR or image-optimization workloads autoscale on RAM as well as CPU. Note that Node.js V8 heaps are rarely returned to the OS after a spike, so a memory-utilization HPA can ratchet upward without a steady-state ceiling; size `resources.memory` and `max` accordingly.
- `behavior` _(optional)_ — overrides for `autoscaling/v2` `spec.behavior` (`scaleUp` and `scaleDown`, each accepting `stabilizationWindowSeconds`, `selectPolicy`, and `policies`).

When `behavior` is omitted, every HPA emits safe defaults that keep Kubernetes's upstream scale-up rate (`15s` periods) while pacing scale-down to avoid thrashing across slow-draining backends:

```yaml
behavior:
  scaleDown:
    stabilizationWindowSeconds: 300
    policies:
      - type: Percent
        value: 25
        periodSeconds: 60
  scaleUp:
    stabilizationWindowSeconds: 0
    selectPolicy: Max
    policies:
      - type: Percent
        value: 100
        periodSeconds: 15
      - type: Pods
        value: 4
        periodSeconds: 15
```

Every pool Deployment and the routing-service Deployment emit a soft (`whenUnsatisfiable: ScheduleAnyway`, `maxSkew: 1`) `kubernetes.io/hostname` spread constraint.

Zone-level spread (`topology.kubernetes.io/zone`, also soft `ScheduleAnyway` with `maxSkew: 1`, placed ahead of hostname spread) defaults to **enabled on GKE targets** (where every node carries zone labels) and **off on generic/portable targets**. Kubernetes's `PodTopologySpread` scorer ignores any node missing _any_ declared constraint key, so emitting a zone constraint on clusters without zone labels (k3d, kind, most bare metal) would silently disable hostname spread as well. On multi-AZ EKS, AKS, or zone-labeled bare-metal clusters, opt in explicitly:

```js
topology: {
  zoneSpread: true, // defaults to true on GKE, false on generic/portable targets
},
```

`defaultPool` names the pool that hosts the stable portable origin; it defaults to the first declared pool (`"app"` when `pools: "single"` is used).

### Single pool vs. multi-pool (CPU sharing vs. isolation)

Splitting routes into multiple pools gives each group independent HPA scaling and blast-radius isolation, but each pool gets its own pod, sidecar, memory floor, and CFS CPU quota — and requests that land on a non-owning pool pay a cross-pool proxy hop. On a constrained cluster CPU budget, slicing one budget across several pools starves CPU-heavy pools while idle pools sit on unused quota.

Measured on a 2-core total application budget (4-core node, mixed CPU + cache + static HTTP profile):

| Layout (2 cores total app budget)         | 10 req/s p95                             | 25 req/s p95                                    | 25 req/s errors              | App CPU-ms/req | Peak app memory |
| ----------------------------------------- | ---------------------------------------- | ----------------------------------------------- | ---------------------------- | -------------- | --------------- |
| 4 pools (`400m` pool + `100m` Envoy each) | 518–541 ms (heavy pool 57–60% throttled) | 10,000 ms timeout (heavy pool 78–87% throttled) | ~10% failed, 172–291 dropped | 61–78 ms       | ~410–470 MiB    |
| 1 pool (`1900m` pool + `100m` Envoy)      | 243 ms (0% throttled)                    | 651 ms (0% throttled)                           | 0 failed                     | 47–52 ms       | 145–172 MiB     |
| `next start` / standalone (2000m)         | 160 ms (0% throttled)                    | 178 ms (0.2% throttled)                         | 0 failed                     | 48–51 ms       | 199–211 MiB     |

Start with `pools: "single"` (or one named pool) when your cluster budget is tight. Split into multiple pools once you can give each pool independent CPU headroom (`>= 1` core limit, or `cpuLimit: false`). At build time, the adapter emits a warning whenever a multi-pool config caps any pool below a `1` core CPU limit.

## Next.js compatibility testing

Set `ADAPTER_K8S_ALLOW_UNSUPPORTED_NEXT=1` to turn the adapter's Next.js version-guard
errors into warnings. Only the exact value `1` enables the override. The warning retains
why the version was rejected; compatibility is still unverified, and other build/runtime
validation remains active. This also overrides the minimum-version check.

Set it in the environment running `next build` and in the pool containers when testing
unsupported artifacts. A build-time override is not persisted into the artifact. For
containers, use `env: { ADAPTER_K8S_ALLOW_UNSUPPORTED_NEXT: "1" }` in the adapter config.
Without the variable, the default version policy applies again. This override does not
change npm's peer dependency constraints.

Next.js 16.5+ experimental Go handlers (`experimental.goRoutes`: `route.go` and `proxy.go`)
are rejected at build time by default so builds never silently ship unrunnable native binaries.
Both can be enabled; see [Go route handlers and proxy](#go-route-handlers-experimental).

## Go route handlers (experimental)

```js
experimental: {
  goRoutes: true,
}
```

Runs Next.js `route.go` handlers and `proxy.go` middleware (Next.js `experimental.goRoutes`,
16.5.1 or newer). Off by default. The Next.js feature is experimental and so is this support.

Next.js compiles every `route.go` in the app into one static executable, and `proxy.go` into a
separate static executable. Each pool that owns a Go route starts the route executable as a child
process on a loopback port and forwards those routes to it. When `proxy.go` is present, both
the Envoy `ext_proc` routing service and pool Phase 1 supervise the proxy executable as a
child process, failing closed (500, and not ready) whenever it is not serving. Routing,
rewrites, middleware/proxy and pool assignment run first, exactly as for a `route.ts` handler;
the handler receives the rewrite destination URL (including any `basePath`), the middleware's
request headers and the route's `maxDuration` budget. Go handler output goes to the pod log.

- **Zero-Node distroless Go-only pools.** When `experimental.goRoutes` is enabled with per-pool
  images (`containerStrategy: "traced-assets"`), an active `ext_proc` routing tier (Envoy Gateway
  or GKE traffic extension), and at least one sibling Node pool to serve as fallback, any pool
  whose outputs are exclusively `route.go` handlers is promoted to a zero-Node
  `gcr.io/distroless/static-debian12:nonroot` image fronted by the verifying `go-front` shim.
  Go-only pods verify the edge's `x-internal-dispatch-proof` HMAC and proxy untrusted or
  body-capable middleware requests to the sibling Node fallback pool. If an app has no sibling
  Node pool, all pools stay on the Node pool image so mutating requests under middleware,
  `/_not-found`, and `retention-cleanup` continue to work.
- **Retention and middle-cache exclusions.** Go-only distroless pods do not run Node, do not
  mount the retention index or `next-cache`, and do not attach the `middle-cache` sidecar. They
  carry the pod label `app.kubernetes.io/runtime: "go"` so cutover diagnostics and retention
  propagation skip `kubectl exec ... node` probes on them.
- **Build on Linux, on the target architecture (static `CGO_ENABLED=0`).** Next.js builds Go
  executables for the machine running `next build` and does not cross-compile; setting `GOOS` or
  `GOARCH` has no effect. Run `next build` on a `linux/amd64` host or container, or on
  `linux/arm64` with `ADAPTER_K8S_TARGET_PLATFORM=linux/arm64`. A macOS, Windows, wrong-architecture,
  or dynamically linked (`PT_INTERP`) executable fails the build before anything is staged.
  `adapter-k8s emulate` sets `ADAPTER_K8S_SKIP_STAGING=1` automatically (skipping the Linux ELF
  gate since emulation runs the host's own binary directly).
- **Readiness follows the Go process.** `/readyz` reports 503 until it accepts connections,
  and again while it restarts after a crash, so cutover waits for it. Requests that arrive
  during a restart get `503` with `Retry-After`. If it fails to start six times in a row the
  pool drains and exits non-zero, and Kubernetes restarts the container.
- **One process per pod.** Package initialization and package-level state of every Go route
  are shared within a pod, as under `next start`.
- **Adapter credentials are withheld** from both `route.go` and `proxy.go` child processes
  (`INTERNAL_HEADER_SECRET`, `INTERNAL_SECRET`, `ADAPTER_K8S_INTERNAL_SECRET_KEY`, `VALKEY_URL`,
  `VALKEY_AUTH`, `VALKEY_CA_CERT`, `__NEXT_PREVIEW_MODE_*`, and `__NEXT_GO_TOKEN`). They receive
  the rest of the container's runtime environment (`env` / `envFrom`).
- **NetworkPolicy matters.** The executable Next.js generates listens on all interfaces and
  trusts its caller to have authorized the request. The chart's pool NetworkPolicy admits the
  pool port only, which keeps other pods from reaching it; on a cluster deployed without
  NetworkPolicy enforcement, other pods can call Go handlers directly and skip middleware.

## Environment variables

`.env` files are never staged into an image — they routinely hold secrets, and an image layer is a poor place for one. Runtime environment is supplied to the containers instead:

```js
export default createK8sAdapter({
  env: {
    API_URL: "https://api.example.com", // literal
    API_KEY: { secret: "app-secrets", key: "api-key" }, // -> secretKeyRef
    FLAGS: { configMap: "app-config", key: "flags" }, // -> configMapKeyRef
  },
  envFrom: [{ secret: "app-secrets" }, { configMap: "app-config", prefix: "CFG_" }],

  pools: {
    // Merged OVER the top-level map, so a pool can override a shared default.
    worker: { routes: ["pagesApi"], env: { TIER: "worker" } },
  },
});
```

You manage the referenced Secret/ConfigMap; the adapter only points at them. That is the preferred shape for two reasons: `adapter.config.mjs` is committed, so a literal is the wrong home for a credential — and the chart is emitted during `next build`, so changing a _literal_ needs a rebuild while changing a referenced Secret only needs a pod restart.

Precedence matches Next: the pool server calls `loadEnvConfig`, which does not overwrite an already-set variable, so anything set here wins over a `.env` file the app loads itself. Individual `env` entries win over `envFrom` sources; a pool's `envFrom` is appended after the top-level one, and later sources win, per Kubernetes.

**Not for `NEXT_PUBLIC_*`.** Those are inlined into client bundles at _build_ time; setting one as container environment produces a value the browser never sees. The build fails rather than let that pass silently — put them in `.env.production` or the build environment.

The adapter reserves its runtime environment names, including `NEXT_BUILD_ID`, `NEXT_DEPLOYMENT_ID`, `ROUTING_FAIL_OPEN`, `BAKED_CONFIG_DIR`, `ADAPTER_K8S_SHUTDOWN_GRACE_MS`, `ADAPTER_K8S_TRUST_FORWARDED_HOST`, and the dispatch and Valkey credential names; setting one in `env` fails the build. Shadowing `NEXT_BUILD_ID` would cross-wire builds' cache namespaces, and `ADAPTER_K8S_SHUTDOWN_GRACE_MS` is derived from the rollout profile (see [Pod drain and rollout timings](#pod-drain-and-rollout-timings)). Use an app-specific prefix for `envFrom` sources to keep keys supplied by Secrets or ConfigMaps separate from adapter settings. Kubernetes reads source keys when the pod starts, so the adapter cannot inspect them while rendering. Keep unprefixed sources under operator control. In particular, a key imported through `envFrom` can supply a value when an optional Secret key is absent. `ADAPTER_K8S_PROVIDER_NAME` identifies the provider on adapter telemetry, and `ADAPTER_K8S_LISTEN_HOST` keeps local emulation on loopback.

## Distributed cache (cache components & PPR)

Next's default `use cache` store is per-process, which diverges the moment you run more than one replica: pods cache different values, and `revalidateTag` on one pod is invisible to the others. Enable a shared cache so cache components, PPR, and ISR behave correctly across replicas.

Set `cacheComponents: true` in `next.config`, then:

```js
cache: {
  enabled: true,
  provider: 'valkey',                 // 'valkey' | 'redis' (wire-compatible)
  memorystore: {                      // managed (GKE): provisioned on deploy
    region: 'us-central1',
    sizeGb: 1,
    tier: 'BASIC',
  },
  // or bring your own (emits <release>-valkey Secret):
  // url: 'rediss://my-valkey.internal:6379',
  // password: process.env.VALKEY_PASSWORD,
  // ca: process.env.VALKEY_CA_CERT,  // or { file: './certs/valkey-ca.pem' } (requires rediss://)
  //
  // or reference an operator-managed Secret (skips emitting any Valkey Secret):
  // existingSecret: 'app-valkey',    // must contain `url` (required), optional `auth` and `ca`
},
```

- Managed Memorystore instances are created with AUTH + TLS by default; pods connect over `rediss://` with credentials injected from a cluster Secret. Cache keys are build-scoped (`k8s:{<buildId>}:*`); use one Valkey/Redis instance per application. See [SECURITY.md](../SECURITY.md#cache-security) for the `auth` tri-state and cache isolation rules.
- Never put a literal `cache.password` or private-CA material inline in `adapter.config.mjs` (it's typically committed); inject `cache.password` and `cache.ca` from the build environment (or `{ file: '...' }` for a PEM CA file) — or delegate Secret ownership completely with `cache.existingSecret`.
- `cache.ca` accepts a PEM-encoded CA certificate string (`process.env.VALKEY_CA_CERT`) or `{ file: "<path>" }` (resolved relative to the project root), requires `cache.url` starting with `rediss://`, rejects private keys, and writes the `ca` key into the rendered `<release>-valkey` Secret (`VALKEY_CA_CERT` in pool pods).
- `cache.existingSecret` points `VALKEY_URL` (`url`), `VALKEY_AUTH` (`auth`), and `VALKEY_CA_CERT` (`ca`) on every pool pod directly at an operator-managed Secret in the release namespace. It is mutually exclusive with `cache.url`, `cache.password`, `cache.ca`, and `cache.memorystore`. When set, the adapter skips managed cache provisioning and omits `templates/valkey-secret.yaml`, any SOPS `valkey-secret.sops.yaml`, and any Valkey `ExternalSecret` entry.
- Cross-replica PPR-shell and ISR revalidation requires Node middleware (`proxy.ts`, Next 16.2's replacement for edge `middleware.ts`). Apps still on edge middleware keep cross-replica `use cache` but fall back to per-replica shell/ISR revalidation.
- Cache reads degrade to a miss on store failure—a cache outage slows the site; it does not take it down.
- **Avoid tight CPU limits on Valkey/Redis.** Every App Router request checks the shared tag manifest in Valkey before entering Next. A CFS-throttled Valkey container (for example `100m` CPU limit, measured at 45–62% throttled under mixed load) adds 50–150 ms tails to every cached route, including cheap prerendered pages and `"use cache"` endpoints. Give Valkey sufficient CPU headroom (or omit its CPU limit).
- **PPR routes with request-time-only params.** When `generateStaticParams` can never supply a param of a PPR route (it is only known at request time), Next builds one static shell for the route and resumes the param-specific parts on each request. The pool hands these requests to Next's full request handler, which renders and caches that shell. With the shared cache, every replica reuses one shell and a revalidation reaches all of them. With the cache disabled, each replica renders, caches and revalidates its own copy of the shell in its local filesystem cache. A route can therefore briefly serve a different shell on different replicas after a revalidation. This is the same per-replica behaviour as other ISR and PPR entries without the cache.
- **Stale-if-error.** When regenerating a cached App Router page fails (a revalidation forced by `revalidatePath`/`revalidateTag` or an expired entry), the pool keeps serving the last successfully generated page, marked `x-nextjs-cache: STALE`, and logs the failure; the next request retries the regeneration. This matches Vercel's documented ISR behaviour. A path with no cached entry (its first render) still returns the error, a postponed PPR shell is never served on its own, and errors are never cached. `next start` instead answers the failed regeneration with a 500. Set the pool env var `ADAPTER_K8S_SERVE_STALE_ON_ERROR=0` (via `env` in the adapter config) to get that behaviour.

Managed provisioning is currently supplied only by `gkeCluster()` (including the legacy `provider.gke` preset that `init` scaffolds). With an explicit `target: defineTarget(...)`, enabling the cache without `cache.url` or `cache.existingSecret` asks the target for a managed-cache provisioning operation. `gkeCluster()` records a verified Memorystore operation in the composition plan; `kubernetesCluster()` and other targets fail the build with guidance to set `cache.url` or `cache.existingSecret`, disable the cache, or add a component that contributes managed provisioning. Every non-managed target uses `cache.url` or `cache.existingSecret` against an operator-managed Valkey/Redis endpoint. Disabling the cache makes ISR/PPR revalidation per-replica.

Switching from managed cache to `cache.url` or disabling the cache deletes the old Memorystore only after the new build passes readiness, cuts over, and commits deploy state. The CLI verifies the outgoing build's retained composition-plan digest and requires its project/region to match the local provisioning record before spending cloud credentials. If either proof is unavailable, deployment leaves the instance in place and warns that it may still be billed. Legacy builds without an authenticated composition plan must first be rebuilt and deployed with managed cache still enabled; the following deployment can then change cache mode safely. That bridge build must declare the existing instance's actual settings, including `auth: false` when migrating an instance created before secure-by-default provisioning.

An existing instance is reused only when its size, tier, canonical VPC project/name, connect mode, and AUTH/TLS posture match the plan. Before the create call, deploy atomically claims the intended project/region in the release's `<release>-cache-identity` ConfigMap, then records the same coordinates with a local pending marker. The cluster claim serializes concurrent CI hosts; the local marker keeps destroy recoverable if the cloud operation times out or later credential retrieval fails. A successful retry clears the pending marker. Never edit only one cache coordinate in `infrastructure.json`: deploy and destroy reject incomplete identities instead of guessing which project owns paid state.

Changing the managed-cache project or region in place is rejected because the current lifecycle records one paid instance and cannot yet replace it without orphaning the old one. Destroy and recreate intentionally for those coordinate changes.

### Dragonfly

[Dragonfly](https://www.dragonflydb.io/) works as the `valkey`/`redis` provider endpoint: verified live on **v1.40.1** with `requirepass` and `--cluster_mode` off across cross-pod ISR, `revalidatePath`, `revalidateTag`, and binary payloads.

Operational caveats:

- **Memory sizing is thread-coupled.** Dragonfly refuses to start unless `--maxmemory >= 256MiB × proactor_threads` (measured: 2 threads with `--maxmemory=256mb` crashloops with "There are 2 threads, so 512.00MiB are required. Exiting"). Pin both flags in the pod spec — e.g. `--proactor_threads=2 --maxmemory=512mb` with a 768Mi container limit.
- **A restart is a cold cache.** The stock container has no persistence volume, so a Dragonfly pod restart returns an empty keyspace. The adapter degrades gracefully — cache reads degrade to a miss on store failure (the pods log `read failed; treating it as a miss`, then open a circuit breaker and fail fast; no pod restarts), pages re-render and re-populate the store — but on large sites that warm-up is a thundering re-render. Use the Dragonfly operator's snapshotting if that matters.
- **Do not enable `--cluster_mode`.** The adapter's client is single-endpoint by design (no `MOVED`/`ASK` redirection). Dragonfly's default standalone mode needs no redirects.
- **Password via Secret, not config.** `redis://:pass@…` in `cache.url` works, but `adapter.config.mjs` is typically committed — keep the URL secret-free and deliver the password through the generated Valkey `Secret` / `VALKEY_AUTH` env path instead (see the note on `cache.password` above).

## Container strategy

```js
containerStrategy: 'traced-assets',  // default: per-pool minimal images
// containerStrategy: 'shared-image', // one image for all pools—simpler CI/CD
```

## Container runtimes and platforms

`deploy` probes for `docker`, `podman`, then `nerdctl` (force one with `ADAPTER_K8S_CONTAINER_CLI`). Each build publishes one platform, `linux/amd64` by default; set `ADAPTER_K8S_TARGET_PLATFORM=linux/arm64` while running `next build`/`adapter-k8s deploy` for ARM nodes. The platform is recorded in the build artifact, used for native Sharp packages and Docker builds, and enforced with a pod node selector. Changing it after a skipped build is rejected—rebuild instead.

Sharp is the only native dependency the adapter retargets itself; staged foreign ELF, Mach-O, PE, Prisma engines, and `.node` addons fail the build. Prisma `linux-musl` engines are also rejected because the emitted runtime is Debian/glibc, even when their CPU architecture matches. Apps with other native dependencies must install and build them on a matching Linux runner/container. This does not publish a multi-architecture image index.

Runtime-specific requirements (nerdctl's buildkit socket, podman's digest rewriting) are in [docs/ci-cd.md](./ci-cd.md#container-runtimes).

## Base image and system packages

By default the adapter emits `FROM node:24-slim` (digest-pinnable via `ADAPTER_K8S_NODE_BASE_DIGEST` or `image.baseImage`). Slim images omit optional shared libraries such as OpenSSL (`libssl3`, required by Prisma's glibc engines).

Use `image` when you need extra Debian packages, a custom or digest-pinned base image, or custom OCI repository names:

```js
image: {
  // Optional: pin or replace the emitted Node base image (overrides ADAPTER_K8S_NODE_BASE_DIGEST).
  baseImage: 'node:24-trixie-slim@sha256:...',
  // Optional: additional Debian packages installed in the cached RUN layer before COPY.
  systemPackages: ['ca-certificates', 'libssl3'],
  // Optional: override the OCI repository prefix (defaults to `<releaseName>`).
  repositoryPrefix: 'apps/my-app',
  // Optional: override the routing-service repository name (defaults to `<repositoryPrefix>-routing-service`).
  routingServiceRepository: 'my-app-routing-service',
},
```

### Image repositories and migration

By default, emitted image repositories are scoped to the **release name** so multiple apps sharing one container registry (for example `ghcr.io/<owner>` or a shared Artifact Registry repository) do not collide on the same packages:

- `traced-assets` pools: `<registry>/<release>-<pool>:<buildId>`
- `shared-image`: `<registry>/<release>:<buildId>`
- Routing tier (`ext_proc`): `<registry>/<release>-routing-service:<buildId>`

The resolved repository map is written into `build-metadata.json` (`imageRepositories`) and shared across chart templates, `deploy`, `emit`, and digest resolution.

**Migration from earlier releases:** earlier versions pushed every app to `<registry>/nextjs-app-<pool>` (or `<registry>/nextjs-app`) and `<registry>/routing-service`. Upgrading moves new builds to `<registry>/<release>-*`:

- Existing running builds and rollback targets continue working without interruption because Kubernetes Deployments and ReplicaSets retain their exact pinned image references.
- On registries that require pre-created repositories or per-package access rules (such as AWS ECR or private GHCR package permissions), either grant access to the new `<release>-*` repositories before your first build after upgrading, or preserve the legacy repository names explicitly until ready to migrate:

```js
image: {
  repositoryPrefix: 'nextjs-app',
  routingServiceRepository: 'routing-service',
},
```

## Build-time kill-switches

Two Next features the adapter turns on by default are still experimental upstream. Both have an environment escape so an app can A/B them, or turn one off during an incident, without a `next.config` edit and a review cycle. Set them in the environment that runs `next build` (or `adapter-k8s deploy`), and read them as "off for this build only" — the next build without the variable is back on the default.

| Variable                                    | Effect when set to `1`                                                                                                                                                                                                                                                  |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS`      | Forces `supportsImmutableAssets: false` — asset URLs stay off `/_next/static/immutable/`. For checking whether the immutable-asset split regressed client bootstrap.                                                                                                    |
| `ADAPTER_K8S_DISABLE_TURBOPACK_BUILD_CACHE` | Forces `experimental.turbopackFileSystemCacheForBuild: false` — a fully cold compile, ignoring `<distDir>/cache`. For a suspected upstream cache-invalidation bug (see [docs/ci-cd.md](./ci-cd.md)).                                                                    |
| `ADAPTER_K8S_KEEP_RUNTIME_SOURCE_MAPS`      | Keeps generated server and Next runtime `.map` files in image contexts. By default they are omitted because emitted containers do not enable Node source maps. Set to `1` together with source-map-aware diagnostics when stack traces must resolve through those maps. |

Each one wins over an explicit `true` in `next.config`, not just over the adapter's default: an app that has pinned the flag on is exactly the app that could not otherwise disable it without changing code.

## Registry pull auth

**Node-level credentials.** On clusters where the nodes themselves can authenticate to the registry—GKE nodes pulling from Artifact Registry in the same project, EKS with an ECR instance role, or any cluster whose kubelets carry a machine-level `config.json`—no adapter config is needed: the kubelet authenticates every pull and the chart's image references just work. This is the default assumption, and it is why the emitted pod specs carried no `imagePullSecrets` at all before this key existed.

**`imagePullSecrets`.** Everywhere else—a private ghcr.io image on stock Talos or k3s nodes, any registry the kubelet has no ambient credentials for—every pod is `ImagePullBackOff` without a pull secret. Set `imagePullSecrets: ['docker-regcred']` (top-level; names must be K8s-name-safe) and the adapter renders `imagePullSecrets` into **every** pod-creating template: each pool Deployment, the routing-service Deployment, and the GKE traffic-extension registration Job. The named `kubernetes.io/dockerconfigjson` Secret(s) must already exist in the app namespace (`kubectl create secret docker-registry docker-regcred --docker-server=… --docker-username=… --docker-password=…`, or your ExternalSecrets/SealedSecrets flow)—the adapter never creates or carries them, and `adapter-k8s emit` lists them in the bundle README as an operator prerequisite.

```js
imagePullSecrets: ['docker-regcred'],
```

## Pod template additions

The chart is regenerated on every build, so anything a cluster needs on the pods has to come from config rather than from editing the output. Four top-level keys cover the common cases:

```js
export default createK8sAdapter({
  podAnnotations: { "prometheus.io/scrape": "true" },
  podLabels: { team: "web" },
  runtimeClassName: "gvisor",
  initContainers: [
    {
      name: "init-db",
      image: "ghcr.io/home-operations/postgres-init:17.6",
      envFrom: [{ secret: "app-secrets" }],
    },
  ],
  // ...
});
```

| Key                | Applies to                    | Notes                                                                                                                                                                    |
| ------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `podAnnotations`   | pool and routing-service pods | Annotations on the pod template. Values are strings (`'true'`, not `true`). Tools that read the Deployment's own metadata, such as Reloader, do not see pod annotations. |
| `podLabels`        | pool and routing-service pods | Extra pod labels. Never added to a selector.                                                                                                                             |
| `runtimeClassName` | pool and routing-service pods | A RuntimeClass that already exists in the cluster. It covers the routing service too, because middleware is app code and runs there.                                     |
| `initContainers`   | pool pods only                | Run to completion, in order, before the server starts. Each takes `name`, `image`, and optionally `command`, `args`, `env`, `envFrom`, `resources`.                      |

What the build rejects, and why:

- **Labels the adapter selects on.** `app.kubernetes.io/name`, `component`, `version`, `instance`, `managed-by`, `pod-template-hash`, and anything under `adapter-k8s.dev/`. Services, NetworkPolicies and the blue/green cutover match pods by these; the cutover is a patch to the `version` label alone. Overriding one would detach the pods from the Service that routes to them.
- **Annotation keys under `adapter-k8s.dev/`**, which the adapter reserves for its own ownership markers.
- **Any other init-container field.** `securityContext`, `volumeMounts`, `ports`, `lifecycle`, `restartPolicy` and the rest are not configurable. Every init container gets the pool server's security context (no privilege escalation, all capabilities dropped, read-only root filesystem) with a writable `/tmp`, and runs as the pod's non-root user 1000, so the image must work as a non-root user. The pod holds the internal dispatch secret, which is why this is an allowlist and not a passthrough.

Every string you supply is written as a quoted YAML scalar with Helm template actions escaped, so a value containing `{{ ... }}` reaches the pod as that literal text.

Init-container `env` uses the same value shapes as the top-level `env` (a string, or a `{ secret, key }` / `{ configMap, key }` reference). Without `resources`, an init container requests `100m` CPU and `128Mi` memory with a `256Mi` memory limit. An init container runs once per pod start in every pool, so it has to be idempotent and safe to run concurrently.

## CPU limits

A CPU limit is enforced as a CFS quota per 100ms period. A container that needs more than its quota in one period is paused for the rest of it, even on an idle node. Node servers hit this at the worst moment: the first requests after a pod starts load and compile route modules, so a limited pod serves its slowest responses, and can fail its probes, exactly while a rollout is waiting on it.

Set `cpuLimit: false` to render no CPU limit for a pool:

```js
pools: {
  ssr: {
    routes: ['appPages'],
    resources: { cpu: '500m', memory: '512Mi', cpuLimit: false, memoryLimit: '1Gi' },
  },
},
```

The CPU request stays. It is what the scheduler reserves, what the HPA's `targetCPU` percentage is measured against, and what the kernel uses to share a contended node, so size it for steady load rather than leaving it at the default. `routingService.resources` accepts `cpuLimit: false` as well.

Only the CPU limit can be omitted. `memoryLimit: false` fails the build: memory cannot be throttled, so a container without a limit is OOM-killed, usually together with its neighbours. On GKE Autopilot clusters without bursting, the platform sets limits equal to requests whatever the chart says, so this option has no effect there.

## Pod drain and rollout timings

When Kubernetes terminates a pod, whatever sits in front of it keeps sending new requests for a while. Every adapter-rendered container therefore sleeps in a `preStop` hook before it receives SIGTERM, then drains in-flight responses. How long that sleep needs to be depends on the data plane, so the default follows the target:

| What routes to the pods                                                                         | `preStopDrainSeconds` | `terminationGracePeriodSeconds` | `minReadySeconds` |
| ----------------------------------------------------------------------------------------------- | --------------------- | ------------------------------- | ----------------- |
| A GKE load balancer (container-native NEGs)                                                     | 120                   | 210                             | 30                |
| An in-cluster proxy that follows EndpointSlices (Envoy Gateway, ingress-nginx, Traefik, a mesh) | 15                    | 105                             | 10                |

The GKE numbers are [Google's own guidance](https://docs.cloud.google.com/kubernetes-engine/docs/troubleshooting/load-balancing) for NEG detach and backend drain. An in-cluster proxy drops a terminating pod within seconds of the EndpointSlice update, so sleeping two minutes there only slows every scale-down, node drain and rollout.

A target counts as GKE when its cluster is `gkeCluster()`, its exposure selects `gkeHealthCheckPolicy()`, or its routing is `gkeNativeRouting()` (and for the legacy `provider.gke` block). Everything else gets the short profile. Override any of the three when that guess is wrong for your cluster — for example Envoy Gateway running inside GKE:

```js
rollout: {
  preStopDrainSeconds: 15,             // 0 to 120
  terminationGracePeriodSeconds: 105,  // defaults to preStopDrainSeconds + 90; up to 900
  minReadySeconds: 10,                 // 0 to 300
},
```

**The short profile is wrong behind a cloud load balancer that targets pod IPs directly.** The AWS Load Balancer Controller in IP target mode (ALB or NLB), Azure Application Gateway Ingress Controller, and similar controllers register each pod with an external load balancer, and deregistration there takes tens of seconds to minutes, as it does for GKE's NEGs. The adapter cannot tell such a controller from an in-cluster proxy, so it renders 15 seconds, and requests still routed to a terminating pod after that fail with 502/503. On those clusters set `preStopDrainSeconds` to at least the load balancer's deregistration delay (the maximum is 120, so lower the target group's delay to fit), for example `rollout: { preStopDrainSeconds: 60 }`.

The timings apply to every pool Deployment and to the routing service. Rules the build enforces:

- `terminationGracePeriodSeconds` must leave at least 30 seconds after `preStopDrainSeconds`. The kubelet sends SIGKILL at the grace period, so a smaller gap kills the pod while it is still answering the requests the sleep let in.
- Leave `terminationGracePeriodSeconds` unset unless you need a specific value: it follows the preStop that is in effect, so raising only `preStopDrainSeconds` never shrinks the drain window.
- After SIGTERM the pool server finishes in-flight responses for the window that follows `preStopDrainSeconds`, minus a 30-second reserve, and never less than half that window: 60 seconds at the defaults, 17 seconds for a 35-second window, 180 seconds for a 210-second one. The compression proxy drains for up to the same number of seconds — polling its active downstream connections/requests and exiting early once they reach zero — and both it and the middle cache (when enabled) keep a 2-second flush cushion so the pool server's last SSE and WebSocket close frames get out. Idle pods therefore finish terminating in ~`preStopDrainSeconds + 2` seconds instead of waiting out the full drain budget. To give long responses and streams more time, raise `terminationGracePeriodSeconds`.
- The chart sets `ADAPTER_K8S_SHUTDOWN_GRACE_MS` on the pool container, and on the middle-cache container, to that figure. The variable is reserved: setting it in `env` fails the build, because a value larger than the window is how a pod gets killed mid-response.

`deploy` and the in-cluster cutover Job derive the routing service's rollout wait from the timings on the live objects, including the longer grace period still carried by pods from the previous build, so shortening the profile shortens that wait from the following deploy onward. What long-lived connections experience during the drain is described in [docs/lifecycle.md](./lifecycle.md#long-lived-requests-during-cutover).

## Routing service tuning

Applies when the target hosts a routing tier (`envoyNativeRouting`, `gkeNativeRouting`):

```js
routingService: {
  scaling: { min: 2, max: 10, targetCPU: 70 },
  resources: { cpu: '500m', memory: '512Mi', cpuLimit: '1000m', memoryLimit: '512Mi' },
  // Omit requestTimeoutMs to use the default handler and callout budgets.
  failureMode: 'auto',   // fails closed when the app has middleware (never bypass auth),
                         // fails open otherwise; 'open'/'closed' force it
},
```

`requestTimeoutMs` is the per-request handler budget in milliseconds. When it is omitted,
GKE uses a 4000ms handler budget and a 5s callout deadline, leaving one second for transport.
Explicit settings keep their existing behavior: a configured handler budget derives a GKE
callout deadline rounded up to whole seconds, with a minimum of 1s;
`provider.gke.serviceExtensions.routeExtension.timeout` overrides that deadline in seconds.
If you configure either timeout, leave room for transport between the handler budget and
the callout deadline. Native Envoy's callout deadline is controlled separately by
`envoyNativeRouting({ messageTimeoutMs })`.

The routing tier hands a request to the pool (which runs middleware itself) instead of
answering it at the edge when it cannot do so faithfully or safely within the pod's memory
budget: a request that carries a body, a header value outside Latin-1 (for example a UTF-8
cookie), a middleware-authored response body larger than 1 MiB or that does not finish within
one second (downloads, server-sent events), or overflow past the pod-wide in-flight request
cap (`ROUTING_MAX_IN_FLIGHT_REQUESTS`, default `1024`, `0` disables; slots stay held until the
underlying middleware promise settles, even after a timeout). The pool streams those responses
as `next start` does; middleware runs twice for body/streaming hand-offs. The OpenTelemetry gauges
`adapter_k8s.routing.in_flight` and `adapter_k8s.routing.in_flight.held_past_timeout` show slot use;
a held-past-timeout count near the cap means middleware that ignores `request.signal` is keeping
slots, and the tier is handing most traffic to the pool.

The in-flight cap is what bounds the routing pod's memory under arrival bursts. On top of it, the
emitted routing-service Deployment sets an explicit V8 heap ceiling,
`NODE_OPTIONS=--max-old-space-size=<MiB>`, derived from `routingService.resources.memoryLimit`.
Node 24 already sizes its heap from the container limit (about half of it); the flag raises that to
a ceiling measured to stay safe: `320` MiB at the default `512Mi`, leaving `192 MiB` for native,
nursery, HTTP/2 and TLS memory, and `min(75%, limit - 192 MiB)` for larger limits (`1Gi` → `768`
MiB). The pod renders exactly one `NODE_OPTIONS`:

- `env.NODE_OPTIONS` without a heap flag: your flags are kept and the ceiling is prepended.
- `env.NODE_OPTIONS` with a heap flag (`--max-old-space-size`, `--max_old_space_size` or
  `--max-old-space-size-percentage`), or a Secret/ConfigMap ref: yours is used as is.
- No `env.NODE_OPTIONS`, but an `envFrom` source without a `prefix` (or whose `prefix` begins
  `NODE_OPTIONS`): nothing is derived. An explicit `env` entry would take precedence over the
  source's `NODE_OPTIONS` and silently drop it, so the source's value applies and Node's own
  default sizing stays in effect. Give the source an app prefix to keep the ceiling.

## Multiple hosts & wildcards

```js
gateway: {
  hosts: [
    { hostname: 'app.example.com', tls: { enabled: true, managedCert: true } },
    { hostname: '*.example.com',   tls: { enabled: true, managedCert: true } },
  ],
}
```

(Shown in the legacy `provider.gke.gateway` shape; `hosts` takes the same form on `gatewayApiExposure`/`ingressExposure`, where `managedCert` is replaced by the exposure's TLS options.)

## Cloud CDN (GKE)

```js
provider: {
  gke: {
    cdn: { enabled: true, bucket: 'my-project-nextjs-static' },
    gateway: { /* ... */ },
  },
},
```

The adapter attaches a Cloud CDN filter to the HTTPRoute with a Next.js-aware cache key (RSC/prefetch `Vary` headers partition App Router HTML and RSC payloads correctly). Mutable cacheable responses carry a per-build `Cache-Tag`, and `deploy`/`rollback` purge the outgoing build's tag on cutover—so a new build never serves the previous build's stale content from the edge. Content-hashed `/_next/static/*` assets are shared across builds and never purged.

## Static NetworkPolicy ranges (`adapter-k8s emit`)

```js
networkPolicy: {
  nodeCidrs: ['10.0.0.0/16'],  // node/subnet range(s) the strict posture admits for kubelet probes
  podCidrs: ['10.8.0.0/14'],   // cluster pod range(s) for the broad posture (optional)
},
```

`deploy` discovers these ranges from the cluster at deploy time and never needs this block. `adapter-k8s emit` cannot—it renders the GitOps bundle with **no cluster contact at all**—so the ranges must come from config. With `strict: true` (the default posture) and no `nodeCidrs` configured, `emit` refuses to render; `--allow-no-network-policy` is the explicit opt-out and emits the bundle without network isolation. The legacy `provider.generic.nodeCidrs` key still maps in when `networkPolicy.nodeCidrs` is absent.

Static ranges do not follow node autoscale: give the enclosing subnet range, not per-node addresses, and prefer letting `deploy` discover them when you are not using `emit`.

## Config variants

`ADAPTER_K8S_CONFIG=scaleway npx adapter-k8s deploy` selects a complete target: `adapter.config.scaleway.mjs`, `.k8s-adapter/infrastructure.scaleway.json`, its own build output, and its own deploy state. One project can therefore target several clusters without editing files between deploys.

A requested variant must provide its own `infrastructure.<variant>.json`—there is deliberately no fallback to the default infrastructure file. Falling back would build one cluster's config against another's registry, which is silent until pods try to pull images they have no credentials for. Note the config file does fall back: when `adapter.config.<variant>.mjs` is absent, the default `adapter.config.mjs` is loaded, so provide the variant config file too if the targets differ.

## Image optimization

Each pool serves `/_next/image` using the application's installed Next.js optimizer. Configure
images through `next.config`, including allowed sources, sizes, qualities, formats, loaders,
and `unoptimized`. A custom loader or `unoptimized: true` disables this endpoint.

Middleware and rewrites run before image handling. Local source requests also pass through
middleware when it covers the source path. Remote sources must match `images.remotePatterns`
or `images.domains` at every redirect. Private addresses are denied unless
`images.dangerouslyAllowLocalIP` is explicitly enabled.

`images.maximumRedirects` and `images.maximumResponseBody` apply to source fetching. The
adapter's `ADAPTER_K8S_MAX_IMAGE_BYTES` remains an upper bound even if the application asks
for a larger response. Concurrency, memory admission, and fetch deadlines still apply.
Unexpected image-optimization errors are logged rate-limited once per 30 seconds by default
(override the window in milliseconds with `ADAPTER_K8S_IMAGE_ERROR_LOG_INTERVAL_MS`, or `0` to
log every failure).

Optimized images are cached per pod in `<distDir>/cache/images`. The default payload budget
is 256 MiB; set `images.maximumDiskCacheSize` to change it, or `0` to disable disk caching.
Eviction is asynchronous, and filesystem overhead is additional. The generated chart's 1 GiB
cache volume also holds other Next caches, so leave room for those when raising the budget.
Exceeding the volume limit can cause Kubernetes to evict the pod.
Entries are scoped to the build ID. Responses report `MISS`, `HIT`, or `STALE` in
`x-nextjs-cache`; stale entries refresh in the background under the same admission limits.
Source paths covered by middleware bypass persistent image caching and return `Cache-Control: no-store`.

To share images across replicas, enable the adapter's Valkey cache in `adapter.config` and
opt images into the application's cache handler in `next.config`:

```ts
export default {
  images: { customCacheHandler: true },
};
```

With the adapter's handler and `VALKEY_URL` configured, optimized images use Valkey. Without
that runtime connection, the adapter uses its image disk cache. An application-provided
`cacheHandler` is also supported and must implement Next's `IMAGE` entries, including binary
buffers and revalidation metadata. This is the extension point for an object-store backend;
the adapter does not currently ship an S3 image handler. Custom-handler failures degrade to
cache misses. The disk budget does not limit a shared store; size Valkey and its eviction
policy for the combined image and application cache workload. The adapter also caps each
serialized Valkey entry at 16 MiB by default (`ADAPTER_K8S_MAX_CACHE_ENTRY_BYTES`). Image buffers
are base64-encoded in that entry, so the stored size exceeds the image byte count. Oversized
entries are served without caching.

For an external image optimization service, use Next's `images.loader: "custom"` and
`images.loaderFile` to generate that service's URLs.

## Middle cache for build assets

Set `middleCache: { enabled: true }` in your adapter config to serve build assets through
a Go sidecar. It works with every target and both container strategies. Middleware and
proxy routing still run for every request, including cache hits, HEAD and conditional
requests. The sidecar serves the resolved file and preserves the current request's
response headers and cookies. Responses covered by middleware retain `Cache-Control:
no-cache`, so an upstream CDN cannot skip middleware.

The cache holds file bytes from `public/` and build-emitted static assets. It excludes
prerenders, ISR/PPR, image optimization, dynamic responses and external proxy responses.
Each pod caches at most 64 MiB and 4,096 files, with a 1 MiB limit per cached file. Larger
files stream from disk. The sidecar admits at most 64 concurrent file responses and
answers excess requests with an uncacheable 503. Cache entries belong to the pod's build;
deploy and rollback switch the sidecar and app together through the existing Service.

This option adds a Go process with a 128 MiB memory request and 256 MiB limit to each pool
pod. It uses the same image as the pool, with a static Go binary compiled during the
Docker build. The host does not need Go. Port 3000 remains the public pod port; the Node
server listens on loopback port 3001. With compression enabled, Envoy owns port 3000
and the middle cache listens on loopback port 3002. Readiness checks pass through both
proxies to Node.
Disable the option and rebuild to return to Node file serving. Local `emulate` continues
to serve files through Node.

When Node serves static and `public/` files directly, the pool indexes `.next/static/` and
`public/` once at startup and caches small files in memory (default: files up to 64 KiB,
total cache cap 16 MiB), streaming larger files from disk. Override those per-pod bounds via
`ADAPTER_K8S_STATIC_CACHE_MAX_FILE_BYTES` and `ADAPTER_K8S_STATIC_CACHE_MAX_BYTES` (set either
to `0` to disable the in-memory small-file cache).

## Response compression

The deployment adapter overrides Next's `compress` setting to `false`, including when
the app sets it to `true`. Generated pool pods run a separate Envoy process for response
compression by default, on every target including GKE. Set `compression: { enabled: false }`
in the adapter config to omit this proxy when your own ingress handles compression.
Next compression remains disabled.

Envoy negotiates Brotli, Zstandard and gzip from `Accept-Encoding`, honors client quality
values, and prefers Brotli for ties. It compresses HTML, RSC, JSON, JavaScript, CSS, XML,
SVG and WebAssembly. Responses with a known length below 1 KiB remain uncompressed.
SSE, partial-range responses, already encoded bodies and responses with `Cache-Control:
no-transform` pass through unchanged. Compression adds `Vary: Accept-Encoding`, preserves
cookies and weak ETags, and removes strong ETags when transforming the body.

Brotli and gzip flush incremental HTML/RSC chunks. Envoy 1.38.3's Zstandard compressor
does not flush intermediate chunks, so the adapter skips Zstandard on responses without
`Content-Length`. If negotiation selects Zstandard for such a response, Envoy sends it
uncompressed. It never buffers a response to determine its length.

The proxy preserves the request target, authority, forwarded headers and `Accept-Encoding`
so middleware dispatch proofs remain valid. With the middle cache enabled, the response
passes from Node through the asset cache and then through Envoy. The cache keeps original
file bytes; compression does not cache response headers or skip middleware.

Each pool pod gains a digest-pinned Envoy 1.38.3 container with two worker threads, a
100m CPU and 64 MiB memory request, and limits of 1 CPU and 128 MiB by default. Override
its requests and limits through `compression.resources` (same shape as pool `resources`,
including `cpuLimit: false` to omit the CPU limit; effective requests must not exceed
effective limits):

```js
compression: {
  enabled: true,
  resources: { cpu: '50m', memory: '64Mi', cpuLimit: '200m', memoryLimit: '128Mi' },
},
```

On constrained nodes or tight namespace CPU quotas, the default 1 CPU limit per pool can
be lowered substantially: on a 2-core app budget (4 pools, mixed HTTP workload), Envoy
showed 0% CFS throttling at a `100m` CPU limit and ~15 MiB RSS, so values like `50m`/`200m`
or `100m`/`250m` work well for small budgets.

Port 3000 stays the public port and readiness checks traverse the proxy. Its shutdown hook
waits for load balancer draining before draining active connections, for up to the same
number of seconds the pool server is given (exiting early after two consecutive zero
active-connection samples; see [rollout timings](#pod-drain-and-rollout-timings)).
Local `emulate` uses the same codecs in its existing front proxy.

Two limits of this arrangement are known and not yet addressed:

- **Probes go through the proxy.** The pool server listens on loopback only, so the kubelet
  cannot reach it directly, and the pool container's startup, readiness and liveness probes
  all target port 3000. A wedged Envoy therefore fails the pool server's liveness probe:
  the kubelet restarts the healthy pool container, and never the proxy, which has no
  liveness probe of its own. If pool containers restart with nothing in their logs, check
  the `compression` container (`kubectl logs <pod> -c compression`) and delete the pod.
- **A late request during shutdown can get a 503.** When the `preStop` sleep ends, the pool
  server stops accepting connections while Envoy keeps its listener open for its gradual
  drain. A request that arrives on an already-open connection in that interval is answered
  503 by Envoy. Size `preStopDrainSeconds` so the load balancer has stopped sending by
  then; that is what the sleep is for.

## Previous-build retention

```js
retention: { enabled: true, gracePeriodSeconds: 300 }
```

Retention is disabled by default. Enable it in two successive builds to keep an open
tab's previously unrequested immutable chunks and pending Server Actions usable across
promotion and rollback. The adapter supplies a unique Next deployment ID when the app
does not configure one. Ordinary navigation still follows Next's recovery onto the
current build.

Only the immediately previous build is retained. Each of its pools keeps one replica,
including its configured sidecars, with its HPA removed. After the serving deadline,
a cluster CronJob scales those pools to zero and preserves their rollback resources.
It checks once per minute; scheduling delays and the normal pod termination grace period
can extend the time until the pods disappear. Rollback restores capacity and verifies
readiness before moving traffic. Leave retention disabled to park the rollback target
at zero immediately after cutover.

The cleanup job uses the deployed default-pool image and a separate service account.
Its namespace Role can read the release's deploy state, list Deployments, Services, and
HPAs, and patch Deployment scale subresources. It cannot read Secrets or edit pod
templates. The worker checks the release, build, serving selectors, deadline, and HPA
ownership. Each scale-down requires the Deployment's observed UID and resource version
to still match. Promotion and rollback renew that build's expiry marker before readiness,
so cleanup cannot act on an older observation after the build is prepared to serve.

Expiry markers have a one-hour recovery deadline during preparation. If the CLI exits
after committing traffic but before finalizing retention, the job can still retire the
standby later. It leaves capacity untouched when state or selectors disagree, API reads
fail, or an HPA still controls the target. Recover an interrupted cutover or remove the
outgoing HPA through a successful deploy/rollback before expecting cleanup in those cases.

`gracePeriodSeconds` accepts integers from 1 to 3600 and defaults to 300. After successful
cutover, the CLI publishes a signed serving deadline with an additional 120-second
ConfigMap propagation allowance. A preparation record has a one-hour expiry so an
interrupted promotion cannot leave public forwarding enabled indefinitely. A subsequent
deployment can evict the older build before its deadline. After eviction or expiry,
missing chunks and stale action IDs use the current build's normal error behavior;
mutations are never automatically retried.

The adapter matches only build-inventoried `/_next/static/immutable/` paths and Server
Action IDs. It forwards the original request to the retained build without a trusted
middleware verdict, so that build runs its own middleware and routing. Retained responses
use `Cache-Control: no-store` to prevent them from populating the current build's CDN
cache. Mutable public files, image optimization, ordinary API POSTs, and WebSocket
connections are outside this policy. Non-hydrated form submissions without a
`Next-Action` header are also outside it.

Serialize deployments and rollbacks for a release. Both builds must have retention
enabled and the same pool names. A topology change
disables retention for that cutover and parks the previous build at zero replicas;
retaining renamed pools requires additional NetworkPolicy support. Inventories are
limited to 200 KB per build and the signed index to 800 KB. Deploy and rollback verify
inventory signatures and wait for the index to reach ready pods before switching
selectors. The old build must remain compatible with your shared data and services for
the entire serving window.

## Forwarded host trust

```js
trustForwardedHost: false, // default: overwrite client x-forwarded-host from :authority / Host
// trustForwardedHost: true, // opt-in ONLY behind a trusted proxy/CDN that unconditionally overwrites x-forwarded-host
```

Neither GKE's external load balancer nor Envoy Gateway sets or strips `x-forwarded-host` by default, and GKE Service Extensions traffic callouts prohibit manipulating headers starting with `X-Forwarded`. Left untouched, a client-supplied `x-forwarded-host` reaches Next.js's Server Action CSRF check (where it fails the `Origin` comparison with 500) and influences derived request URLs and middleware redirect `Location` relativization.

By default (`trustForwardedHost: false`), both tiers enforce one forwarding-host boundary and one shared host grammar (rejecting malformed or comma-joined `Host`/`:authority` values with `400` at whichever tier sees them first):

- **Routing service (ext_proc)**: normalizes `x-forwarded-host` from `:authority` and `x-forwarded-proto` from the load balancer's witness in-memory for edge routing, middleware, and edge redirects without mutating `X-Forwarded-*` on egress. When `trustForwardedHost: true` selects a public host differing from `:authority`, the routing tier carries that single validated token inside the per-request dispatch proof in an internal dispatch header (`x-adapter-k8s-forwarded-host`).
- **Pool server**: owns the wire `x-forwarded-host` rewrite on **every** request (proof-verified, ext_proc hand-off, fail-open fallback, and direct pool requests alike). On proof-verified requests it materializes any authenticated `x-adapter-k8s-forwarded-host` override (and deletes the internal header before handlers see it), or otherwise derives `x-forwarded-host` from the validated `Host` header. On unverified requests it replaces any client-supplied `x-forwarded-host` with the validated `Host` header unless `trustForwardedHost: true` is configured.
- **Pod-local self-forwards (`__NEXT_PRIVATE_ORIGIN`)**: each pool binds a dedicated ephemeral loopback listener (`127.0.0.1:0`) separate from the public serving port. No Kubernetes Service, NetworkPolicy port or emitted sidecar (`compression`, `middle-cache`) routes to it. Next's internal Server Action forwarding and Server Action redirect fetches target that private listener, which alone preserves a single validated `x-forwarded-host` across the loopback hop.
  - It trusts by reachability: any process sharing the pod's network namespace can connect to it, including a sidecar you add yourself, anyone with `pods/exec` or `pods/portforward`, and an SSRF in app code that can reach `127.0.0.1` with chosen headers. Treat those as already inside the trust boundary.
  - A preset `__NEXT_PRIVATE_ORIGIN` disables the listener. The pool never overrides an operator-provided value, so self-forwards then land on the public listener, where `x-forwarded-host` is rewritten to the loopback `Host`, and forwarded Server Actions pass only if `serverActions.allowedOrigins` covers that host (they fail closed otherwise). The chart pins the variable to `""` and reserves the name, so chart deployments cannot hit this; a hand-run pool can.

Two further rules apply to every request:

- **Hosts are canonical.** The `x-forwarded-host` your handlers and middleware read is the WHATWG-canonical `host[:port]`: lowercased, IPv6 in RFC 5952 form, and the scheme's default port (`:80` for `http`, `:443` for `https`) removed. The raw `Host` header is left as the client sent it, so an app may see `Host: App.Example.com:443` beside `x-forwarded-host: app.example.com`. A single trailing DNS dot is kept, as browsers, Envoy and `next start` keep it.
- **`x-forwarded-proto` comes only from the load balancer.** The pool pins it to the value the load balancer delivered on the wire (or leaves it absent and uses its own socket's scheme), even when the app's middleware sets a different value through request-header overrides. `next start` honours such a middleware override; the adapter does not, so the scheme every pool path sees (handler URL, `initURL`, redirect relativization, default-port stripping) stays consistent and cannot be chosen by app code. If your TLS terminates in front of a plain-HTTP hop that drops the header, configure that hop (or the load balancer) to send `x-forwarded-proto` rather than repairing it in middleware.

Enable `trustForwardedHost: true` **only** when a trusted reverse proxy or CDN sits in front of your Gateway/load balancer, rewrites `Host` to an internal origin hostname, and **unconditionally overwrites** any client-supplied `x-forwarded-host` with the public host. When enabled, the adapter validates the **leftmost** comma-separated `x-forwarded-host` element (ASCII/punycode DNS name, canonical dotted-quad IPv4, or bracketed IPv6 with an in-range port), rejects malformed values back to `Host`, and uses that single shared derivation across middleware URLs, redirect `Location` relativization, Server Action CSRF authority, `initURL`, `requestMeta.hostname`, and WebSocket same-origin checks.

> [!WARNING]
> Do **not** enable `trustForwardedHost: true` when clients can reach your Gateway or load balancer directly without a stripping proxy in front, or when an outer proxy merely **appends** to `x-forwarded-host`:
>
> - **Leftmost-element parsing**: because the adapter follows RFC 7239 client-first ordering and reads the leftmost element, an outer proxy that appends rather than overwrites leaves a client-supplied host in the leftmost position where it wins.
> - **Cloud CDN cache poisoning**: Cloud CDN keys cached responses on `Host` (not `x-forwarded-host`). If an untrusted caller can supply `x-forwarded-host` with `trustForwardedHost: true`, derived redirects and URLs can be steered and stored in a shared cache entry keyed by the real `Host`.

**Upgrading from earlier versions:** earlier builds passed incoming `x-forwarded-host` through to Next's handlers and middleware, and let middleware override `x-forwarded-proto` for the request the handler sees; both now follow the rules above. If your deployment sits behind an outer reverse proxy or CDN that rewrites `Host` to an internal origin name and expects the app to observe the public host via `x-forwarded-host`, set `trustForwardedHost: true` in `adapter.config.mjs` (and verify the outer proxy unconditionally overwrites `x-forwarded-host`) before deploying the upgrade.

## Not yet implemented

The old `imageOptimizer`, `skewProtection`, and top-level `routeExtension` keys were placeholders. They never changed emitted workloads and are no longer part of `K8sAdapterConfig`. Validation rejects them with a removal message instead of silently ignoring stale configuration. The implemented GKE routing timeout remains at `provider.gke.serviceExtensions.routeExtension.timeout` during the legacy migration window.

## See also

- [Targets](./targets.md) — cluster/exposure/routing composition
- [Lifecycle](./lifecycle.md) — what deploy/rollback/destroy do with this config
- [CI/CD](./ci-cd.md) — replicating the pipeline without the CLI
