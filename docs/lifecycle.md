# Deploy lifecycle

What `deploy`, `rollback`, `destroy`, and `doctor` actually do, and where deploy state lives. The commands consume the same versioned composition plan the build emitted—see [targets](./targets.md)—so preflight, readiness, diagnostics, and cleanup all follow the target you configured rather than a provider name.

## Deploy

`npx adapter-k8s deploy` runs, in order:

1. **Preflight.** Validates `.k8s-adapter/infrastructure.json` and probes the Helm client (Helm 3 uses its client-side upgrade path; Helm 4 uses server-side apply).
2. **Build.** Runs a nonce-verified `next build` (skip with `--skip-build`) so a build whose conditional `adapterPath` was disabled can never ship or emulate stale output; the adapter's `onBuildComplete` generates the chart, Dockerfiles, and routing manifest under `.k8s-adapter/output/`. Deploying or emitting output built for a different registry, namespace, or platform is refused—the chart bakes those at build time, so a mismatch always means the output belongs to a different target. `adapter-k8s emit` likewise always runs `next build` by default; pass `--skip-build` to reuse an existing build (keeping `<distDir>/BUILD_ID`, output, and target checks).
3. **Cluster verification.** Establishes cluster access per the plan (`kubeconfig-context` or `gcloud get-credentials`) and verifies cluster identity. An unpinned context requires explicit confirmation (`--yes` in CI). Checks the cluster serves the Kubernetes APIs the target's components declared. A container runtime is then resolved (`docker`, `podman`, then `nerdctl`; force one with `ADAPTER_K8S_CONTAINER_CLI`; skipped with `--skip-push`) before anything with mutating side effects.
4. **Isolation.** Discovers pod and node CIDRs from the plan's sources and emits the NetworkPolicy allowlist. A deploy that can't establish isolation **aborts** rather than shipping without it (`--allow-no-network-policy` opts out, loudly).
5. **Push and pin.** Builds and pushes per-pool images plus the routing service when the target hosts one, then resolves every image to its immutable `@sha256:` digest **from the registry** and deploys that. If a digest cannot be resolved, the deploy aborts unless `--allow-mutable-tags` is passed (see [SECURITY.md](../SECURITY.md#image-provenance)).
6. **`helm upgrade`**, then readiness: every declared readiness condition (Gateway `Programmed`, HTTPRoute `Accepted`, extension policy `Accepted`, traffic-extension state on GKE) must hold before cutover.
7. **Blue/green cutover** (below), then the deploy-state commit, then—where a CDN is configured—invalidation of the outgoing build's cache tag and the scale-down of the previous build to zero replicas. Those last steps run after the state commit deliberately: a failure there must never be able to lose a confirmed cutover.

## Blue/green semantics

Each deploy creates a new versioned Deployment alongside the previous one. Traffic points at a stable active Service whose selector is patched only after every new pod passes readiness _and_ is verified serving via `/readyz` directly on the pod. On the legacy ingress path (`provider.gke` / `provider.generic`), `establishedPools` withholds newly added pools' direct HTTPRoute rules until cutover so zero-endpoint Services never take traffic; CLI `deploy` refreshes the HTTPRoute immediately after cutover (whereas GitOps bundles keep them withheld until the next built bundle—see [docs/gitops.md](./gitops.md#in-cluster-cutover---cutover-job)). The previous build is kept at zero replicas as a rollback target by default. Opt-in [previous-build retention](./configuration.md#previous-build-retention) keeps one standby replica per pool and temporarily forwards old immutable assets and Server Actions to it. A cluster cleanup job scales the standby to zero after expiry; rollback restores its capacity before cutover.

For GKE Services backed by a network endpoint group, cutover first selects the ready
outgoing and incoming pods together using temporary labels. This lets GKE register
incoming endpoints while outgoing endpoints remain available. The adapter requires
every incoming endpoint to be healthy in each attached backend for 30 consecutive
seconds, and verifies that the backend's 60-second connection drain policy has applied,
before selecting only the incoming build. Both builds' pools serve traffic during this
overlap (see [Mixed-build window during rollout](#mixed-build-window-during-rollout) below
for how edge and pool middleware behave from routing rollout through cutover). Deploy and
rollback use the same sequence.
The backend policy explicitly preserves GKE Gateway's default access logging at 100%
sampling. Omitting logging from a `GCPBackendPolicy` would disable those logs.

Backend warm-up has a five-minute polling budget. Failed health checks, a changed
incoming pod set, or a failed final selector update restore the original selector and
leave the outgoing build running. If restoration cannot be confirmed, both builds and
the temporary labels remain in place and the command fails. The
`adapter-k8s.io/backend-warmup` Service annotation holds the exact original and target
selectors for recovery if the CLI or Job is killed during overlap. Stop any active
cutover before repairing an interrupted one; do not scale either build down while that
annotation remains. Successful completion or confirmed restoration removes the annotation.

The CLI's Google identity needs permission to list backend services and read their
configuration and health. GKE cutover Jobs use the Google metadata token endpoint and
need a Workload Identity principal with the same Compute read permissions. Tokens are
used only in HTTPS authorization headers, never passed on command lines. Generic
Kubernetes Services keep their existing selector switch and need no Google credentials.

`/readyz` is the pod's own verdict: it answers 503 until instrumentation registration has succeeded and at least one route module has imported. The selector value comes from the same sanitizer that stamps the pod label—a mismatch would drain the Service to zero endpoints, which is why both sides derive from one function.

### Mixed-build window during rollout

The routing tier (`<release>-routing-service`) is a single stable Deployment updated **in place** when `helm upgrade` (or GitOps sync) applies the chart, **before** pool Service selectors switch to the incoming build at cutover. Because that in-place rollout begins during `helm upgrade` / sync (before the rollout wait step even starts), the cluster enters a mixed-build window as soon as the first incoming routing pod becomes Ready, and remains in it until cutover completes:

- **What runs where:** Build B's routing pods evaluate build B's middleware, redirects, rewrites, and response headers at the edge while pool traffic still routes to build A's pods (and on GKE, to both builds' pods during the NEG warm-up overlap).
- **Why middleware is never bypassed:** Every build mounts its own per-build internal dispatch Secret (`<release>-internal-secret-<buildId>`), referenced by name from its pod template. Build A's pool pods (including any build A pod that restarts during the window) verify dispatch proofs against build A's Secret, reject build B's proof, strip all internal dispatch headers (including `x-mw-evaluated`), and re-run **build A's** middleware and route resolution locally before invoking build A's handler. Build B's edge tier can therefore never cause a build A pool to skip build A's auth or gating logic.
- **What users observe:**
  - **Early edge responses take effect before pool cutover:** If build B's middleware returns a direct response (such as a `302`/`307` redirect, a `401`/`403` auth denial, or a synthetic `NextResponse.json`), the load balancer serves that response immediately and the request never reaches build A's pool.
  - **Pass-through requests execute BOTH builds' middleware:** Any request that build B's middleware allows through to a build A pool runs build B's middleware at the edge _and_ build A's middleware locally on the pool. Once E1 flips pool selectors to build B, build B's pools verify build B's dispatch proof and skip pool-local middleware re-execution.
- **Side effects that can double during the window:** Because pass-through requests execute middleware twice until E1 finishes, non-idempotent work performed inside middleware can fire twice per request:
  - **Rate-limit counters and quota increments** (a request can consume two tokens—once at the edge on build B and once on the pool on build A).
  - **Analytics, audit logs, and custom telemetry beacons** emitted from middleware.
  - **External API calls, database/KV writes, or webhook/queue publishes** initiated in middleware without idempotency keys or request-ID deduplication.
  - **Header and cookie mutations** (both builds' middleware can append cookies or response/request headers on their respective passes).
- **Duration:** The window opens during `helm upgrade` / sync as soon as the first incoming routing pod becomes Ready and closes when cutover finishes switching pool selectors to build B. It covers the remainder of the serial in-place routing rollout (bounded up to a 1,800-second ceiling when HPA-scaled routing tiers carry long drain grace periods), the route-extension / policy / composition-plan readiness gates, pool HPA warm-up and `/readyz` capacity verification, and—on GKE—the NEG backend warm-up overlap (at least 30 seconds of consecutive healthy checks, up to a 5-minute polling budget). Design middleware side effects to be idempotent and leave headroom in strict rate limits for deploy windows.

### Routing-service drain

The routing pod's `preStop` hook withdraws `/readyz` through a loopback-only
`POST /drain`, then keeps serving middleware callouts for the target's `preStop` drain
(120 seconds behind a GKE load balancer, 15 seconds behind Envoy Gateway; see
[rollout timings](./configuration.md#pod-drain-and-rollout-timings)) while endpoint
removal propagates. `/healthz` stays live during this interval. SIGTERM then closes
HTTP/2 sessions gracefully, allowing accepted callouts up to 30 seconds to finish.
Incomplete handshakes and remaining connections are closed at that deadline.

GKE checks HTTP readiness on port 8081 using `<release>-routing-ready-hc`; the
routing backend has a 60-second connection drain timeout. The registration Job
reconciles both settings and leaves an already-correct backend unchanged. The old
`<release>-routing-hc` TCP check remains until `destroy` removes it.

For an existing GKE installation, re-run `init` with the original infrastructure
options before deploying this upgrade. This updates the deployment identity's
custom role with `compute.healthChecks.get`, `create`, `update`, and `useReadOnly`
permissions. Then rebuild and deploy to install the readiness probes, NetworkPolicy,
and registration Job. A rollback to an older routing image retains its original
sleep behavior; that image cannot withdraw readiness through `/drain`.

For any deployment that sits behind an outer reverse proxy or CDN rewriting `Host`
to an internal origin name and relying on `x-forwarded-host` for the public host,
set `trustForwardedHost: true` in `adapter.config.mjs` (see
[forwarded host trust](./configuration.md#forwarded-host-trust)) before deploying
this upgrade — `x-forwarded-host` is now overwritten from `:authority` / `Host`
by default.

### Node drains and PodDisruptionBudgets

Each pool and the routing service get a PodDisruptionBudget with `maxUnavailable: 1`, so a node
drain, node upgrade or autoscaler scale-down evicts their pods one at a time and waits for the
replacement to become Ready before taking the next. The pool budget selects both builds of a
pool on purpose: during a cutover, and while a retained standby replica exists, the pods of
either build count toward the same budget, so evictions stay serialized across them and none is
allowed while a scale-up is still short of Ready.

A pool or routing tier running a single replica can be drained, and is unavailable until its
replacement is Ready. Set `scaling.min` to 2 or more for anything that must stay up through
node maintenance. Pods that are not Ready can always be evicted, so a crashlooping pod never
holds a node drain hostage.

One consequence of counting both builds: a build that failed its gates and was left in place
still asks for replicas, so its unready pods use up the budget and the serving build's pods
cannot be evicted until it is gone. If a node drain stalls after a failed deploy, scale the
failed build's Deployments to zero (`kubectl scale deployment -n <namespace> -l
app.kubernetes.io/name=<release>,app.kubernetes.io/version=<failed build> --replicas=0`) or run
the next deploy, which replaces them.

### Long-lived requests during cutover

A cutover changes where **new** connections go; it cannot move a live TCP connection or an
in-memory handler from one pod to another. Existing connections remain on the previous pod while,
after the selector change has propagated through the data plane, new connections select the new
build. The previous pod first receives Kubernetes' `preStop` window, then SIGTERM; on SIGTERM it
stops readiness and new work, closes idle keep-alives, and gives active protocols a drain window
of 60 seconds by default. The termination grace period leaves a 30-second cushion after the
`preStop` and application drain phases: 210 seconds for a 120-second `preStop` behind a GKE load
balancer, 105 seconds for the 15-second `preStop` used elsewhere. Both numbers are
[configurable](./configuration.md#pod-drain-and-rollout-timings), and the application drain
follows them: it is the time left after `preStop` minus that cushion, so a shorter grace period
shortens it and a longer one extends it.

The terminal behavior is protocol-specific:

- A finite HTTP/RSC stream may use the full application drain window. If it still has not
  completed, the adapter resets it; ending it normally would make a truncated representation look
  complete. The client must retry requests for which that is safe.
- An SSE response may use the full window, then receives a clean EOF so `EventSource` can
  reconnect. Durable continuity remains an application contract: send `id:` fields, resume from
  `Last-Event-ID`, keep replayable events in shared storage, and emit comment heartbeats more
  frequently than every proxy/CDN idle timeout. The adapter does not fabricate events or migrate
  process memory.
- An established WebSocket may use the full window, then receives close code `1001` (going away)
  before bounded forced teardown. Clients should reconnect with jittered backoff and send an
  application cursor/session token when missed state matters. Cross-pod topics and replay require
  shared pub/sub or storage; socket state itself is not transferable.
- A WebSocket **tunnelled to another pool** of the same build is the one qualified case: the pod
  relaying it does not own its framing, so it may only write a close frame where the relayed byte
  stream sits between frames. It checks: an idle tunnel — the ordinary case, and the only one for a
  tunnel that never carried a frame — gets the same clean `1001`. A tunnel caught mid-frame gets
  nothing injected, because a `1001` written there would land inside the payload the frame's header
  already promised. Such a client sees the owning pool's own `1001` relayed only if that pool is
  draining at the same moment (a full-build rollout drains every pool, but a per-pool HPA
  scale-down or single-pod eviction does not), and otherwise an abnormal closure — which is what
  the reconnect guidance above already requires. `tunnelled=` on the drain-complete line counts the
  tunnels that could not be given a `1001`; a persistent non-zero value under scale-down is the
  signal that clients are ending on close code 1006.

For long streams through Envoy, set `requestTimeout: "0s"` on `gatewayApiExposure` or
`httpRouteExposure`. This disables Envoy's 15-second total route deadline. Configure
`streamIdleTimeout` separately if stalled streams must expire; Envoy Gateway can disable
the default idle deadline too when the request timeout is zero. Omitting the option leaves the controller's default.
See [streaming and request timeouts](./targets.md#streaming-and-request-timeouts).
Other exposure layers supplied by an operator need equivalent streaming and WebSocket behavior.
Provider-specific GKE backend draining/timeout policy is not changed by this portable contract.

This is graceful degradation, not an exactly-once guarantee. An involuntary node loss, process
crash, exhausted grace period, or abrupt load-balancer reset can still break a connection without
EOF/1001. Application-level IDs, idempotency, replay, and reconnect logic are what make those
failures recoverable.

### Retaining resources during an acceptance exercise

`deploy --skip-cleanup` keeps outgoing build capacity, its autoscalers, superseded
build resources and retired managed-cache resources after a successful cutover.
`rollback --skip-cleanup` likewise leaves the rolled-away build running. Readiness,
traffic switching and state commits still run normally. Default behavior is unchanged.

Retained workloads and caches continue to incur costs. This flag does not prevent Helm
from removing resources deliberately omitted from a changed chart; review the chart
before a deployment that must preserve all existing resources. It applies to the CLI's
post-cutover cleanup, not GitOps pruning or `destroy`. A later deployment without the
flag resumes normal cleanup. Use it explicitly on both legs of a retention exercise.

## Rollback

`npx adapter-k8s rollback` returns to the previous build: pools scale back up, the routing tier reverts to that build's image and manifest snapshot, and the Service selectors patch back. It is symmetric—running it again rolls forward. Recovery takes the routing image, dispatch Secret reference, and architecture from the live routing Deployment or its retained ReplicaSets, verifying controller ownership by Deployment UID. ConfigMap state cannot authorize a replacement image. Missing or conflicting workload history stops recovery before the routing Deployment changes. Keep the Deployment’s revision history (Kubernetes defaults to 10 retained revisions); deleting or recreating the Deployment also removes that rollback evidence. A legacy tag is usable only when workload history records it, with a warning that the tag may have moved.

The routing pod refuses to start on a manifest that does not match its own image, so a mismatched image/manifest pair fails loudly rather than serving another build's route classification.

### Why not `helm rollback`

Use `npx adapter-k8s rollback`, not `helm rollback`. Helm revisions are reconciliation snapshots captured before the adapter's verified Service-selector cutover, not application release checkpoints. A raw Helm rollback does not restore adapter state, routing state, pool capacity, or CDN state, and can restore a pre-cutover stable Service selector. On Helm 4 it can also conflict with HPA-owned Deployment replicas; `--force-conflicts` bypasses that conflict but does not make the rollback safe.

## Destroy

`npx adapter-k8s destroy` tears down **release-scoped** resources and keeps **shared infrastructure**, reporting what it retained:

- Removed:
  - The Helm release.
  - The previous build's pool Deployments/HPAs/Services (kept until now as rollback targets).
  - Routing-manifest and composition-plan snapshot ConfigMaps.
  - The per-build internal-dispatch Secrets. They carry `helm.sh/resource-policy: keep` on purpose—a build's secret must outlive the upgrade that renders the next build's—so `helm uninstall` deliberately does not remove them, and destroy must.
  - On GKE, release-scoped cloud resources: the managed Memorystore instance, traffic extension, backend service, health check, static address, and the release's IAM identities.
- Retained and reported: the cluster itself, the Artifact Registry repository, and managed certificates—infrastructure that other releases (or the next `init`) share.

Kubernetes cleanup is exact: every object recorded in the composition plan is independently checked for its release ownership label before deletion, so destroy cannot take out objects a different release owns. `--dry-run` prints every command without executing.

## Doctor

`npx adapter-k8s doctor` health-checks the whole stack: prerequisites (`kubectl`, `helm`, a container runtime, `gcloud` where the target needs it), cloud resources, Kubernetes state, load-balancer backend health, and per-host DNS + TLS. If the release has HPAs, it also warns when `metrics.k8s.io/v1beta1` is unavailable; fixed-replica releases do not require that API. Checks come from the composition plan's diagnostics, so a portable target is not probed for GCP resources. For an Envoy Gateway the app attaches to, it also checks two settings the app's chart cannot control: that escaped slashes are kept (`escapedSlashesAction: KeepUnchanged`), and that no Gateway-level BackendTrafficPolicy enables Zstd, which stalls streamed responses (see [shared gateways](./targets.md)). Both are warnings, never failures. It also compares CPU architectures with the cluster's nodes, because every pod is pinned to its build's `kubernetes.io/arch` and stays Pending when no node has it. It reads the release's live Deployments and the serving build's recorded platform, so it still reports a deploy that failed before committing any state, and it warns when the local build targets an architecture no node has. Failures print a concrete fix command where one exists.

## Deploy state

State (current build, previous build) lives in two places, and the newer wins:

- `.k8s-adapter/state.json` locally (variant-scoped—see [config variants](./configuration.md#config-variants); sharing one state file across deploy targets could repoint one cluster's Services at a build that only ever existed on another).
- A cluster ConfigMap (`<release>-adapter-state`), so state survives the local checkout and multiple operators.

Every successful write bumps a monotonic generation counter, and reads take the newer of the two copies. This ordering matters: unconditionally preferring the ConfigMap once turned a failed-write recovery into a second outage, because the re-run read stale state and patched the active Service selector onto a build already scaled to zero.

State is committed only after cutover—an interrupted deploy leaves the previous build serving. Deploy re-reads the committed generation before Helm and again at the last read-only point before Service selectors change; a concurrent promotion aborts instead of moving traffic from stale state.

## See also

- [Targets](./targets.md) — what the composition plan contains
- [CI/CD](./ci-cd.md) — replicating deploy and the cutover without the CLI
- [Verification](./verification.md) — how rollback and cutover are tested
- [SECURITY.md](../SECURITY.md) — image provenance, dispatch-secret lifecycle

### Managed cache names across namespaces

New managed caches for non-default namespaces include a hash of the namespace and release name. Existing deployments in `default` keep their cache name. For a non-default deployment using the older release-only name, switch to BYO Valkey or retire the legacy instance before provisioning a new managed cache. Check whether other releases still use the legacy instance before retiring it.
