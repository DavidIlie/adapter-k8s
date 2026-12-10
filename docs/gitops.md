# GitOps: `adapter-k8s emit`

`adapter-k8s emit` (alias: `adapter-k8s deploy --render-only`) runs the pipeline-safe subset of `deploy`—build fingerprints, image build/push, registry digest resolution, collision guards—with **no cluster contact at all**, and writes a hydrated, committable bundle:

```
.k8s-adapter/gitops/
├── chart/               # the chart, verbatim, minus secret templates (--secrets external, default)
├── values/values.yaml   # digests pinned, registry/tag set, CIDRs from config,
│                        #   activeBuildId pinned to the PREVIOUS build (cutover.mode: none)
├── manifests/all.yaml   # local `helm template` output, for raw-YAML appliers (skipped, with a
│                        #   note, when helm is absent or with --manifests skip)
├── secrets/             # --secrets sops only: the secret manifests, SOPS-encrypted (*.sops.yaml)
├── emit-metadata.json   # adapterVersion, buildId, previousBuildId, digests, cdnTag, pool
│                        #   topology, platforms
├── renovate.json5       # update-bot fence (copy source — see "Renovate and image automation")
└── README.md            # cutover model + required Secret names/keys + update-bot fence
```

A Helm-based reconciler (Flux `HelmRelease`, Argo CD Helm source) reads `chart/` + `values/` and never the pre-rendered `manifests/all.yaml`, which roughly doubles every bundle PR's diff. Pass `--manifests skip` to leave it out. `emit-metadata.json` records `adapterVersion`, the `@next-community/adapter-k8s` version that ran during `next build` (stamped into `build-metadata.json` by the adapter itself), so a committed bundle says which adapter produced it.

When the config sets `imagePullSecrets` (private registries—see [configuration.md](./configuration.md#registry-pull-auth)), every pod spec in the bundle references those Secrets and the README lists them as an operator prerequisite: they must exist in the target namespace before the bundle is applied, delivered by your secrets flow—the bundle never carries them.

Design and rationale: [plans/gitops-deployment-strategies.md](../plans/gitops-deployment-strategies.md). Two cutover models ship today: `cutover.mode: none` (the default—promotion stays out-of-band, below) and `--cutover job` (the [in-cluster cutover Job](#in-cluster-cutover---cutover-job), which promotes inside the target namespace after the same gate battery `deploy` runs). A copy-ready Flux recipe is included below; an equivalent generated Argo CD recipe remains future work.

## ⛔ The drift hazard, first

**Do not point an auto-syncing reconciler (Argo CD `automated` + `selfHeal`, Flux drift detection) at this bundle without selector ignore rules—under EITHER cutover mode.** The bundle renders the stable Services' selectors at the _previous_ build; the cutover that repoints them is a live-object patch (out-of-band under `mode: none`, the in-cluster Job's under `mode: job`—the bundle itself never moves traffic). A reconciler that "corrects" the selector after the promotion repoints production traffic at a build that has been scaled down—**this reverts a verified cutover onto an empty Deployment and the site 503s.** Measured live, not hypothesized (2026-08-10 audit, [design doc §3.1](../plans/gitops-deployment-strategies.md)): with auto-sync + selfHeal, Argo CD reverted a post-cutover selector in **~2.4 minutes** with the Application still reporting "Synced"—the stable Service drained to **zero endpoints** because the reverted-to build was parked at 0 replicas. A plain no-op `helm upgrade` (what Flux's helm-controller does every interval) reverted it **immediately**. HPA warm-up bounds and routing-image rollback patches were reverted identically; `--field-manager=helm` offers no protection.

Hand-write the ignore rules, and target Services **by name, not by label** (Helm rewrites the `managed-by: adapter-k8s-active` label on live objects, so a label selector matches nothing and silently reverts every cutover):

```yaml
# Argo CD Application — one entry per pool, plus -origin
syncPolicy:
  syncOptions: [RespectIgnoreDifferences=true]
ignoreDifferences:
  - kind: Service
    name: <release>-<pool>
    jsonPointers: [/spec/selector]
```

```yaml
# Flux HelmRelease driftDetection — same names, kind + name, never labelSelector
driftDetection:
  mode: enabled
  ignore:
    - target: { kind: Service, name: <release>-<pool> }
      paths: [/spec/selector]
```

**Pool replica counts.** Under `cutover.mode: job` the pool Deployments render no `spec.replicas`: the HorizontalPodAutoscaler owns the count, so a sync never scales a pool back to its floor, and the cutover Job refuses to promote a build below that floor or below the outgoing build's live count. Under `cutover.mode: none` the Deployments do render `replicas` (the HPA floor), so an auto-syncing reconciler must also ignore `/spec/replicas` on `Deployment`, or it will scale busy pools back down on every sync:

```yaml
# Argo CD, cutover.mode: none only
ignoreDifferences:
  - kind: Deployment
    jsonPointers: [/spec/replicas]
```

**The kind-wide variant is the safe default**: ignore `/spec/selector` on every `Service` (omit `name`). It is coarser but costs nothing—the versioned Services are never patched, so ignoring their selectors changes no behavior—and unlike the by-name list it does not need updating when a later bundle adds a pool. A pool added without its ignore entry is unprotected, and the drift hazard above returns for exactly that pool's Service.

```yaml
# Argo CD, kind-wide (the safe default)
ignoreDifferences:
  - kind: Service
    jsonPointers: [/spec/selector]
```

Argo additionally shows Gateway API objects (HTTPRoute, EnvoyExtensionPolicy) as perpetually OutOfSync: the apiserver defaults `group`/`kind`/`weight` onto `backendRefs` that the rendered JSON omits. This is cosmetic—do not "fix" it by enabling selfHeal; add `ignoreDifferences` entries for those defaulted fields if the noise matters.

## ⛔ Prune deletes your rollback target

The parked previous build's objects (Deployment, HPA, dispatch Secret, manifest snapshot) are **not in the new bundle's rendered manifest**. Argo CD with `prune: true` deletes them on the first sync—including, observed live in the same audit, **the still-serving previous build's Deployment while the stable Service still selected it** (endpoints not-ready, pods Terminating, mid-outage). The keep-annotated dispatch Secret, manifest snapshot, and composition-plan ConfigMap were deleted too: Helm honors `helm.sh/resource-policy: keep`; Argo's prune does not.

Two mechanisms close this, both shipped:

- **`adapter-k8s migrate`** — run it ONCE against any release with imperative deploy history, _before_ enabling a pruning reconciler. Builds deployed by the imperative CLI carry no prune-protection annotations at all, so the _first_ pruning sync deletes your rollback target; `migrate` annotates the live retained set (per-build Deployments/Services/HPAs, dispatch Secrets, snapshot and plan ConfigMaps, the state ConfigMap) with all three engines' protections, is idempotent, and exits nonzero if anything could not be annotated.
- **Keep-at-birth rendering** — under `cutover.mode: job` every per-build resource in the bundle carries `helm.sh/resource-policy: keep`, `argocd.argoproj.io/sync-options: Prune=false`, and `kustomize.toolkit.fluxcd.io/prune: disabled` from its own bundle onward, so the sync that applies build N+1 cannot prune build N out from under the stable Services.

Under `cutover.mode: job` the in-chart Secret/ExternalSecret and per-build ConfigMap templates render the Argo/Flux prune annotations too (Argo ignores Helm's `keep`, so `keep` alone did not protect them). Mode-`none` charts stay byte-identical and carry Helm's `keep` only—if you point a pruning reconciler at a mode-`none` bundle, keep prune disabled for those kinds or re-run `migrate` after each sync.

## ⛔ Renovate and image automation

Nothing inside the bundle may be independently updated—it is a build artifact of one `emit` run, and the routing tier refuses a manifest that does not byte-match the digest baked into its own image (the manifest-digest check, fail-closed by design). A bot edit to any image tag/digest field in the bundle—Renovate's `helm-values` manager, Flux image-automation's `$imagepolicy` markers—desyncs that check and **crashloops the routing pod after automerge**. Point Renovate and Flux image-automation at your **app repo** (where the next build runs), never at bundle contents; new images reach the cluster via the next `emit`, which replaces the directory wholesale.

The bundle ships a `renovate.json5` fence at its root. Renovate does not auto-discover config at that path—it is a **copy source**: merge its entry into your repo's existing Renovate config (note `ignorePaths` _replaces_ Renovate's defaults when set, so keep your existing entries alongside it):

```json5
"ignorePaths": [".k8s-adapter/gitops/**"]
```

Config variants emit to `.k8s-adapter/gitops.<variant>/`; the bundled fence carries the matching path.

## In-cluster cutover (`--cutover job`)

`adapter-k8s emit --cutover job` renders the same bundle with three additions in the chart—a per-build-named **cutover Job**, its namespace-scoped ServiceAccount/Role/RoleBinding, and a per-build emit-metadata ConfigMap the Job mounts—and flips the stable Services to render their selectors at the _previous_ build with an `adapter-k8s.io/cutover: pending` annotation. The sync stands the new build up **without moving traffic**; the Job then runs the SAME gate battery imperative `deploy` runs (exact-version rollout waits, ext_proc registration/policy acceptance, HPA warm-up to the outgoing build's live capacity, per-pool `/readyz`) and only then patches the selectors, commits the state ConfigMap (cluster-only mode), and parks the previous build. On promotion the Job clears the annotation (absent = promoted; a value-writing "complete" is not expressible under server-side apply — any Update-owner value conflicts with the next sync's re-stamp); the next bundle's sync stamps `pending` again, which is again true for that bundle's build.

Operational notes:

- **It is a plain `batch/v1` Job**—no Argo hook or sync-wave semantics required (Flux has none). Its per-build name is the idempotency key: a no-op re-sync finds the completed Job and does nothing, and a re-created pod for an already-promoted build logs "already promoted" and exits 0 without touching HPAs.
- **A gate failure restores the edge first, then exits nonzero** (the reconciler reports a failed Job), and records the build in the state ConfigMap's `failedPromotions` — the **poison pill**. Reconciler retries then refuse cheaply (one short-lived pod, no HPA warm-up wobble) until you fix the build and emit a new one, or override deliberately with `cutover.forcePromotion: true` (which renders the Job under a `-force` name — Jobs are immutable, so the override could not otherwise re-run beside the original failed Job). The pill clears on the next successful promotion. Find the pods with `kubectl logs -l app.kubernetes.io/component=cutover-job -n <ns>`.
- **Run cutover Jobs in one namespace per trust boundary.** The Job needs discovery and garbage-collection rights for resources whose names are only known at runtime. Cluster administrators should treat anyone who can change the Job or its image as trusted with that namespace. The Role scopes traffic-selector changes to the emitted release. Dynamic workload and Secret access is namespace-wide, with the adapter checking the live release identity before use. Standby asset retention also needs pod exec access to verify that the signed index reached the serving pods.
- **GKE cutover uses Workload Identity.** Re-run `adapter-k8s init` on an existing adapter-provisioned release to create and bind the dedicated cutover identity. For externally provisioned GKE, enable Workload Identity on the cluster and node pools, bind the rendered `*-cutover-sa` to its annotated Google service account, and grant that account the permissions in `CUTOVER_CLOUD_PERMISSIONS` from the adapter's init code. Rebuild the cutover image before emitting a GKE bundle so it uses the Google Cloud REST API with the pod identity.
- **`cutover.image` is required at emit time, by digest.** `emit --cutover job` refuses to render a bundle without a digest-pinned image (`--cutover-image <name@sha256:…>` or `ADAPTER_K8S_CUTOVER_IMAGE`)—the chart-default tag is neither published nor immutable. Build it from this repo's [docker/cutover-job.Dockerfile](../docker/cutover-job.Dockerfile) after `npm run build`. The Dockerfile deliberately requires `KUBECTL_VERSION`: choose a release within one minor of the target API server, and build for the cluster node architecture (not the workstation's). For an amd64 Kubernetes 1.35 cluster, for example: `docker build --platform=linux/amd64 --build-arg KUBECTL_VERSION=v1.35.7 -f docker/cutover-job.Dockerfile -t <registry>/adapter-k8s-cutover:<version> .`. Push it, resolve the registry digest, and pass that digest to emit. The same Dockerfile and built `dist/` are included in the npm package, so an installed copy can be used as the build context too.
- **Prerequisite for existing releases:** run [`adapter-k8s migrate`](#-prune-deletes-your-rollback-target) once before pointing a pruning reconciler at a release with imperative deploy history.
- **Selector ignore rules are still required** (see [the drift hazard](#-the-drift-hazard-first)): the bundle renders selectors at the previous build, so a self-healing reconciler reverts the Job's promotion exactly as it reverts an out-of-band one.
- **Composed-target readiness is part of the gate battery.** For composed-target bundles the Job loads the per-build composition-plan ConfigMap and verifies owned Gateway and HTTPRoute conditions, shared-parent HTTPRoute conditions, optional Certificate readiness, and origin Service endpoints before promoting; a missing plan ConfigMap is a refusal, not a skip. Its namespace Role is generated from those checks, so a new namespaced CRD gets only the required read verb. `emit --cutover job` rejects a readiness reference with no namespace or a different namespace instead of silently widening the Job to a ClusterRole. Kubernetes Ingress has no portable standard readiness condition, so controller-specific Ingress status remains an operator check. (Provider-ingress bundles render no plan and promote on the base battery.)
- **Adding or renaming pools (`establishedPools`).** On the legacy ingress path (`provider.gke` / `provider.generic`), a newly added pool's stable `<release>-<pool>` Service selects the outgoing build (zero pods) until cutover flips selectors. To prevent pre-cutover 503s, `emit` pins `values/values.yaml`'s `establishedPools` to the previous build's pools so the new pool's path-prefix and `x-upstream-pool` rules are withheld—and a newly added catch-all pool falls back to an established pool rendered by the chart—until the **next built bundle** (a same-build re-emit reuses `previousPoolTopology` and reproduces the withheld route). While withheld, requests for the new pool land on an established pool, which resolves locally and proxies to the owning pool's versioned Service within its own build (one extra hop; when the catch-all pool itself is new, every unmatched request crosses that established pool's pods and HPA until the next build promotes the new topology). Because GitOps sync prunes removed pools' stable Services, the catch-all fallback only picks pools that are **both** established and rendered by the new chart (e.g. `A {web, api} -> B {app, api}` falls back `/` to `api`). If **no** pool name overlaps between builds (`A {oldpool} -> B {newpool}`), `emit` warns and the catch-all targets the incoming catch-all pool Service (bounded 503 window from sync until E1 rather than referencing a pruned Service); keep at least one pool name across the transition for zero-downtime GitOps pool renames.
- **Known gap** (tracked on the PR): CDN invalidation from inside the pod needs a workload identity—it fails non-fatal today.

## ⛔ Rolling back: NEVER `git revert` a bundle PR

**Never `git revert` a committed GitOps bundle PR.** Reverting build B's PR back to build A's bundle fails in three ways:

1. **The cutover Job never runs.** Build A's bundle names its cutover Job `<release>-cutover-<hash(A)>`, which **already ran and completed** when A originally deployed. Kubernetes Jobs are immutable, so Flux/Argo sees the completed Job and skips cutover completely.
2. **Helm resets selectors onto a deleted build.** Build A's `values/values.yaml` pins `previousBuildId` to the build _before_ A (which post-cutover GC already deleted). Re-applying A's bundle without selector ignore rules drains stable Services to zero endpoints immediately.
3. **SOPS prune can delete the serving dispatch Secret.** Reverting replaces `secrets/` with A's files while build B is still serving, allowing a pruning Kustomization to delete B's dispatch Secret before traffic moves off B.

Instead, emit a **forward rollback bundle** with `emit --rollback-to <buildId>`:

```bash
# Split app/cluster repos (point --previous-bundle at the currently committed bundle):
npx adapter-k8s emit --rollback-to <previousBuildId> \
  --previous-bundle ../cluster-repo/kubernetes/apps/<namespace>/<release>/app/bundle

# Monorepo (reads the committed bundle in .k8s-adapter/gitops/ directly):
npx adapter-k8s emit --rollback-to <previousBuildId>
```

Copy `.k8s-adapter/gitops/` wholesale into the cluster repo and open/merge the PR just like a normal deploy. What the forward rollback bundle does:

- **Offline preflight (`emit`):** verifies the prior bundle is `--cutover job`, confirms `<buildId>` is not already serving, refuses if `<buildId>` is not the retained `previousBuildId` recorded in the prior bundle (older builds were already deleted by post-cutover cleanup — re-deploy them as a fresh forward build instead), refuses if the pool topology changed between the two builds (re-deploy `<buildId>` as a fresh forward build so Helm renders the full stable Service set), and verifies rollback capability (`rollback-v1`) against the cutover Job image's immutable OCI labels (`dev.adapter-k8s.cutover.contract-version="2"`, `dev.adapter-k8s.cutover.capabilities="rollback-v1"`, baked by `docker/cutover-job.Dockerfile`) bound to its canonical `sha256:...` digest. For multi-arch OCI image indexes / Docker manifest lists, every runnable child platform manifest must positively declare `rollback-v1` (non-runnable BuildKit `unknown/unknown` attestation descriptors are skipped) before the index digest is accepted or cached. Positive OCI label evidence (via live `crane`/`skopeo`/`docker buildx imagetools` manifest inspection, single-platform local `docker`/`podman` inspect with a confirmed image-manifest descriptor, or prior OCI-verified metadata for that exact digest) is required by default; images (or any runnable child platform in an index) whose OCI labels omit `rollback-v1` are refused unconditionally, and renaming/mirroring a repository for an unverified prior digest is also refused. For genuinely air-gapped environments, `--allow-unverified-cutover-image` explicitly opts into trusting an operator-supplied `--cutover-image` with a strictly distinct digest (still refusing verified-legacy images and same-digest aliases).
- **Safe sync & atomic staging:** assembles and validates the complete replacement bundle (including `helm template`) in a temporary sibling before swapping it into place (leaving the prior bundle intact on render errors), preserves the currently serving build's chart resources and `secrets/` (writing inline `manifests/all.yaml` mode `0600`), pins `values/values.yaml` selectors to the currently serving build (so sync never moves traffic early), bumps `Chart.yaml` to a strictly fresh SemVer version (`0.1.0-rb<seq>-...`) so Flux `HelmRelease` reconciles it, and renders a **fresh** cutover Job + emit-metadata ConfigMap name distinct from every prior deploy or rollback.
- **In-cluster rollback Job:** verifies LIVE in the cluster that cluster state matches BOTH ends of the transition (`buildId === fromBuildId` and `previousBuildId === toBuildId`), that every stable Service (including `<release>-origin` for composed targets) exists and matches all three selector labels (`app.kubernetes.io/name`, non-empty `app.kubernetes.io/component`, and `app.kubernetes.io/version`) for `fromBuildId`, and that every retained Deployment, dispatch Secret, and composition-plan ConfigMap still exists **before mutating anything** (refusing with traffic untouched if any check fails). Note that the Job runs after Helm/GitOps reconciliation, so the documented `/spec/selector` ignore rules remain mandatory — without them, a reconciler that owns Service selectors can mutate live selectors during sync before a stale Job rejects a mismatched build. Once verified, the Job scales `<buildId>` back up to the serving build's live capacity, recreates/widens HPAs, verifies `/readyz` + composition readiness, reverts the routing edge from trusted ReplicaSet history, flips stable Service selectors, swaps cluster state (`buildId: A, previousBuildId: B`), and parks the outgoing build.
- **Forward bookkeeping:** `emit-metadata.json` records `buildId: <target>` and `previousBuildId: <outgoing>`, so the next normal forward deploy (build C) or a symmetric roll-forward (`emit --rollback-to <outgoing>`) works without manual state edits. (On releases with an ext_proc routing tier and Flux `driftDetection` / Argo `selfHeal` enabled, also ignore `/spec/template` on Deployment `<release>-routing-service` or follow up with a fresh forward build once stabilized.)

## Workflow (Mode 0 with rendered inputs)

1. CI: `npx adapter-k8s emit` (or `next build` → `npx adapter-k8s emit --skip-build`) → commit `.k8s-adapter/gitops/` (or copy it into a deploy repo, replaced wholesale per release).
   - **Default (always build):** `adapter-k8s emit` always runs a fresh nonce-verified `next build`.
   - **Explicit reuse (`--skip-build`):** operator asserts the existing `.k8s-adapter/output/` build is current. `emit` keeps its `<distDir>/BUILD_ID`, adapter output, and target-fingerprint checks (refusing mismatches).
2. Apply the bundle: `helm upgrade --install <release> chart/ -n <namespace> -f values/values.yaml`, or `kubectl apply -f manifests/all.yaml`. This stands the new build up **without repointing traffic**. Before a `helm upgrade` over a serving release, perform the [retention steps from ci-cd.md](./ci-cd.md#retention-helm-upgrade-deletes-your-rollback-target-unless-you-keep-it)—otherwise the upgrade prunes the serving build's Deployment out from under the stable Services.
3. Cut over per [docs/ci-cd.md](./ci-cd.md): verify `/readyz` per pod, then patch the stable Service selectors—or run `adapter-k8s deploy` from a credentialed machine, which performs the full gate battery.

Mode `none` is exactly the ci-cd.md flow with rendered inputs: emit replaces the build/push/digest/values steps, and the cutover, retention, and rollback commands documented there apply to the bundle unchanged.

## Previous-build semantics (fail-closed)

The bundle's `activeBuildId` pins to the previous build, so emit must know it:

1. `--previous-bundle <path>` — the prior bundle in **another checkout** (split app/cluster repos, below). Authoritative when given: the same-repo lookup is skipped, and a missing or unreadable path is a hard error (printing the exact `--first-deploy` command to run instead if this is a genuine first deploy)—never a fallback.
2. `--previous-build <id>` — explicit bare id.
3. Otherwise the prior bundle's `emit-metadata.json` in `.k8s-adapter/gitops/` (the monorepo CI flow: the last committed bundle is checked out).
4. Otherwise emit **refuses** before building, printing the exact `--first-deploy` command to run instead. "No prior bundle found" is _not_ "first deploy"—a shallow, sparse, or wrong-directory checkout looks exactly like a first deploy, and rendering first-deploy semantics against a serving cluster pins the selectors at the unverified new build. Assert a genuine first deploy explicitly with `--first-deploy`.

A present-but-corrupt prior bundle is an error, never a first deploy. Re-emitting the same build (pass `--skip-build`, because default `emit` always runs a fresh `next build` with a new build ID) reuses the prior bundle's own previous-build pointer, so re-emits are byte-idempotent (the re-emit diff is the audit for chart determinism). `--previous-bundle` contradicts `--first-deploy` (one names a prior bundle, the other asserts none exists) and `--previous-build` (two sources of truth); either pair is refused.

## Split app/cluster repos (`--previous-bundle`)

When the app repo runs CI/`emit` and a separate cluster repo holds the committed bundles, the same-repo lookup never finds a prior bundle—every emit would look like a first deploy and refuse. Point emit at the cluster-repo checkout instead:

```yaml
# app-repo CI (shape, not a literal workflow)
- checkout: cluster-repo # e.g. into ../cluster-repo
- run: npx adapter-k8s emit \
    --previous-bundle ../cluster-repo/apps/myapp/.k8s-adapter/gitops
- run: | # replace the cluster repo's bundle WHOLESALE
    rm -rf ../cluster-repo/apps/myapp/.k8s-adapter/gitops
    cp -R .k8s-adapter/gitops ../cluster-repo/apps/myapp/.k8s-adapter/gitops
- commit + PR against cluster-repo
```

The path may name the bundle directory or its `emit-metadata.json` directly (relative paths resolve against the project directory). The foreign bundle passes the **same** validation battery as a same-repo one—wrong release, wrong namespace, newer `emitVersion`, or corrupt JSON are refusals, and its `previousDefaultPool` is consumed identically on a re-emit of the same build. The flag is fail-closed in the direction that matters for CI: a wrong path (or a checkout step that silently didn't run) is a hard error, never silently treated as a first deploy. The genuine first deploy of a split-repo release uses `--first-deploy` with no `--previous-bundle`.

## Two-PR agent onboarding

For an existing application and a separately reconciled cluster repository, keep ownership and
authorization visible as two PRs:

1. **Application PR — prepare, do not deploy.** Add a reproducible adapter dependency and lockfile,
   wire `adapterPath`, add `adapter.config.*`, and optionally add the app repo's public-recipient
   `.sops.yaml` rule. Validate with `next build`. Keep `.k8s-adapter/*` ignored (only `.k8s-adapter/gitops/` and `.k8s-adapter/gitops.*/` are unignored for committable GitOps bundles) and do not push
   images or emit a cluster bundle from an unreviewed application diff. The PR description hands
   off the non-secret release facts: release, namespace, registry, hostname, platform, and variant.
2. **Cluster PR — build the reviewed commit, then integrate.** From the merged or explicitly named
   application commit, inspect the supplied kubeconfig read-only, recreate the ignored
   `infrastructure*.json`, build/push images, and run `emit`. Copy the bundle wholesale into a
   clean cluster-repo branch, then add the environment-owned Flux/Argo, SOPS, pull-secret, DNS,
   certificate/Gateway, and tunnel resources. Open the PR without applying or merging it; merge is
   the reconciler's deployment trigger.

The adapter package must be resolvable from a fresh application checkout. Never commit `npm link`,
an absolute `file:/Users/...` dependency, or a tarball path that exists only on the present laptop.
Until a public registry release exists, use one of the two supported
[private distribution recipes](#private-distribution) below; otherwise package distribution—not
Kubernetes—is the honest blocker to a mergeable first PR.

Prompt shape for PR 1:

> Read the installed `skills/configure/SKILL.md`. Inspect this project and the named kubeconfig
> read-only. Prepare and validate an application-only PR for adapter-k8s. Do not edit the cluster
> repo, push deployment images, emit a bundle, or deploy.

Prompt shape for PR 2:

> Read the installed `skills/deploy/SKILL.md`. Use this exact reviewed application commit and the
> cluster repo at `<path>` with kubeconfig `<path>`. You may edit the cluster repo and open a PR;
> do not merge it or mutate the live cluster. Generate the digest-pinned SOPS bundle and include
> every environment-owned DNS/Gateway/tunnel prerequisite discovered from existing apps.

## Private distribution

When consuming an unpublished commit or an internal fork of the adapter, two reproducible
distribution recipes are supported (both preserve `adapterVersion` in `build-metadata.json` and
`emit-metadata.json`, because the version is baked into the bundles at build time rather than read
by package name):

### Option A: Vendored tarball (`file:`)

1. From the reviewed adapter commit, optionally set a distinct prerelease version in `package.json`
   (e.g. `0.1.0-rc.1+<sha>`) so `adapterVersion` uniquely identifies the build, then run
   `npm run build && npm pack`.
2. Commit the resulting tarball under the app repository, e.g.
   `vendor/next-community-adapter-k8s-0.1.0-rc.1.tgz`.
3. Depend on it via a relative `file:` specifier in the app's `package.json` and refresh the
   lockfile (`npm install` / `pnpm install`):

   ```json
   {
     "dependencies": {
       "@next-community/adapter-k8s": "file:vendor/next-community-adapter-k8s-0.1.0-rc.1.tgz"
     }
   }
   ```

4. **Legacy / rollback Dockerfile:** if the application still maintains a legacy `Dockerfile`
   that runs `pnpm install` / `npm ci` inside Docker (for example, to preserve a rollback image
   from the same commit), copy the vendored directory **before** the install layer:

   ```dockerfile
   COPY package.json pnpm-lock.yaml ./
   COPY vendor ./vendor
   RUN pnpm install --frozen-lockfile
   ```

   Without `COPY vendor ./vendor`, the legacy Dockerfile fails on `file:vendor/...` from a fresh
   checkout even when `adapterPath` is gated off.

### Option B: Scoped GitHub Packages publish via npm alias

GitHub Packages requires the npm scope to match the owning GitHub user or organization
(`@<owner>/adapter-k8s`).

1. In your adapter publish job, set `name` to `"@<owner>/adapter-k8s"` and `version` to your
   release tag (e.g. `0.1.0-rc.1`), point `publishConfig.registry` at
   `https://npm.pkg.github.com/` (removing npmjs-specific `provenance: true` if publishing outside
   npmjs), run `npm run build` (baking `version` into `dist/`), and publish to GitHub Packages.
2. In the app repository's `package.json`, consume it under the canonical package name via an
   npm alias so every import and `NEXT_ADAPTER_PATH` stays unchanged:

   ```json
   {
     "dependencies": {
       "@next-community/adapter-k8s": "npm:@<owner>/adapter-k8s@0.1.0-rc.1"
     }
   }
   ```

3. Configure `.npmrc` for `@<owner>:registry=https://npm.pkg.github.com` with your read-packages
   token in CI. If a legacy Dockerfile runs `pnpm install` / `npm ci` inside Docker, pass the
   registry credentials as a BuildKit secret (`--secret id=npmrc,...`) rather than baking a token
   into an image layer.

## Flux recipe: a chart committed in the cluster repository

This is the portable split-repository shape for a Flux cluster whose existing `GitRepository`
source is named `flux-system`. Replace every `<...>` placeholder and keep the emitted bundle
whole—the chart, values, metadata, encrypted Secrets, and update-bot fence are one build artifact:

```text
kubernetes/apps/<namespace>/<release>/
├── ks.yaml
└── app/
    ├── kustomization.yaml
    ├── helmrelease.yaml
    └── bundle/                 # wholesale copy of .k8s-adapter/gitops/
        ├── chart/
        ├── values/
        ├── manifests/
        ├── secrets/            # --secrets sops
        ├── emit-metadata.json
        ├── renovate.json5
        └── README.md
```

Add `<release>/ks.yaml` to the namespace/category Kustomization that already discovers Flux
objects in your cluster repository. In repositories where the top-level Flux `Kustomization`
recursively discovers those objects, no additional parent entry is needed.

SOPS encryption happens in the app checkout **before** the bundle is copied. The simplest split-repo option requires **no `.sops.yaml` in the app repo at all**—pass the cluster's public age recipient directly (repeatable):

```bash
npx adapter-k8s emit --secrets sops --sops-age-recipient age1replace_with_the_cluster_recipient ...
```

`emit` encrypts `^(data|stringData)$` to those recipient(s) directly, ignores any unrelated parent `.sops.yaml`, and runs a fast pre-build dry-run encryption before `next build` or container builds so recipient or rule mistakes fail in seconds.

If you prefer managing recipients through a repo `.sops.yaml` file (or use KMS/PGP rules), the app repo's `.sops.yaml` must match the emitted source path, even when the cluster repo has its own rule for `kubernetes/**`. An age recipient is public and can safely be shared between the two configs:

```yaml
# app-repo/.sops.yaml
creation_rules:
  - path_regex: ^\.k8s-adapter/gitops/secrets/.*\.sops\.ya?ml$
    encrypted_regex: "^(data|stringData)$"
    key_groups:
      - age:
          - age1replace_with_the_cluster_recipient
```

`--sops-config ../cluster-repo/.sops.yaml` selects that file but does not rewrite the secret's
path for `creation_rules`; a cluster-only `path_regex: kubernetes/.*` still will not match the
app repo's `.k8s-adapter/gitops/secrets/...` path (and the pre-build dry-run will reject it
immediately before building).

For SOPS mode, reconcile the encrypted Secrets separately and make the application wait for
them. Pointing a Flux `Kustomization` directly at `bundle/secrets` is intentional: Flux generates
the small Kustomize file for that directory, while `app/kustomization.yaml` prevents it from trying
to parse the Helm chart and values as Kubernetes resources. The `sops-age` Secret must exist in
the same namespace as the `<release>-secrets` Flux `Kustomization`; many cluster repositories copy
it into each application namespace through a reusable component.

The example keeps the shared `GitRepository` in `flux-system` while the two `Kustomization`
objects and the `HelmRelease` live in the application namespace. It therefore requires both
kustomize-controller and helm-controller to allow cross-namespace source references. Clusters that
set `--no-cross-namespace-refs=true` must provide an equivalent `GitRepository` in the application
namespace and remove `namespace: flux-system` from each `sourceRef` below.

```yaml
# kubernetes/apps/<namespace>/<release>/ks.yaml
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: <release>-secrets
  namespace: <namespace>
spec:
  interval: 30m
  retryInterval: 1m
  path: ./kubernetes/apps/<namespace>/<release>/app/bundle/secrets
  targetNamespace: <namespace>
  prune: true
  sourceRef:
    kind: GitRepository
    name: flux-system
    namespace: flux-system
  decryption:
    provider: sops
    secretRef:
      name: sops-age
  wait: true
  timeout: 5m
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: <release>
  namespace: <namespace>
spec:
  interval: 30m
  retryInterval: 1m
  path: ./kubernetes/apps/<namespace>/<release>/app
  targetNamespace: <namespace>
  prune: true
  sourceRef:
    kind: GitRepository
    name: flux-system
    namespace: flux-system
  dependsOn:
    - name: <release>-secrets
  wait: true
  timeout: 195m
```

If `--secrets external` is used instead, omit the Secrets `Kustomization` and `dependsOn`, and
make sure the named `ExternalSecret` store and registry pull Secrets already exist.

```yaml
# kubernetes/apps/<namespace>/<release>/app/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ./helmrelease.yaml
```

```yaml
# kubernetes/apps/<namespace>/<release>/app/helmrelease.yaml
apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: <release>
  namespace: <namespace>
spec:
  interval: 30m
  timeout: 190m
  chart:
    spec:
      chart: ./kubernetes/apps/<namespace>/<release>/app/bundle/chart
      sourceRef:
        kind: GitRepository
        name: flux-system
        namespace: flux-system
      valuesFiles:
        - ./kubernetes/apps/<namespace>/<release>/app/bundle/values/values.yaml
  driftDetection:
    mode: enabled
    ignore:
      - target:
          kind: Service
        paths:
          - /spec/selector
```

The kind-wide Service ignore is deliberate and is safer than enumerating pool names: a later
bundle can add a pool without silently reintroducing selector drift. Do not set
`install.disableWaitForJobs` or `upgrade.disableWaitForJobs`; Flux must wait for the cutover Job.
Keep the chart's default `ChartVersion` reconciliation strategy. Every emitted build has a
build-specific `Chart.yaml` version, so a new bundle triggers an upgrade while an unrelated commit
elsewhere in the shared cluster repository does not. `Revision` is unsafe here: it turns every
repository commit into a Helm upgrade, which can reapply the chart's pre-cutover Service selectors.
The 190-minute timeout is the worked example below (three pools on GKE), and it must be
recomputed for your topology: an
overrun is not a benign retry. When the `HelmRelease` timeout fires mid-cutover, Flux marks the
release failed and — under the default `upgrade.remediation` — rolls it back, reapplying the
chart's pre-cutover Service selectors, while the cutover Job (which has no
`activeDeadlineSeconds`) keeps running and later patches those same selectors forward. That
split-selector state is what the cutover design exists to avoid.

Keep the `HelmRelease` timeout above the emitted Job's SEQUENTIAL gate budget:
`pools x 10m` (pool rollouts, awaited one at a time) `+ 30m` (the routing rollout, at its
ceiling) `+ 10m` (the ext_proc registration Job, GKE only; allow 1m for the generic policy gate)
`+ the composition-plan readiness budget` `+ 10m` (the readiness/capacity gate)
`+ GKE stable Services x 10m` (five minutes of backend warm-up per Service, plus another
five minutes to warm its original endpoints if a later Service fails)
`+ 30m` (edge recovery: when a gate fails after the routing tier has rolled, the Job rolls it
back to the previous build and waits for that rollout by the same derivation as the forward
one; omit this term when the target has no routing tier), then add at
least 10m for the bounded kubectl reads and patches between waits. The recovery term is not
optional padding: the gates are sequential, so a failure at the capacity gate arrives after
every earlier wait has already been spent, and the recovery runs on top of them. A timeout
sized for the success path alone fires in the middle of that recovery, which is the
split-selector case described above. Do not omit the composition
term: `waitForCompositionPlanReadiness` waits its distinct entries ONE AT A TIME, each with its
own deadline. Read `.k8s-adapter/output/composition-plan.json` and sum the `timeoutSeconds` of
the distinct entries in `operations.resources.readiness` and
`operations.routing.dataplane.readiness`; count `kubernetes-service-endpoints` as 120s and
`gcp-traffic-extension` as 600s because those two kinds carry fixed runtime defaults instead.
Identical entries present in both arrays are waited once. For example, three pools, GKE
registration, four distinct 10-minute composition checks, three GKE stable Services, edge
recovery, and the 10-minute command cushion need at least
`30 + 30 + 10 + 40 + 10 + 30 + 30 + 10 = 190m`, which is the `HelmRelease` timeout in the
example above; its parent Kustomization is five minutes longer.
Several of those numbers are worst cases rather
than typical ones: the routing gate and the edge recovery each derive their wait from that
tier's live replica count and rendered timings (10 minutes at the default HPA floor of 2,
reaching the 30-minute ceiling at 7 replicas on the GKE profile and at 12 on the shorter
non-GKE one), the capacity gate returns as soon as the pods are Ready, and a
pool rollout only spends its full budget if pods are slow to boot. Budget the ceiling anyway —
the failure mode above is worse than a long reconciliation. Keep the parent Kustomization timeout
larger than the HelmRelease timeout.

For every subsequent build, the app pipeline checks out the cluster repository, passes the old
`app/bundle` to `--previous-bundle`, replaces `app/bundle` wholesale, copies the emitted
`renovate.json5` ignore path into the cluster repository's root Renovate config, and opens a PR.
The PR is the review boundary; merging it is the deployment trigger. Never let Renovate or Flux
image automation edit files inside `bundle/` independently.

## Secrets

`--secrets external` (default): the bundle chart omits `internal-secret.yaml`/`valkey-secret.yaml` and emits `templates/external-secret.yaml`—ExternalSecrets gated on `externalSecrets.storeName` in values—plus a README table of the exact Secret names/keys the pods reference. Load the values into your store from the build output (the gitignored `chart/templates/internal-secret.yaml` holds the rendered dispatch secret). When `cache.existingSecret` is configured, no Valkey Secret or Valkey `ExternalSecret` is emitted under any `--secrets` mode (`external`, `sops`, or `inline`); pods reference the named operator-managed Secret (`url` required, `auth`/`ca` optional), and the bundle README documents it as an operator prerequisite.

`--secrets sops`: the same secret objects inline mode ships in-chart—the per-build dispatch Secret and, when the cache is enabled (without `cache.existingSecret`), the Valkey connection Secret—are written as plain YAML and encrypted through the `sops` CLI into `secrets/<name>.sops.yaml`. The chart omits the secret templates (like external mode); the encrypted files are applied by your GitOps engine's SOPS integration. Choose one of two recipient sources:

- **Direct age recipients (no `.sops.yaml` needed):** pass `--sops-age-recipient <age1…>` (repeatable). `emit` validates each public key, encrypts `^(data|stringData)$` to those recipients directly, and bypasses any parent `.sops.yaml` (`--config /dev/null`). Cannot be combined with `--sops-config`.
- **`.sops.yaml` creation rules:** omit `--sops-age-recipient` and `emit` walks up from the bundle directory for `.sops.yaml` (or uses `--sops-config <path>`) and runs `sops` with its cwd at that directory, so the repo's own `creation_rules` (age, PGP, KMS) govern.

In both modes, `emit` runs a **fast pre-build dry-run encryption** against `<bundle>/secrets/` before running `next build` or building/pushing images so a missing `sops` binary, unmatched `path_regex`, or invalid recipient fails in seconds instead of after a full build. Fail-closed: any SOPS error is fatal—`emit` **never** falls back to writing plaintext. `--secrets sops` needs sops **3.9.0 or newer**: emit writes the cleartext only to a private temp directory outside the repo and uses `--filename-override` so your `creation_rules` still match `<bundle>/secrets/<name>.sops.yaml`. An interrupted emit therefore never leaves cleartext under the encrypted filename.

With Flux, decrypt via a Kustomization pointed at `secrets/`. This same-repository example keeps
the emitted path; for a split app/cluster repository, use the complete recipe above and point at
the copied `app/bundle/secrets` directory instead:

```yaml
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
spec:
  path: ./.k8s-adapter/gitops/secrets
  targetNamespace: <namespace>
  decryption:
    provider: sops
    secretRef:
      name: sops-age # the Secret holding your age key
```

(Argo CD needs a SOPS plugin such as KSOPS; `sops -d secrets/<f> | kubectl apply -f -` works for hand-applied flows.)

**Determinism caveat**: `secrets/` is excluded from the bundle's byte-determinism guarantee—sops embeds fresh data keys and MACs per encryption. Emit keeps re-emit diffs quiet by reusing an existing encrypted file when it still decrypts (recipients unchanged) to the identical plaintext, re-encrypting otherwise; a changed `secrets/` file in a re-emit diff therefore means the plaintext or the recipients changed, never noise. As with external mode, a build's dispatch Secret must outlive the sync that applies the next build's bundle (the retained previous build references it by name—the rollback target).

`--secrets inline`: today's chart verbatim, with a loud warning—committing the bundle commits real credentials, and Git does not preserve the 0600 file mode.

CI must pin `ADAPTER_K8S_INTERNAL_SECRET_KEY` (or restore `.k8s-adapter/internal-secret.key`): the dispatch secret is an HMAC of the build id under that key, and without a stable key every emit of the same build derives a different secret, breaking bundle determinism. The key must be at least 32 bytes (`openssl rand -hex 32`); a shorter key is refused, because the derived secret signs the dispatch proofs pools accept. Under `--secrets inline` and `--secrets sops`—the modes that embed the secret material in the bundle—emit **refuses to run** when neither key source exists (the build would silently mint a fresh random key and every re-emit would rotate the secret).

## CIDRs

Emit performs no discovery; NetworkPolicy ranges come from config (`networkPolicy.nodeCidrs` / `podCidrs`—see [docs/configuration.md](./configuration.md#static-networkpolicy-ranges-adapter-k8s-emit)). With no `nodeCidrs`, emit refuses to render the strict posture; `--allow-no-network-policy` is the explicit opt-out. Applying the chart outside emit entirely? The [ci-cd.md CIDR guard section](./ci-cd.md#the-networkpolicy-cidr-guard) covers the `{{- fail }}` guard and its two `--set` escape hatches.

## `destroy` under a reconciler

Audit-observed: after `helm uninstall`, an Argo CD Application with `selfHeal` re-created the entire release within a minute. Before running `adapter-k8s destroy` (or `helm uninstall`) against a release a reconciler manages, delete or pause the Application/Kustomization first—otherwise the reconciler and destroy fight forever.

## See also

- [CI/CD](./ci-cd.md) — the cutover and retention steps this bundle's `cutover.mode: none` relies on
- [Configuration](./configuration.md) — static NetworkPolicy ranges, config variants
- [Lifecycle](./lifecycle.md) — what the imperative deploy does that this bundle deliberately does not
- [plans/gitops-deployment-strategies.md](../plans/gitops-deployment-strategies.md) — full design, live audit findings, PR2/PR3 roadmap
