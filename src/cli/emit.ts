// src/cli/emit.ts
//
// `adapter-k8s emit` (alias: `deploy --render-only`) — GitOps PR1, Mode 1 of
// plans/gitops-deployment-strategies.md §4.2, shipping `cutover.mode: none` ONLY.
//
// Runs the PIPELINE-SAFE subset of deploy — A2 fingerprints, B2 collision guards, A6/A7
// image build/push (opt-out --skip-push), A8 digest resolution — and writes a hydrated,
// committable bundle to `.k8s-adapter/gitops/`. NO CLUSTER CONTACT WHATSOEVER: no kubectl,
// no get-credentials, no helm upgrade. The only subprocesses are the container CLI + the
// registry probes (CI is exactly where those belong) and an optional LOCAL `helm template`
// for `manifests/all.yaml`.
//
// Under `cutover.mode: none` the bundle's values pin `activeBuildId` to the PREVIOUS build
// — the deploy.ts buildHelmUpgradeArgs trick (`activeBuildId=${sanitize(previous ?? new)}`),
// performed at VALUES-WRITE time instead of `--set` time, so applying the bundle never
// repoints traffic. The operator cuts over per docs/ci-cd.md (Mode 0 with rendered inputs).
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { gitopsDirName, infrastructurePath, outputDirName } from "./infrastructure-validation.js";
import { findGitIgnoreRule, STATE_DIR_GITIGNORE_RULES } from "../state-gitignore.js";
import { execCapture, execOrThrow, EXEC_TIMEOUTS, type ExecCaptureResult } from "./exec.js";
import { renderChartYaml } from "../emit/templates/chart-yaml.js";
import {
  cutoverRollbackJobName,
  renderCutoverJob,
  renderCutoverRbac,
  renderEmitMetadataConfigMap,
} from "../emit/templates/cutover-job.js";
import { resolveContainerCli } from "./container-runtime.js";
import { sanitizeForTerminal } from "./terminal.js";
import { assertCompositionPlanInvocation, loadLocalCompositionPlan } from "./composition-plan.js";
import {
  parseAndVerifyCompositionPlan,
  type CompositionPlan,
  type CompositionPlanDigest,
} from "../composition-plan/index.js";
import {
  EMIT_BUILD_NONCE_ENV,
  generateEmitBuildNonce,
  invalidateBuildHandoffSync,
  verifyEmitBuildHandoff,
} from "../build-handoff.js";
import {
  assertSopsEncryptedSecretYaml,
  extractNormalizedSopsPolicy,
  withPreservedFile,
} from "./sops-yaml.js";
import { cdnTagForBuildId } from "../cdn-tags.js";
import { assertSafeCidrList } from "../config.js";
import { SECRET_CHART_FILES } from "../emit/helm.js";
import { isNativePoolRoutingRoute, resolveEstablishedPools } from "../emit/native-pool-routing.js";
import { VALKEY_SECRET_NAME } from "../emit/templates/valkey-secret.js";
import { renderExternalSecrets } from "../emit/templates/external-secret.js";
import {
  assertSafeBuildId,
  assertSafeImageRegistry,
  assertSafeImageReference,
  assertSafeNamespace,
  assertSafeReleaseName,
  assertSafeSecretName,
  resolveK8sNamespace,
  sanitizeK8sName,
} from "../emit/templates/utils.js";
import {
  assertSafePoolName,
  buildDockerCommands,
  refreshFetchCacheStaging,
} from "../pipeline/images.js";
import { resolveDeployImageDigests } from "../pipeline/digests.js";
import {
  assertBuildIdChangedSinceServing,
  assertDeployablePoolTopology,
  assertNoCrossBuildNameCollision,
  assertNoSelfNameCollision,
  assertTargetFingerprint,
  resolveBuiltTargetPlatform,
} from "../pipeline/fingerprints.js";
import { parsePoolImageLayout } from "../pool-image-layout.js";
import { resolveImageRepositoriesFromMetadata } from "../image-repositories.js";
import { MIN_INTERNAL_SECRET_KEY_BYTES } from "../emit/templates/internal-secret.js";

/** Bump when the bundle layout changes shape; consumers refuse versions they don't know. */
export const EMIT_VERSION = 1;

/**
 * Cutover Job contract version recorded on job-mode bundles (2 = forward rollback + strict
 * emitVersion validation). Kept as the metadata schema version; rollback capability for any
 * specific `values.cutover.image` digest is bound to OCI image label evidence (never vouched
 * for blindly by a forward bundle).
 */
export const CUTOVER_CONTRACT_VERSION = 2;
export const CUTOVER_ROLLBACK_CAPABILITY = "rollback-v1";
export const CUTOVER_OCI_CONTRACT_LABEL = "dev.adapter-k8s.cutover.contract-version";
export const CUTOVER_OCI_CAPABILITIES_LABEL = "dev.adapter-k8s.cutover.capabilities";

export type EmitSecretsMode = "inline" | "external" | "sops";

export interface EmitOptions {
  projectDir: string;
  releaseName: string;
  skipBuild?: boolean;
  skipPush?: boolean;
  /** S23: same fail-closed image-integrity posture (and opt-out) as deploy. */
  allowMutableTags?: boolean;
  /**
   * Same fail-closed NetworkPolicy posture as deploy: without it, `strict: true` (the
   * values default) with no configured nodeCidrs REFUSES to render. With it, the bundle
   * renders `strict: false` and (with no podCidrs either) NO NetworkPolicies at all.
   */
  allowNoNetworkPolicy?: boolean;
  /**
   * The build the bundle's stable Service selectors stay pinned to (`cutover.mode: none`).
   * Explicit flag wins over the prior bundle's emit-metadata.json. Validated with
   * assertSafeBuildId at the point of consumption.
   */
  previousBuild?: string | undefined;
  /**
   * Assert a GENUINE first deploy: selectors render at the NEW build. Never inferred —
   * see resolvePreviousBuildId below (N20's new front door).
   */
  firstDeploy?: boolean;
  /**
   * --previous-bundle <path> (split app/cluster repos — real-cluster gap #7): path to the
   * PRIOR bundle's directory, or directly to its emit-metadata.json, in another repo's
   * checkout (the cluster repo holding committed bundles). AUTHORITATIVE when given: the
   * same-repo lookup at .k8s-adapter/gitops/ is skipped entirely, and a missing or
   * unreadable path is a hard error — never a fallback. Contradicts --first-deploy and
   * --previous-build. See readPreviousBundleMetadata.
   */
  previousBundle?: string;
  /** Default: external — the bundle chart carries no secret material (§3 item 3). */
  secrets?: EmitSecretsMode;
  /**
   * --sops-config <path> (sops mode only): explicit sops config file, passed to every
   * sops invocation as `--config`. Escape hatch for repos whose .sops.yaml does not live
   * on the walk-up path from the bundle directory. Without it (and without
   * --sops-age-recipient), emit walks UP from the bundle directory looking for `.sops.yaml`
   * and runs sops with cwd at that directory, so the repo's own creation_rules govern.
   */
  sopsConfig?: string;
  /**
   * --sops-age-recipient <age1…> (sops mode only, repeatable): encrypt directly to these
   * public age recipient(s) without requiring a `.sops.yaml` file (encrypts `^(data|stringData)$`
   * and bypasses any parent `.sops.yaml` via `--config /dev/null`). Cannot be combined with
   * `--sops-config`.
   */
  sopsAgeRecipients?: string[];
  /**
   * --cutover <none|job> (GitOps PR2, design §4.2). Default "none" — PR1 semantics,
   * byte-identical bundles. "job" sets the chart's cutover.mode values gate: selectors
   * render from previousBuildId, every per-build resource carries the keep-at-birth
   * annotations, and the bundle chart renders the per-build-named cutover Job + its
   * namespace-scoped RBAC + the emit-metadata ConfigMap the Job mounts. The Job is a
   * PLAIN versioned Job (Flux-native, real-cluster gap #4) — applied with the bundle, no
   * Argo hook semantics required for correctness.
   */
  cutover?: "none" | "job";
  /**
   * --cutover-image <name@sha256:…>. Required with `--cutover job`. The Job pod pulls
   * this image; `:latest` and any un-digested tag are refused because the published
   * `ghcr.io/next-community/adapter-k8s-cutover:latest` manifest does not exist and a
   * mutable tag would let a later push change promotion code under a completed Job name.
   */
  cutoverImage?: string;
  /**
   * --rollback-to <buildId>: emit a FORWARD GitOps rollback bundle that re-promotes a
   * retained previous build through a fresh in-cluster cutover Job (instead of unsafe
   * `git revert`, whose completed Job name never re-runs and whose selectors point at a
   * GC'd build). Refuses if no prior job-mode bundle exists or if `<buildId>` is not the
   * retained previous build.
   */
  rollbackTo?: string;
  /**
   * --allow-unverified-cutover-image (opt-in air-gapped escape hatch for `--rollback-to`):
   * by default `emit --rollback-to` requires positive OCI label evidence for every rollback
   * image digest (`dev.adapter-k8s.cutover.contract-version>=2`,
   * `dev.adapter-k8s.cutover.capabilities=rollback-v1`). Setting this flag allows an explicit
   * `--cutover-image` with a DISTINCT digest when OCI labels cannot be inspected offline;
   * verified-legacy images and repository aliases of an unverified prior digest are STILL
   * refused unconditionally.
   */
  allowUnverifiedCutoverImage?: boolean;
  /**
   * --manifests <render|skip>. Default "render": `manifests/all.yaml` is a `helm template` of
   * the bundle chart for raw-YAML appliers. A HelmRelease/Argo Helm source never reads it, and
   * it roughly doubles every bundle PR's diff (the demo bundle: 1.9k of 4.6k lines), so Helm
   * consumers can skip it. Recorded in emit-metadata.json like the helm-unavailable skip.
   */
  manifests?: "render" | "skip";
}

/** The per-bundle facts file — the emit-side analogue of what state.json records per build. */
export interface EmitMetadata {
  emitVersion: number;
  /**
   * The `@next-community/adapter-k8s` version that ran this build's `onBuildComplete`, copied
   * from build-metadata.json (the adapter that produced the artifacts, not the CLI's copy, and
   * not whatever the app has installed by the time emit runs). Absent for older builds. Without it a committed bundle carried no
   * record of which adapter rendered it — the uk-cluster demo ran a months-old tarball and
   * nothing in the bundle said so.
   */
  adapterVersion?: string;
  buildId: string;
  previousBuildId: string | null;
  /**
   * The default pool the bundle's `activeDefaultPool` was pinned to (null on first
   * deploy). Recorded so a RE-EMIT of the same build reproduces the same pin: the
   * previous build's default pool exists nowhere else once the prior bundle has been
   * replaced wholesale — `defaultPool` below describes THIS build, and without this
   * field a re-emit after a pool rename silently flipped `activeDefaultPool` to the new
   * build's pool, pairing it with the still-previous `activeBuildId` in the origin
   * Service selector (a pair that matches nothing — zero endpoints at sync time).
   */
  previousDefaultPool?: string | null;
  /**
   * Pool topology of `previousBuildId` (from the prior bundle's `poolTopology`). Recorded so
   * a subsequent `emit --rollback-to <previousBuildId>` knows the retained target build's
   * pool list even when the current build added or removed a pool.
   */
  previousPoolTopology?: string[];
  releaseName: string;
  namespace: string;
  registry: string;
  digests: Record<string, string>;
  cdnTag: string;
  poolTopology: string[];
  defaultPool: string;
  targetPlatforms: Record<string, string>;
  secretsMode: EmitSecretsMode;
  /**
   * --secrets sops: the encrypted files written under secrets/ (deterministic names,
   * derived from the chart's secret template filenames). Recorded so the README and a
   * reviewer of the bundle PR can see exactly which files carry encrypted material —
   * and so the determinism caveat (secrets/ is excluded from byte-determinism, see
   * emitBundleSopsSecrets) names its own scope precisely.
   */
  sopsFiles?: string[];
  /**
   * config `imagePullSecrets` baked into every rendered pod spec (from build metadata).
   * Recorded so the bundle README can state the operator prerequisite: these Secrets must
   * exist in the target namespace, delivered by the user's own secrets flow — the bundle
   * never carries them.
   */
  imagePullSecrets?: string[];
  /**
   * config `cache.existingSecret` — operator-managed Secret supplying `url`, `auth`, and
   * `ca` keys for Valkey. When set, the bundle intentionally omits `templates/valkey-secret.yaml`,
   * any Valkey `ExternalSecret`, and any SOPS `valkey-secret.sops.yaml`.
   */
  cacheExistingSecret?: string;
  manifests?: { skipped: true; note: string };
  /**
   * GitOps PR2 (`--cutover job`): the bundle's cutover model. Absent means "none" (PR1
   * bundles predate the field). Under "job" the fields below carry what the in-cluster
   * cutover Job's gates need but cannot learn from a chart directory it does not have —
   * the three template-existence probes deploy performs on disk, the portable-origin
   * fact, and the GCP project for CDN invalidation. Recorded ONLY under "job" so
   * mode-none bundles stay byte-identical to PR1 output.
   */
  cutover?: "none" | "job";
  /** Chart renders route-ext-update-job.yaml (D3 gate applies). Job mode only. */
  hasRouteExtJob?: boolean;
  /** Chart renders envoy-extension-policy.yaml (D4/D5 gate applies). Job mode only. */
  hasEnvoyExtensionPolicy?: boolean;
  trafficExtension?: { projectId: string; extensionName: string };
  /** Chart renders cdn-http-filter.yaml (E4 invalidation applies). Job mode only. */
  cdnEnabled?: boolean;
  /** Chart renders origin-service.yaml (the portable origin Service). Job mode only. */
  hasPortableOrigin?: boolean;
  /** Chart renders the stable ext_proc routing Deployment. Job mode only. */
  hasRoutingTier?: boolean;
  /** Chart owns GKE HealthCheckPolicy objects. Job mode only. */
  hasHealthCheckPolicy?: boolean;
  /** infra.projectId — E4's gcloud CDN invalidation identity. Job mode only. */
  projectId?: string;
  /**
   * Cutover Job contract version (2 = forward rollback + strict emitVersion validation).
   * Absent on legacy job-mode bundles built before rollback support. Job mode only.
   */
  cutoverContractVersion?: number;
  /**
   * Capabilities verified on a specific cutover Job image (present only on rollback bundles
   * where OCI label inspection proved `rollback-v1` on the pinned digest).
   */
  cutoverCapabilities?: string[];
  /**
   * OCI-verified capabilities keyed by canonical lowercase content digest (`sha256:<64 hex>`).
   * Populated ONLY after inspecting the image's immutable OCI config labels
   * (`dev.adapter-k8s.cutover.contract-version` >= 2 and `dev.adapter-k8s.cutover.capabilities`
   * including `rollback-v1`), never stamped blindly by a forward `emit`.
   */
  verifiedCutoverImages?: Record<string, string[]>;
  /**
   * Forward GitOps rollback transition (`emit --rollback-to <buildId>`). Present only on
   * rollback bundles: tells the in-cluster cutover Job to verify live retained resources and
   * re-promote `toBuildId` via `runRevert` instead of running a new-build cutover, and keeps
   * each rollback Job/ConfigMap name strictly fresh across repeated rollbacks.
   */
  rollback?: {
    fromBuildId: string;
    toBuildId: string;
    sequence: number;
  };
}

/**
 * Read and validate the PRIOR bundle's emit-metadata.json.
 *
 * Fail-closed discipline (N20's front door, review-critical): "the file is unreadable or
 * invalid" and "there is no prior bundle" MUST stay distinct. A present-but-corrupt file
 * throws — treating it as absent would let a truncated checkout render first-deploy
 * semantics against a serving cluster. Returns null only when the file genuinely does not
 * exist.
 */
export function readPriorBundleMetadata(
  bundleDir: string,
  expected: { releaseName: string; namespace?: string },
): EmitMetadata | null {
  const metadataPath = path.join(bundleDir, "emit-metadata.json");
  if (!existsSync(metadataPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(metadataPath, "utf-8"));
  } catch (err) {
    throw new Error(
      `The prior bundle's ${metadataPath} exists but is not valid JSON ` +
        `(${err instanceof Error ? err.message : String(err)}). Refusing to emit: an ` +
        `unreadable prior bundle is NOT a first deploy. Restore the file (it is committed ` +
        `with the bundle), or delete the whole bundle directory and re-run with an explicit ` +
        `--previous-build <id> / --first-deploy.`,
    );
  }
  const meta = parsed as Partial<EmitMetadata>;
  if (typeof meta.emitVersion !== "number" || meta.emitVersion > EMIT_VERSION) {
    throw new Error(
      `The prior bundle at ${metadataPath} records emitVersion ` +
        `${JSON.stringify(meta.emitVersion)}, which this CLI does not understand (max ` +
        `${EMIT_VERSION}). Upgrade @next-community/adapter-k8s, or pass --previous-build ` +
        `explicitly.`,
    );
  }
  if (typeof meta.buildId !== "string" || !meta.buildId) {
    throw new Error(
      `The prior bundle at ${metadataPath} has no buildId. Refusing to emit: an invalid ` +
        `prior bundle is NOT a first deploy. Fix or remove the bundle, or pass ` +
        `--previous-build <id> explicitly.`,
    );
  }
  // Validated at the point of consumption: this value lands in values.yaml selectors and
  // resource-name comparisons.
  assertSafeBuildId(meta.buildId);
  if (meta.previousBuildId != null) assertSafeBuildId(meta.previousBuildId);
  // Same rule for the pool names this file can feed into values.activeDefaultPool (the
  // origin Service selector) and the cross-build name comparisons.
  if (meta.defaultPool !== undefined) assertSafePoolName(meta.defaultPool);
  if (meta.previousDefaultPool != null) assertSafePoolName(meta.previousDefaultPool);
  if (Array.isArray(meta.poolTopology)) {
    for (const pool of meta.poolTopology) assertSafePoolName(pool);
  }
  if (Array.isArray(meta.previousPoolTopology)) {
    for (const pool of meta.previousPoolTopology) assertSafePoolName(pool);
  }
  if (meta.cutoverContractVersion !== undefined) {
    if (
      typeof meta.cutoverContractVersion !== "number" ||
      !Number.isInteger(meta.cutoverContractVersion) ||
      meta.cutoverContractVersion < 1 ||
      meta.cutoverContractVersion > CUTOVER_CONTRACT_VERSION
    ) {
      throw new Error(
        `The prior bundle at ${metadataPath} records unsupported cutoverContractVersion ` +
          `${JSON.stringify(meta.cutoverContractVersion)} (max ${CUTOVER_CONTRACT_VERSION}). ` +
          `Upgrade @next-community/adapter-k8s.`,
      );
    }
  }
  if (meta.verifiedCutoverImages !== undefined) {
    if (
      !meta.verifiedCutoverImages ||
      typeof meta.verifiedCutoverImages !== "object" ||
      Array.isArray(meta.verifiedCutoverImages)
    ) {
      throw new Error(
        `The prior bundle at ${metadataPath} has an invalid verifiedCutoverImages map.`,
      );
    }
    for (const [imgKey, caps] of Object.entries(meta.verifiedCutoverImages)) {
      if (!BARE_SHA256_DIGEST_RE.test(imgKey)) {
        assertDigestPinnedCutoverImage(imgKey);
      }
      if (!Array.isArray(caps) || caps.some((c) => typeof c !== "string" || c.length === 0)) {
        throw new Error(
          `The prior bundle at ${metadataPath} has invalid capability entries for verifiedCutoverImages[${JSON.stringify(imgKey)}].`,
        );
      }
    }
  }
  if (meta.rollback !== undefined) {
    const rb = meta.rollback as Partial<NonNullable<EmitMetadata["rollback"]>>;
    if (
      !rb ||
      typeof rb !== "object" ||
      typeof rb.fromBuildId !== "string" ||
      typeof rb.toBuildId !== "string" ||
      !Number.isInteger(rb.sequence) ||
      (rb.sequence as number) < 1
    ) {
      throw new Error(`The prior bundle at ${metadataPath} has an invalid rollback block.`);
    }
    assertSafeBuildId(rb.fromBuildId);
    assertSafeBuildId(rb.toBuildId);
  }
  // A bundle emitted for another release/namespace must never supply THIS release's
  // previous build — same cross-wiring hazard the variant-scoped state file closes.
  if (meta.releaseName !== undefined && meta.releaseName !== expected.releaseName) {
    throw new Error(
      `The prior bundle at ${metadataPath} was emitted for release ` +
        `${JSON.stringify(meta.releaseName)}, but this emit targets ` +
        `${JSON.stringify(expected.releaseName)}. Refusing to use its previous-build ` +
        `pointer. Remove the stale bundle or pass --previous-build explicitly.`,
    );
  }
  if (meta.namespace !== undefined) {
    assertSafeNamespace(meta.namespace);
    if (expected.namespace !== undefined && meta.namespace !== expected.namespace) {
      throw new Error(
        `The prior bundle at ${metadataPath} was emitted for namespace ` +
          `${JSON.stringify(meta.namespace)}, but this emit targets ` +
          `${JSON.stringify(expected.namespace)}. Refusing to use its previous-build ` +
          `pointer. Remove the stale bundle or pass --previous-build explicitly.`,
      );
    }
  }
  return meta as EmitMetadata;
}

/**
 * `--previous-bundle <path>` (real-cluster gap #7): read the prior bundle from a FOREIGN
 * checkout — the split app/cluster-repo flow, where the app repo runs CI/emit and the
 * cluster repo holds the committed bundles, so the same-repo lookup at
 * `.k8s-adapter/gitops/` always looks like a first deploy.
 *
 * The path names either the bundle DIRECTORY or its emit-metadata.json directly; both
 * resolve to the same read. Validation is readPriorBundleMetadata — the SAME fail-closed
 * battery the same-repo path runs (wrong release/namespace/emitVersion refusals,
 * previousDefaultPool consumption), not a parallel copy.
 *
 * Fail-closed, stricter than the same-repo lookup: the flag ASSERTS a prior bundle
 * exists, so a missing or unreadable path is a HARD error — never null, never a fallback
 * to the same-repo lookup or to first-deploy semantics. (A wrong --previous-bundle path
 * in CI is exactly the shallow-checkout shape N20 fails closed against.)
 */
function shellQuoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Reconstruct the exact `npx adapter-k8s emit --first-deploy ...` command matching the
 * current invocation (dropping `--previous-bundle` and `--previous-build`) so first-deploy
 * refusals tell the operator the exact command to run instead. Always includes the validated
 * `--release-name` so explicit overrides are never dropped when `infrastructure.json` omits
 * `releaseName` or when the command is copied across checkouts.
 */
export function formatFirstDeployCommand(
  options: EmitOptions,
  _persistedReleaseName?: string,
): string {
  assertSafeReleaseName(options.releaseName);
  const parts = [
    "npx",
    "adapter-k8s",
    "emit",
    "--first-deploy",
    "--release-name",
    shellQuoteArg(options.releaseName),
  ];
  if (options.cutover !== undefined) parts.push("--cutover", shellQuoteArg(options.cutover));
  if (options.cutoverImage !== undefined) {
    parts.push("--cutover-image", shellQuoteArg(options.cutoverImage));
  }
  if (options.secrets !== undefined) parts.push("--secrets", shellQuoteArg(options.secrets));
  if (options.sopsConfig !== undefined) {
    parts.push("--sops-config", shellQuoteArg(options.sopsConfig));
  }
  for (const recipient of options.sopsAgeRecipients ?? []) {
    parts.push("--sops-age-recipient", shellQuoteArg(recipient));
  }
  if (options.manifests !== undefined) {
    parts.push("--manifests", shellQuoteArg(options.manifests));
  }
  if (options.skipBuild) parts.push("--skip-build");
  if (options.skipPush) parts.push("--skip-push");
  if (options.allowMutableTags) parts.push("--allow-mutable-tags");
  if (options.allowNoNetworkPolicy) parts.push("--allow-no-network-policy");
  return parts.join(" ");
}

export function readPreviousBundleMetadata(
  previousBundlePath: string,
  expected: { releaseName: string; namespace?: string },
  firstDeployCommand?: string,
): EmitMetadata {
  const resolved = path.resolve(previousBundlePath);
  const bundleDir =
    path.basename(resolved) === "emit-metadata.json" ? path.dirname(resolved) : resolved;
  const meta = readPriorBundleMetadata(bundleDir, expected);
  if (meta === null) {
    const cmdHint = firstDeployCommand
      ? `\nFor a genuine first deploy, run:\n  ${firstDeployCommand}`
      : "";
    throw new Error(
      `--previous-bundle ${JSON.stringify(previousBundlePath)} names no prior bundle: ` +
        `${path.join(bundleDir, "emit-metadata.json")} does not exist. The flag asserts a ` +
        `prior bundle — a missing one is NOT a first deploy (a wrong path or a shallow ` +
        `cluster-repo checkout looks exactly like this). Fix the path (it must point at ` +
        `the bundle directory or its emit-metadata.json in the cluster-repo checkout), ` +
        `or — for a genuine first deploy — drop the flag and pass --first-deploy.${cmdHint}`,
    );
  }
  return meta;
}

/**
 * Resolve the previous build id for `cutover.mode: none` selector pinning. Precedence:
 *
 *   1. `--previous-build <id>` — explicit, validated;
 *   2. the prior bundle's emit-metadata.json in the output directory (the normal CI flow:
 *      read the last committed bundle). A RE-EMIT of the same build reuses the prior
 *      bundle's OWN previousBuildId, so re-emitting is byte-idempotent (the N50 re-emit
 *      audit) instead of tripping the N14 identical-build guard on its own output;
 *   3. `--first-deploy` — the operator ASSERTS a genuine first deploy; selectors render at
 *      the new build.
 *
 * "No prior bundle found" is NOT "first deploy" — that inference is the N20 incident class
 * arriving through a new door (a shallow/sparse/wrong-directory checkout would render
 * first-deploy semantics against a serving cluster: selectors pinned to the unverified new
 * build, no retained previous build). With none of the three sources this REFUSES.
 */
export function resolvePreviousBuildId(opts: {
  buildId: string;
  previousBuildFlag: string | undefined;
  firstDeploy: boolean;
  priorBundle: EmitMetadata | null;
  bundleDir: string;
  firstDeployCommand?: string;
}): { previousBuildId: string | null; previousDefaultPool?: string; previousPools?: string[] } {
  const { buildId, previousBuildFlag, firstDeploy, priorBundle, bundleDir, firstDeployCommand } =
    opts;
  if (previousBuildFlag !== undefined && firstDeploy) {
    throw new Error(
      `--previous-build and --first-deploy contradict each other: one names the serving ` +
        `build, the other asserts nothing is serving. Pass exactly one.`,
    );
  }
  if (previousBuildFlag !== undefined) {
    // H2-equivalent: the value lands in values.yaml selectors and composed-name checks.
    assertSafeBuildId(previousBuildFlag);
    return {
      previousBuildId: previousBuildFlag,
      ...(priorBundle && priorBundle.buildId === previousBuildFlag
        ? {
            previousDefaultPool: priorBundle.defaultPool,
            previousPools: priorBundle.poolTopology,
          }
        : {}),
    };
  }
  if (priorBundle) {
    if (firstDeploy) {
      throw new Error(
        `--first-deploy was passed, but a prior bundle exists at ` +
          `${path.join(bundleDir, "emit-metadata.json")} (build "${priorBundle.buildId}"). ` +
          `A first deploy and an existing bundle contradict each other — if the release ` +
          `really is gone, delete the bundle directory first; otherwise drop --first-deploy.`,
      );
    }
    if (priorBundle.buildId === buildId) {
      // Re-emit of the same build: reproduce the same bundle, byte-identical. The
      // previous build's default pool comes from the prior bundle's OWN recorded pin
      // (previousDefaultPool) — its `defaultPool` describes THIS build, and falling back
      // to it after a pool rename would flip activeDefaultPool to the new build's pool
      // while activeBuildId stays at the previous build: an origin-Service selector pair
      // that matches nothing. The poolTopology likewise describes THIS build, so the
      // cross-build collision check has nothing new to compare.
      return {
        previousBuildId: priorBundle.previousBuildId,
        ...(priorBundle.previousDefaultPool != null
          ? { previousDefaultPool: priorBundle.previousDefaultPool }
          : {}),
        ...(priorBundle.previousPoolTopology != null
          ? { previousPools: priorBundle.previousPoolTopology }
          : {}),
      };
    }
    return {
      previousBuildId: priorBundle.buildId,
      previousDefaultPool: priorBundle.defaultPool,
      previousPools: priorBundle.poolTopology,
    };
  }
  if (firstDeploy) return { previousBuildId: null };
  const cmdHint = firstDeployCommand
    ? `\nFor a genuine first deploy, run:\n  ${firstDeployCommand}`
    : "";
  throw new Error(
    `Cannot determine the previous build: no --previous-build flag was given and no prior ` +
      `bundle exists at ${path.join(bundleDir, "emit-metadata.json")}. Refusing to infer a ` +
      `first deploy — a shallow or wrong-directory checkout looks exactly like this, and ` +
      `rendering first-deploy semantics against a serving cluster pins the Service ` +
      `selectors to the unverified new build (the N20 incident class). If this genuinely ` +
      `is the first deploy of this release, assert it with --first-deploy; otherwise pass ` +
      `--previous-bundle <path>, --previous-build <id>, or run emit where the prior bundle ` +
      `is checked out.${cmdHint}`,
  );
}

/**
 * Walk UP from `startDir` looking for `.sops.yaml` — the repo's sops config, whose
 * creation_rules select the encryption recipients. Returns the config file's absolute
 * path, or null when no directory on the walk has one. The walk starts at the bundle
 * directory (which need not exist yet) so a `.sops.yaml` at the repo root, or anywhere
 * between it and the bundle, governs — the same discovery sops itself performs from its
 * cwd.
 */
export function findSopsConfig(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, ".sops.yaml");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Standard Bech32 age public recipient key (`age1` + 58 Bech32 chars = 62 chars total). */
const AGE_RECIPIENT_RE = /^age1[02-9ac-hj-np-z]{58}$/;

export function assertSafeAgeRecipient(recipient: unknown): asserts recipient is string {
  // Never echo `recipient` in any diagnostic: a caller may accidentally pass a private key
  // with leading whitespace, a pasted multiline key file, or an AGE-PLUGIN-* identity.
  if (typeof recipient !== "string" || recipient.length === 0) {
    throw new Error(
      `Invalid --sops-age-recipient: expected a non-empty public age recipient starting with "age1".`,
    );
  }
  if (/AGE-(?:SECRET-KEY|PLUGIN)-/i.test(recipient)) {
    throw new Error(
      `Invalid --sops-age-recipient: value looks like an age PRIVATE key or plugin identity, ` +
        `not a public recipient — never pass private identities on argv. Pass the public "age1..." recipient instead.`,
    );
  }
  if (!AGE_RECIPIENT_RE.test(recipient)) {
    throw new Error(
      `Invalid --sops-age-recipient: expected a 62-character Bech32 public age recipient ` +
        `matching ${AGE_RECIPIENT_RE} (starting with "age1", with no surrounding whitespace). ` +
        `Supplied value redacted.`,
    );
  }
}

export type SopsEncryptionTarget =
  | { kind: "config"; configPath: string; explicit: boolean }
  | { kind: "age-recipients"; recipients: string[] };

const SOPS_K8S_ENCRYPTED_REGEX = "^(data|stringData)$";

function buildSopsInvocation(
  target: SopsEncryptionTarget,
  filePath: string,
  operation: "encrypt" | "decrypt",
): { args: string[]; cwd: string } {
  if (target.kind === "age-recipients") {
    const uniqueRecipients: string[] = [];
    const seen = new Set<string>();
    for (const r of target.recipients) {
      assertSafeAgeRecipient(r);
      if (!seen.has(r)) {
        seen.add(r);
        uniqueRecipients.push(r);
      }
    }
    if (uniqueRecipients.length === 0) {
      throw new Error("At least one --sops-age-recipient is required.");
    }
    const cwd = path.dirname(filePath);
    const fileArg = path.basename(filePath);
    // Pass `--config <devNull>` so any stray `.sops.yaml` in a parent directory cannot
    // override or reject explicit recipient encryption with unrelated creation_rules.
    const args =
      operation === "encrypt"
        ? [
            "--config",
            os.devNull,
            "--age",
            uniqueRecipients.join(","),
            "--encrypted-regex",
            SOPS_K8S_ENCRYPTED_REGEX,
            "--encrypt",
            fileArg,
          ]
        : ["--config", os.devNull, "--decrypt", fileArg];
    return { args, cwd };
  }
  const cwd = path.dirname(target.configPath);
  const relPath = path.relative(cwd, filePath);
  const configArgs = target.explicit ? ["--config", target.configPath] : [];
  return {
    args: [...configArgs, operation === "encrypt" ? "--encrypt" : "--decrypt", relPath],
    cwd,
  };
}

/**
 * Minimum sops release with `--filename-override` (3.9.0), which lets emit encrypt a
 * plaintext that never exists at its final in-repo path while `.sops.yaml` creation_rules
 * still match that path.
 */
export const MIN_SOPS_VERSION = [3, 9, 0] as const;

export function sopsVersionAtLeastMinimum(versionOutput: string): boolean {
  const m = /sops\s+v?(\d+)\.(\d+)\.(\d+)/i.exec(versionOutput);
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) {
    if (v[i]! !== MIN_SOPS_VERSION[i]) return v[i]! > MIN_SOPS_VERSION[i]!;
  }
  return true;
}

/**
 * Encrypt `plaintext` as if it lived at `finalPath`, without ever writing it there.
 *
 * Council S1 (Dec 2026): emit used to write the cleartext Secret to its FINAL
 * `<bundle>/secrets/<name>.sops.yaml` path before running sops, so an interrupted emit
 * (Ctrl-C, CI cancel, OOM kill) left cleartext under the encrypted filename inside the
 * repo, one `git add -A` away from publication. The plaintext now goes to a 0700 temp
 * directory OUTSIDE the repo, and `--filename-override <finalPath>` makes sops apply the
 * creation_rules for the real path. The temp directory is removed in `finally`; a kill -9
 * can still leave it under the OS temp dir, never in the bundle.
 */
async function encryptSopsPlaintextFor(
  target: SopsEncryptionTarget,
  finalPath: string,
  plaintext: string,
): Promise<ExecCaptureResult> {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-sops-"));
  try {
    const tmpFile = path.join(tmpDir, "plaintext.yaml");
    writeFileSync(tmpFile, plaintext, { mode: 0o600 });
    const { args, cwd } = buildSopsInvocation(target, finalPath, "encrypt");
    // buildSopsInvocation ends with the (final-path) file argument; keep it as the
    // config-matching name and read the bytes from the private temp file instead.
    const overrideName = args[args.length - 1]!;
    const encryptArgs = [
      ...args.slice(0, -1),
      "--input-type",
      "yaml",
      "--output-type",
      "yaml",
      "--filename-override",
      overrideName,
      tmpFile,
    ];
    // Age-recipient mode passes `--config <devNull>` and a basename override, so nothing depends
    // on the working directory, and the final `<bundle>/secrets/` may not exist yet: a forward
    // emit stages into a sibling directory and only swaps it in afterwards (a first `emit --sops-age-recipient` previously failed with `spawn sops ENOENT`). Config mode
    // keeps the `.sops.yaml` directory, which always exists and anchors `path_regex`.
    const runCwd = target.kind === "age-recipients" ? tmpDir : cwd;
    return await execCapture("sops", encryptArgs, {
      cwd: runCwd,
      timeoutMs: EXEC_TIMEOUTS.kubectl,
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Fast pre-build dry-run SOPS encryption: verifies that `sops --encrypt` actually succeeds
 * AND encrypts every sensitive Secret field (while keeping Kubernetes identity fields readable)
 * against the target bundle's real `secrets/<name>.sops.yaml` basenames BEFORE `next build`
 * and container image builds/pushes run, so a broken `.sops.yaml` `path_regex`, bad
 * `encrypted_regex`, or unusable recipient fails in seconds instead of after a full build.
 */
export async function preflightSopsEncryption(opts: {
  bundleDir: string;
  bundleDirRelative: string;
  target: SopsEncryptionTarget;
  /** Target secret basenames to probe (defaults to `["internal-secret.sops.yaml"]`). */
  probeFileNames?: string[];
}): Promise<void> {
  const { bundleDir, bundleDirRelative, target } = opts;
  const probeFileNames =
    opts.probeFileNames && opts.probeFileNames.length > 0
      ? opts.probeFileNames
      : ["internal-secret.sops.yaml"];
  const secretsDir = path.join(bundleDir, "secrets");
  const bundleExisted = existsSync(bundleDir);
  const secretsExisted = existsSync(secretsDir);

  mkdirSync(secretsDir, { recursive: true });
  try {
    for (const probeName of probeFileNames) {
      const probePath = path.join(secretsDir, probeName);
      const probePlaintext =
        probeName === "valkey-secret.sops.yaml"
          ? `apiVersion: v1\nkind: Secret\nmetadata:\n  name: adapter-k8s-sops-preflight\n` +
            `type: Opaque\nstringData:\n` +
            `  url: "rediss://preflight.invalid:6379"\n` +
            `  auth: "adapter-k8s-sops-preflight-auth"\n` +
            `  ca: "-----BEGIN CERTIFICATE-----\\npreflight\\n-----END CERTIFICATE-----"\n`
          : `apiVersion: v1\nkind: Secret\nmetadata:\n  name: adapter-k8s-sops-preflight\n` +
            `type: Opaque\nstringData:\n  secret: "adapter-k8s-sops-preflight-probe"\n`;

      await withPreservedFile(probePath, async () => {
        let enc: ExecCaptureResult;
        try {
          enc = await encryptSopsPlaintextFor(target, probePath, probePlaintext);
        } catch (err) {
          throw new Error(
            `Pre-build SOPS dry-run encryption failed to run for ${probeName}: ` +
              `${err instanceof Error ? err.message : String(err)}. Refusing to build before ` +
              `SOPS encryption is working.`,
          );
        }
        if (enc.exitCode !== 0) {
          const hint =
            target.kind === "config"
              ? `Check that ${target.configPath} has a creation_rule matching ` +
                `${bundleDirRelative}/secrets/${probeName} (and that its recipient keys are usable), ` +
                `or pass --sops-age-recipient <age1...> directly without a .sops.yaml.`
              : `Check that each --sops-age-recipient key is valid for your sops binary.`;
          throw new Error(
            `Pre-build SOPS dry-run encryption failed for ${probeName} (exit ${enc.exitCode})` +
              (enc.stderr.trim() ? `: ${sanitizeForTerminal(enc.stderr.trim())}` : "") +
              `. Failing before next build / image push. ${hint}`,
          );
        }
        try {
          assertSopsEncryptedSecretYaml(enc.stdout, probePlaintext, probeName);
        } catch (err) {
          throw new Error(
            `Pre-build SOPS dry-run encryption rejected unsafe output for ${probeName}: ` +
              `${err instanceof Error ? err.message : String(err)} Failing before next build / image push.`,
          );
        }
      });
    }
  } finally {
    if (!secretsExisted) {
      try {
        rmdirSync(secretsDir);
      } catch {
        // Not empty or already gone — leave intact.
      }
    }
    if (!bundleExisted) {
      try {
        rmdirSync(bundleDir);
      } catch {
        // Not empty or already gone — leave intact.
      }
    }
  }
}

/**
 * `--secrets sops`: encrypt the chart's secret manifests into `<bundle>/secrets/` as
 * `<name>.sops.yaml`, via the sops CLI — either honoring `.sops.yaml` creation_rules or
 * encrypting directly to explicit `--sops-age-recipient` public keys.
 *
 * Fail-closed: any sops failure or cleartext field removes the file being worked on and
 * throws — a bundle NEVER carries plaintext secrets as a fallback (the plaintext exists on
 * disk only for the moment between write and encrypt, mode 0600, and is deleted on every
 * error path).
 *
 * Determinism: sops embeds fresh data keys and MACs on every encryption, so secrets/ can
 * NOT be byte-deterministic across re-encryptions and is excluded from the bundle's
 * byte-determinism guarantee. To keep the re-emit diff quiet in the common case, an
 * existing encrypted file is REUSED ONLY when:
 *   1. both the prior file and freshly-encrypted candidate pass strict Secret encryption
 *      validation (no cleartext `data`/`stringData`, readable K8s identity fields),
 *   2. their normalized SOPS encryption policy and recipient/key-group identities match
 *      (so rotating recipients A -> B always re-encrypts even if CI can decrypt both), and
 *   3. both decrypt through sops to identical YAML plaintext.
 */
export async function emitBundleSopsSecrets(opts: {
  bundleDir: string;
  /**
   * Directory where encrypted files are written on disk (defaults to `bundleDir`).
   * Forward emit stages into a sibling temp dir and passes `bundleDir` for SOPS
   * `--filename-override` / `.sops.yaml` `creation_rules` matching while writing
   * ciphertext into `writeBundleDir` until the atomic swap.
   */
  writeBundleDir?: string;
  /** `fileName` is the chart template's basename minus .yaml (e.g. "internal-secret"). */
  sources: Array<{ fileName: string; plaintext: string }>;
  /** Prior bundle's encrypted files (name → bytes), captured before the wholesale rm. */
  prior: Map<string, string>;
  config?: { configPath: string; explicit: boolean };
  ageRecipients?: string[];
}): Promise<string[]> {
  const { bundleDir, writeBundleDir, sources, prior, config, ageRecipients } = opts;
  const target: SopsEncryptionTarget =
    ageRecipients && ageRecipients.length > 0
      ? { kind: "age-recipients", recipients: ageRecipients }
      : config
        ? { kind: "config", configPath: config.configPath, explicit: config.explicit }
        : (() => {
            throw new Error(
              "emitBundleSopsSecrets requires either a SOPS config or explicit ageRecipients.",
            );
          })();

  const finalSecretsDir = path.join(bundleDir, "secrets");
  const diskSecretsDir = path.join(writeBundleDir ?? bundleDir, "secrets");
  mkdirSync(diskSecretsDir, { recursive: true });
  const written: string[] = [];
  for (const { fileName, plaintext } of sources) {
    const outName = `${fileName}.sops.yaml`;
    const finalOutPath = path.join(finalSecretsDir, outName);
    const outPath = path.join(diskSecretsDir, outName);
    const priorBody = prior.get(outName);

    // Inspect prior encrypted file first (if present) so we can decide whether to reuse it
    // after encrypting and validating the fresh candidate at the real target path.
    let priorDecrypted: string | null = null;
    let priorPolicy: string | null = null;
    if (priorBody !== undefined) {
      let priorValid = false;
      try {
        assertSopsEncryptedSecretYaml(priorBody, plaintext, outName);
        priorPolicy = extractNormalizedSopsPolicy(priorBody);
        priorValid = priorPolicy !== null;
      } catch {
        priorValid = false;
      }
      if (priorValid) {
        writeFileSync(outPath, priorBody, { mode: 0o600 });
        const decPriorCmd = buildSopsInvocation(target, outPath, "decrypt");
        const decPrior = await execCapture("sops", decPriorCmd.args, {
          cwd: decPriorCmd.cwd,
          timeoutMs: EXEC_TIMEOUTS.kubectl,
        }).catch(() => null);
        rmSync(outPath, { force: true });
        if (decPrior && decPrior.exitCode === 0) {
          priorDecrypted = decPrior.stdout;
        }
      }
    }

    // Encrypt AS the final path (creation_rules match its basename) without the cleartext
    // ever existing there; see encryptSopsPlaintextFor.
    let enc: ExecCaptureResult;
    try {
      enc = await encryptSopsPlaintextFor(target, finalOutPath, plaintext);
    } catch (err) {
      rmSync(outPath, { force: true });
      throw new Error(
        `sops --encrypt could not run for ${outName}: ` +
          `${err instanceof Error ? err.message : String(err)}. The plaintext was removed — ` +
          `a bundle never carries unencrypted secrets.`,
      );
    }
    if (enc.exitCode !== 0) {
      rmSync(outPath, { force: true });
      throw new Error(
        `sops --encrypt failed for ${outName} (exit ${enc.exitCode})` +
          (enc.stderr.trim() ? `: ${sanitizeForTerminal(enc.stderr.trim())}` : "") +
          `. The plaintext was removed — emit never falls back to writing unencrypted ` +
          `secrets. ` +
          (target.kind === "config"
            ? `Check the repo's .sops.yaml creation_rules cover secrets/${outName} and that ` +
              `the recipients' keys are available.`
            : `Check that each --sops-age-recipient key is valid.`),
      );
    }
    try {
      assertSopsEncryptedSecretYaml(enc.stdout, plaintext, outName);
    } catch (err) {
      rmSync(outPath, { force: true });
      throw new Error(
        `sops --encrypt failed validation for ${outName}: ` +
          `${err instanceof Error ? err.message : String(err)} The plaintext was removed — ` +
          `emit never writes unencrypted or malformed secrets.`,
      );
    }

    // Reuse prior ciphertext ONLY if normalized recipients/policy AND decrypted YAML match.
    if (priorBody !== undefined && priorDecrypted !== null && priorPolicy !== null) {
      const candidatePolicy = extractNormalizedSopsPolicy(enc.stdout);
      if (candidatePolicy !== null && candidatePolicy === priorPolicy) {
        writeFileSync(outPath, enc.stdout, { mode: 0o600 });
        const decCandidateCmd = buildSopsInvocation(target, outPath, "decrypt");
        const decCandidate = await execCapture("sops", decCandidateCmd.args, {
          cwd: decCandidateCmd.cwd,
          timeoutMs: EXEC_TIMEOUTS.kubectl,
        }).catch(() => null);
        if (decCandidate && decCandidate.exitCode === 0 && decCandidate.stdout === priorDecrypted) {
          writeFileSync(outPath, priorBody, { mode: 0o600 });
          written.push(`secrets/${outName}`);
          continue;
        }
      }
    }

    writeFileSync(outPath, enc.stdout, { mode: 0o600 });
    written.push(`secrets/${outName}`);
  }
  return written;
}

/** Recursively list files under `dir` as sorted relative paths (deterministic order). */
function listFilesRecursive(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesRecursive(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

const CUTOVER_IMAGE_DIGEST_RE = /@sha256:[a-f0-9]{64}$/;
const CASE_INSENSITIVE_IMAGE_DIGEST_RE = /@sha256:[a-fA-F0-9]{64}$/;
const BARE_SHA256_DIGEST_RE = /^sha256:[a-fA-F0-9]{64}$/;

/** Extract the canonical lowercase `sha256:<64 hex>` content digest from a digest-pinned image ref. */
export function extractCutoverImageDigest(imageRef: string): string {
  assertDigestPinnedCutoverImage(imageRef);
  const trimmed = imageRef.trim();
  const atIdx = trimmed.lastIndexOf("@");
  return trimmed.slice(atIdx + 1).toLowerCase();
}

/**
 * Job-mode cutover images must be digest-pinned. `:latest` is the chart default and is
 * neither published nor immutable — a Job that pulled it would ImagePullBackOff, and a
 * later retag would change promotion code under a completed Job name.
 */
export function assertDigestPinnedCutoverImage(image: string): void {
  if (!CUTOVER_IMAGE_DIGEST_RE.test(image)) {
    throw new Error(
      `--cutover job requires a digest-pinned cutover image (name@sha256:<64 hex>), ` +
        `got ${JSON.stringify(image)}. The chart default ` +
        `ghcr.io/next-community/adapter-k8s-cutover:latest is mutable and is not published. ` +
        `Build one from this repo's docker/cutover-job.Dockerfile (npm run build first), ` +
        `push it, and pass the pushed digest via --cutover-image (or ADAPTER_K8S_CUTOVER_IMAGE).`,
    );
  }
  assertSafeImageReference(image);
}

/**
 * Parse the chart's values.yaml (a comment header + a JSON body — see renderValuesYaml)
 * into { header, values } so emit can pin digests/CIDRs/activeBuildId and re-serialize in
 * the identical format.
 */
export function parseChartValues(content: string): {
  header: string;
  values: Record<string, unknown>;
} {
  const jsonStart = content.indexOf("{");
  if (jsonStart === -1) {
    throw new Error(
      `The chart's values.yaml has no JSON body — it was not generated by this adapter's ` +
        `renderValuesYaml. Re-run the build (adapter-k8s emits values as JSON-with-header).`,
    );
  }
  return {
    header: content.slice(0, jsonStart),
    values: JSON.parse(content.slice(jsonStart)) as Record<string, unknown>,
  };
}

/**
 * Secret templates normally pass through Helm, but SOPS-mode Secrets are decrypted and
 * applied as plain manifests. The generated dispatch Secret has one intentional Helm block:
 * reconciler prune annotations that exist only for job-mode bundles. Resolve that known block
 * here before rejecting every other Helm action (which could be an escaped credential value).
 *
 * Keep this deliberately narrow. Treating arbitrary Helm templates as plain YAML would make a
 * Secret look valid while silently changing its value or metadata at apply time.
 */
function materializeSopsSecretTemplate(template: string, cutoverMode: "none" | "job"): string {
  const jobModeBlock =
    /^([ \t]*)\{\{- if and \.Values\.cutover \(eq \.Values\.cutover\.mode "job"\) \}\}\r?\n([\s\S]*?)^\1\{\{- end \}\}\r?\n/gm;
  return template.replace(jobModeBlock, (_match, _indent: string, body: string) =>
    cutoverMode === "job" ? body : "",
  );
}

/**
 * Strict SemVer 2.0.0 chart version for a forward rollback bundle (`emit --rollback-to`).
 * Strictly distinct from both the target build's original version and the currently-serving
 * build's version so Helm creates a new release revision and Flux HelmRelease reconciles it.
 */
export function rollbackChartVersion(
  fromBuildId: string,
  toBuildId: string,
  sequence: number,
): string {
  assertSafeBuildId(fromBuildId);
  assertSafeBuildId(toBuildId);
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new Error(
      `Invalid rollback sequence ${JSON.stringify(sequence)}: expected positive integer.`,
    );
  }
  const digest = createHash("sha256")
    .update(`rollback\0${fromBuildId}\0${toBuildId}\0${sequence}`)
    .digest("hex")
    .slice(0, 8);
  const safeTargetSuffix = toBuildId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 18)
    .replace(/-+$/, "");
  return `0.1.0-rb${sequence}-${[safeTargetSuffix, `b${digest}`].filter(Boolean).join("-")}`;
}

export type CutoverImageCapabilityCheck =
  | { status: "verified"; contractVersion: number; capabilities: string[]; source: string }
  | { status: "unsupported"; reason: string; source: string }
  | { status: "unverifiable"; reason: string };

function evaluateCutoverOciConfigLabels(
  configObj: Record<string, unknown>,
  source: string,
): CutoverImageCapabilityCheck {
  const rawLabels = configObj.Labels;
  const labels =
    rawLabels && typeof rawLabels === "object" && !Array.isArray(rawLabels)
      ? (rawLabels as Record<string, unknown>)
      : {};
  const contractRaw =
    typeof labels[CUTOVER_OCI_CONTRACT_LABEL] === "string"
      ? labels[CUTOVER_OCI_CONTRACT_LABEL].trim()
      : "";
  const contractVersion = /^\d+$/.test(contractRaw) ? Number.parseInt(contractRaw, 10) : NaN;
  const capsRaw =
    typeof labels[CUTOVER_OCI_CAPABILITIES_LABEL] === "string"
      ? labels[CUTOVER_OCI_CAPABILITIES_LABEL]
      : "";
  const capabilities = capsRaw
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);

  if (
    Number.isInteger(contractVersion) &&
    contractVersion >= CUTOVER_CONTRACT_VERSION &&
    capabilities.includes(CUTOVER_ROLLBACK_CAPABILITY)
  ) {
    return { status: "verified", contractVersion, capabilities, source };
  }
  return {
    status: "unsupported",
    source,
    reason:
      `OCI image config (${source}) does not declare ` +
      `${CUTOVER_OCI_CONTRACT_LABEL}>=${CUTOVER_CONTRACT_VERSION} and ` +
      `${CUTOVER_OCI_CAPABILITIES_LABEL} containing ${CUTOVER_ROLLBACK_CAPABILITY} ` +
      `(found contract=${JSON.stringify(contractRaw || null)}, capabilities=${JSON.stringify(capabilities)})`,
  };
}

const OCI_INDEX_MEDIA_TYPES = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);

const OCI_IMAGE_MANIFEST_MEDIA_TYPES = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);

const MAX_OCI_INDEX_DEPTH = 4;
const MAX_OCI_INDEX_CHILDREN = 64;
/** Hard global cap on total manifest + config reads per OCI rollback capability inspection. */
export const MAX_OCI_INSPECTION_READS = 256;

interface CachedOciVerdict {
  verdict: CutoverImageCapabilityCheck;
  /**
   * Longest edge path from this digest down to any runnable leaf manifest (leaf = 0,
   * index = 1 + max(child subtreeHeight)). Combined with the current `depth` on every memo
   * hit so `MAX_OCI_INDEX_DEPTH` enforcement is 100% independent of DAG traversal order.
   */
  subtreeHeight: number;
}

interface OciReadBudget {
  reads: number;
  maxReads: number;
}

interface OciInspectionState {
  /** Memoized completed verdicts keyed by canonical lowercase `sha256:...` digest (DAG dedup). */
  completedVerdicts: Map<string, CachedOciVerdict>;
  /** Shared read budget across EVERY backend attempt of one inspection call. */
  budget: OciReadBudget;
}

interface OciRefInspectionResult {
  verdict: CutoverImageCapabilityCheck;
  subtreeHeight: number;
  depthExceeded?: boolean;
  budgetExceeded?: boolean;
}

function repositoryWithoutTagOrDigest(imageRef: string): string {
  const trimmed = imageRef.trim();
  const atIdx = trimmed.lastIndexOf("@");
  const namePart = atIdx === -1 ? trimmed : trimmed.slice(0, atIdx);
  const lastSlash = namePart.lastIndexOf("/");
  const lastColon = namePart.lastIndexOf(":");
  // Only strip `:tag` when the colon appears AFTER the last `/` (never strip `host:port`).
  return lastColon > lastSlash ? namePart.slice(0, lastColon) : namePart;
}

function isNonRunnableAttestationDescriptor(desc: Record<string, unknown>): boolean {
  const platform =
    desc.platform && typeof desc.platform === "object" && !Array.isArray(desc.platform)
      ? (desc.platform as Record<string, unknown>)
      : null;
  const os = typeof platform?.os === "string" ? platform.os : "";
  const arch = typeof platform?.architecture === "string" ? platform.architecture : "";
  if (os === "unknown" && arch === "unknown") {
    return true;
  }
  const annotations =
    desc.annotations && typeof desc.annotations === "object" && !Array.isArray(desc.annotations)
      ? (desc.annotations as Record<string, unknown>)
      : null;
  // Never let a spoofed attestation annotation skip a descriptor that declares a runnable OS/arch.
  return annotations?.["vnd.docker.reference.type"] === "attestation-manifest" && !os && !arch;
}

function formatDescriptorPlatform(desc: Record<string, unknown>): string {
  const platform =
    desc.platform && typeof desc.platform === "object" && !Array.isArray(desc.platform)
      ? (desc.platform as Record<string, unknown>)
      : null;
  if (!platform) return "unspecified-platform";
  const os = typeof platform.os === "string" ? platform.os : "";
  const arch = typeof platform.architecture === "string" ? platform.architecture : "";
  const variant = typeof platform.variant === "string" ? platform.variant : "";
  if (!os && !arch) return "unspecified-platform";
  return [os || "?", arch || "?", variant].filter(Boolean).join("/");
}

interface OciManifestBackend {
  name: string;
  fetchManifest: (
    ref: string,
  ) => Promise<{ ok: true; manifest: Record<string, unknown> } | { ok: false; reason: string }>;
  fetchConfig: (
    ref: string,
  ) => Promise<{ ok: true; config: Record<string, unknown> } | { ok: false; reason: string }>;
}

async function execOciJson(
  source: string,
  cmd: string,
  args: string[],
): Promise<{ ok: true; value: unknown } | { ok: false; reason: string }> {
  let res: ExecCaptureResult;
  try {
    res = await execCapture(cmd, args, { timeoutMs: EXEC_TIMEOUTS.kubectl });
  } catch (err) {
    return {
      ok: false,
      reason: `${source}: ${sanitizeForTerminal(err instanceof Error ? err.message : String(err))}`,
    };
  }
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    const firstErr = res.stderr.trim().split("\n")[0];
    return {
      ok: false,
      reason: firstErr
        ? `${source}: ${sanitizeForTerminal(firstErr)}`
        : `${source}: exited ${res.exitCode}`,
    };
  }
  try {
    return { ok: true, value: JSON.parse(res.stdout) };
  } catch {
    return { ok: false, reason: `${source}: returned non-JSON output` };
  }
}

async function verifyOciRefWithBackend(
  backend: OciManifestBackend,
  ref: string,
  depth: number,
  activeAncestors: Set<string>,
  state: OciInspectionState,
): Promise<OciRefInspectionResult> {
  const digest = extractCutoverImageDigest(ref);
  // Retain strict ancestor cycle detection BEFORE memo lookup so cycles are always refused.
  if (activeAncestors.has(digest)) {
    return {
      verdict: {
        status: "unsupported",
        source: backend.name,
        reason: `cyclic OCI image index reference on ${digest}`,
      },
      subtreeHeight: 0,
    };
  }
  if (depth > MAX_OCI_INDEX_DEPTH) {
    // Never cache depth-exceeded verdicts: a digest may be valid at a shallower depth.
    return {
      verdict: {
        status: "unsupported",
        source: backend.name,
        reason: `OCI image index nesting depth exceeded ${MAX_OCI_INDEX_DEPTH}`,
      },
      subtreeHeight: 0,
      depthExceeded: true,
    };
  }
  // Memoize completed digest verdicts across DAG branches so shared manifests/configs are
  // fetched and verified at most once per backend, while checking `depth + subtreeHeight`
  // on every hit so the depth cap is strictly order-independent.
  const cached = state.completedVerdicts.get(digest);
  if (cached) {
    if (depth + cached.subtreeHeight > MAX_OCI_INDEX_DEPTH) {
      return {
        verdict: {
          status: "unsupported",
          source: backend.name,
          reason: `OCI image index nesting depth exceeded ${MAX_OCI_INDEX_DEPTH}`,
        },
        subtreeHeight: cached.subtreeHeight,
        depthExceeded: true,
      };
    }
    return { verdict: cached.verdict, subtreeHeight: cached.subtreeHeight };
  }

  const record = (
    verdict: CutoverImageCapabilityCheck,
    subtreeHeight: number,
  ): OciRefInspectionResult => {
    state.completedVerdicts.set(digest, { verdict, subtreeHeight });
    return { verdict, subtreeHeight };
  };

  if (state.budget.reads >= state.budget.maxReads) {
    return {
      verdict: {
        status: "unsupported",
        source: backend.name,
        reason: `OCI image index inspection exceeded budget of ${state.budget.maxReads} manifest/config reads`,
      },
      subtreeHeight: 0,
      budgetExceeded: true,
    };
  }
  state.budget.reads++;

  const nextAncestors = new Set(activeAncestors);
  nextAncestors.add(digest);

  const manifestRes = await backend.fetchManifest(ref);
  if (!manifestRes.ok) {
    return record({ status: "unverifiable", reason: manifestRes.reason }, 0);
  }
  const manifest = manifestRes.manifest;
  const mediaType = typeof manifest.mediaType === "string" ? manifest.mediaType : "";
  const isIndex = OCI_INDEX_MEDIA_TYPES.has(mediaType) || Array.isArray(manifest.manifests);

  if (isIndex) {
    if (!Array.isArray(manifest.manifests)) {
      return record(
        {
          status: "unsupported",
          source: backend.name,
          reason: `OCI image index (${digest}) has no manifests array`,
        },
        0,
      );
    }
    const runnableChildren: Record<string, unknown>[] = [];
    for (const rawDesc of manifest.manifests) {
      if (!rawDesc || typeof rawDesc !== "object" || Array.isArray(rawDesc)) {
        return record(
          {
            status: "unsupported",
            source: backend.name,
            reason: `OCI image index (${digest}) contains a malformed manifest descriptor`,
          },
          0,
        );
      }
      const desc = rawDesc as Record<string, unknown>;
      if (isNonRunnableAttestationDescriptor(desc)) continue;
      runnableChildren.push(desc);
    }
    if (runnableChildren.length === 0) {
      return record(
        {
          status: "unsupported",
          source: backend.name,
          reason: `OCI image index (${digest}) contains no runnable platform manifests`,
        },
        0,
      );
    }
    if (runnableChildren.length > MAX_OCI_INDEX_CHILDREN) {
      return record(
        {
          status: "unsupported",
          source: backend.name,
          reason: `OCI image index (${digest}) exceeds ${MAX_OCI_INDEX_CHILDREN} runnable platform manifests`,
        },
        0,
      );
    }

    const repo = repositoryWithoutTagOrDigest(ref);
    let minContractVersion = Infinity;
    let sharedCaps: Set<string> | null = null;
    let maxChildHeight = 0;
    const verifiedPlatforms: string[] = [];

    for (const desc of runnableChildren) {
      const platformLabel = formatDescriptorPlatform(desc);
      const rawChildDigest = typeof desc.digest === "string" ? desc.digest.trim() : "";
      if (!BARE_SHA256_DIGEST_RE.test(rawChildDigest)) {
        return record(
          {
            status: "unsupported",
            source: backend.name,
            reason: `OCI image index child (${platformLabel}) has invalid digest ${JSON.stringify(desc.digest)}`,
          },
          1 + maxChildHeight,
        );
      }
      const childDigest = rawChildDigest.toLowerCase();
      const childRef = `${repo}@${childDigest}`;
      const childResult = await verifyOciRefWithBackend(
        backend,
        childRef,
        depth + 1,
        nextAncestors,
        state,
      );
      maxChildHeight = Math.max(maxChildHeight, childResult.subtreeHeight);
      const childCheck = childResult.verdict;
      if (childCheck.status === "unsupported") {
        const verdict: CutoverImageCapabilityCheck = {
          status: "unsupported",
          source: childCheck.source,
          reason:
            `OCI image index child ${platformLabel} (${childDigest}) failed rollback capability ` +
            `verification: ${childCheck.reason}`,
        };
        // Never cache depth-exceeded or budget-exceeded failures onto parent indexes.
        if (childResult.depthExceeded || childResult.budgetExceeded) {
          return {
            verdict,
            subtreeHeight: 1 + maxChildHeight,
            ...(childResult.depthExceeded ? { depthExceeded: true } : {}),
            ...(childResult.budgetExceeded ? { budgetExceeded: true } : {}),
          };
        }
        return record(verdict, 1 + maxChildHeight);
      }
      if (childCheck.status === "unverifiable") {
        return record(
          {
            status: "unverifiable",
            reason: `could not inspect OCI image index child ${platformLabel} (${childDigest}): ${childCheck.reason}`,
          },
          1 + maxChildHeight,
        );
      }
      minContractVersion = Math.min(minContractVersion, childCheck.contractVersion);
      if (sharedCaps === null) {
        sharedCaps = new Set(childCheck.capabilities);
      } else {
        for (const cap of sharedCaps) {
          if (!childCheck.capabilities.includes(cap)) sharedCaps.delete(cap);
        }
      }
      verifiedPlatforms.push(`${platformLabel}@${childDigest.slice(0, 19)}`);
    }

    const subtreeHeight = 1 + maxChildHeight;
    const capabilities = sharedCaps ? [...sharedCaps] : [];
    if (
      !Number.isFinite(minContractVersion) ||
      minContractVersion < CUTOVER_CONTRACT_VERSION ||
      !capabilities.includes(CUTOVER_ROLLBACK_CAPABILITY)
    ) {
      return record(
        {
          status: "unsupported",
          source: backend.name,
          reason: `OCI image index (${digest}) children do not all declare ${CUTOVER_ROLLBACK_CAPABILITY}`,
        },
        subtreeHeight,
      );
    }
    return record(
      {
        status: "verified",
        contractVersion: minContractVersion,
        capabilities,
        source: `${backend.name} index (${verifiedPlatforms.length} runnable platform(s): ${verifiedPlatforms.join(", ")})`,
      },
      subtreeHeight,
    );
  }

  // Single-platform OCI/Docker image manifest: must have a config descriptor.
  const configDesc =
    manifest.config && typeof manifest.config === "object" && !Array.isArray(manifest.config)
      ? (manifest.config as Record<string, unknown>)
      : null;
  if (
    !configDesc ||
    typeof configDesc.digest !== "string" ||
    !BARE_SHA256_DIGEST_RE.test(configDesc.digest.trim())
  ) {
    return record(
      {
        status: "unsupported",
        source: backend.name,
        reason:
          `OCI manifest (${mediaType || "unknown"}) for ${digest} is neither a runnable image ` +
          `manifest nor an image index`,
      },
      0,
    );
  }

  if (state.budget.reads >= state.budget.maxReads) {
    return {
      verdict: {
        status: "unsupported",
        source: backend.name,
        reason: `OCI image index inspection exceeded budget of ${state.budget.maxReads} manifest/config reads`,
      },
      subtreeHeight: 0,
      budgetExceeded: true,
    };
  }
  state.budget.reads++;

  const cfgRes = await backend.fetchConfig(ref);
  if (!cfgRes.ok) {
    return record({ status: "unverifiable", reason: cfgRes.reason }, 0);
  }
  return record(evaluateCutoverOciConfigLabels(cfgRes.config, backend.name), 0);
}

/**
 * Inspect the immutable OCI config labels of a digest-pinned cutover Job image without pulling
 * its layers. For multi-arch OCI image indexes / Docker manifest lists, EVERY runnable child
 * platform manifest MUST positively declare `rollback-v1` before the index digest is accepted
 * (so a Job scheduled onto another architecture can never receive an unverified child).
 *
 * Distinguishes:
 *  - `verified`: single-platform image manifest — or EVERY runnable child of an OCI index —
 *    was inspected cleanly and declares contract >= 2 + `rollback-v1`.
 *  - `unsupported`: single-platform image manifest — or ANY runnable child of an OCI index —
 *    lacks rollback capability (hard refusal, even with `--allow-unverified-cutover-image`).
 *  - `unverifiable`: manifest/config could not be inspected cleanly (offline / no CLI / local
 *    daemon cannot prove a single-arch pull is not an OCI index).
 */
export async function inspectCutoverImageRollbackCapability(
  imageRef: string,
  opts?: { maxReads?: number },
): Promise<CutoverImageCapabilityCheck> {
  assertDigestPinnedCutoverImage(imageRef);
  const maxReads = opts?.maxReads ?? MAX_OCI_INSPECTION_READS;

  const extractOciImageConfigWrapper = (
    value: unknown,
  ): { ok: true; config: Record<string, unknown> } | { ok: false; reason: string } => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: "returned non-object OCI image config JSON" };
    }
    const cfg = (value as { config?: unknown }).config;
    if (cfg === undefined || cfg === null) {
      // Synthetic / empty image config with no `config` block has empty labels → unsupported.
      return { ok: true, config: {} };
    }
    if (typeof cfg !== "object" || Array.isArray(cfg)) {
      return { ok: false, reason: "returned malformed OCI config block" };
    }
    return { ok: true, config: cfg as Record<string, unknown> };
  };

  const manifestBackends: OciManifestBackend[] = [
    {
      name: "crane",
      fetchManifest: async (ref) => {
        const res = await execOciJson("crane manifest", "crane", ["manifest", ref]);
        if (!res.ok) return res;
        if (!res.value || typeof res.value !== "object" || Array.isArray(res.value)) {
          return { ok: false, reason: "crane manifest: returned non-object JSON" };
        }
        return { ok: true, manifest: res.value as Record<string, unknown> };
      },
      fetchConfig: async (ref) => {
        const res = await execOciJson("crane config", "crane", ["config", ref]);
        if (!res.ok) return res;
        const extracted = extractOciImageConfigWrapper(res.value);
        return extracted.ok
          ? extracted
          : { ok: false, reason: `crane config: ${extracted.reason}` };
      },
    },
    {
      name: "skopeo",
      fetchManifest: async (ref) => {
        const res = await execOciJson("skopeo inspect --raw", "skopeo", [
          "inspect",
          "--raw",
          `docker://${ref}`,
        ]);
        if (!res.ok) return res;
        if (!res.value || typeof res.value !== "object" || Array.isArray(res.value)) {
          return { ok: false, reason: "skopeo inspect --raw: returned non-object JSON" };
        }
        return { ok: true, manifest: res.value as Record<string, unknown> };
      },
      fetchConfig: async (ref) => {
        const res = await execOciJson("skopeo inspect --config", "skopeo", [
          "inspect",
          "--config",
          `docker://${ref}`,
        ]);
        if (!res.ok) return res;
        const extracted = extractOciImageConfigWrapper(res.value);
        return extracted.ok
          ? extracted
          : { ok: false, reason: `skopeo inspect --config: ${extracted.reason}` };
      },
    },
    {
      name: "docker buildx imagetools",
      fetchManifest: async (ref) => {
        const res = await execOciJson("docker buildx imagetools inspect --raw", "docker", [
          "buildx",
          "imagetools",
          "inspect",
          "--raw",
          ref,
        ]);
        if (!res.ok) return res;
        if (!res.value || typeof res.value !== "object" || Array.isArray(res.value)) {
          return {
            ok: false,
            reason: "docker buildx imagetools inspect --raw: returned non-object JSON",
          };
        }
        return { ok: true, manifest: res.value as Record<string, unknown> };
      },
      fetchConfig: async (ref) => {
        const res = await execOciJson("docker buildx imagetools inspect", "docker", [
          "buildx",
          "imagetools",
          "inspect",
          "--format",
          "{{json .Image.Config}}",
          ref,
        ]);
        if (!res.ok) return res;
        if (res.value === null) {
          return { ok: true, config: {} };
        }
        if (typeof res.value !== "object" || Array.isArray(res.value)) {
          return {
            ok: false,
            reason: "docker buildx imagetools inspect: returned non-object config JSON",
          };
        }
        return { ok: true, config: res.value as Record<string, unknown> };
      },
    },
  ];

  // Share ONE read budget across ALL backend attempts (manifest backends + local daemon
  // fallbacks) so multi-backend retries can never multiply total reads past `maxReads`.
  const budget: OciReadBudget = { reads: 0, maxReads };
  const failures: string[] = [];
  for (const backend of manifestBackends) {
    const state: OciInspectionState = {
      completedVerdicts: new Map(),
      budget,
    };
    const { verdict } = await verifyOciRefWithBackend(backend, imageRef, 0, new Set(), state);
    if (verdict.status === "verified" || verdict.status === "unsupported") {
      return verdict;
    }
    failures.push(verdict.reason);
  }

  // Local daemon fallback (`docker` / `podman`): a local pull of a multi-arch OCI index only
  // stores ONE host platform's config, so local inspect can hard-refuse an unsupported config
  // immediately, and may accept `verified` ONLY when `Descriptor.mediaType` positively proves
  // the digest is a single-platform image manifest (never an OCI index / unknown manifest type).
  for (const local of [
    { source: "docker image inspect", cmd: "docker" },
    { source: "podman image inspect", cmd: "podman" },
  ]) {
    if (budget.reads >= budget.maxReads) {
      return {
        status: "unsupported",
        source: local.source,
        reason: `OCI image index inspection exceeded budget of ${budget.maxReads} manifest/config reads`,
      };
    }
    budget.reads++;
    const res = await execOciJson(local.source, local.cmd, [
      "image",
      "inspect",
      "--format",
      "{{json .}}",
      imageRef,
    ]);
    if (!res.ok) {
      failures.push(res.reason);
      continue;
    }
    if (!res.value || typeof res.value !== "object" || Array.isArray(res.value)) {
      continue;
    }
    const obj = res.value as Record<string, unknown>;
    const rawConfig = obj.Config;
    if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
      continue;
    }
    const verdict = evaluateCutoverOciConfigLabels(
      rawConfig as Record<string, unknown>,
      local.source,
    );
    if (verdict.status === "unsupported") {
      return verdict;
    }
    const desc =
      obj.Descriptor && typeof obj.Descriptor === "object" && !Array.isArray(obj.Descriptor)
        ? (obj.Descriptor as Record<string, unknown>)
        : null;
    const descMediaType = typeof desc?.mediaType === "string" ? desc.mediaType : "";
    if (OCI_IMAGE_MANIFEST_MEDIA_TYPES.has(descMediaType)) {
      return verdict;
    }
    if (OCI_INDEX_MEDIA_TYPES.has(descMediaType)) {
      failures.push(
        `${local.source}: local image is a multi-arch OCI index (${descMediaType}) whose sibling ` +
          `platforms cannot be verified locally; inspect against the registry with crane, skopeo, ` +
          `or docker buildx imagetools`,
      );
    } else {
      failures.push(
        `${local.source}: local inspect cannot confirm whether this digest is a single-platform ` +
          `manifest or a multi-arch OCI index; inspect against the registry with crane, skopeo, ` +
          `or docker buildx imagetools`,
      );
    }
  }

  return {
    status: "unverifiable",
    reason:
      failures.length > 0
        ? `could not inspect OCI labels (${failures.slice(0, 2).join("; ")})`
        : "no container runtime / crane / skopeo could inspect OCI labels locally or from the registry",
  };
}

function normalizeVerifiedEntryDigest(key: string): string | null {
  const trimmed = key.trim();
  if (BARE_SHA256_DIGEST_RE.test(trimmed)) return trimmed.toLowerCase();
  if (CASE_INSENSITIVE_IMAGE_DIGEST_RE.test(trimmed)) {
    return trimmed.slice(trimmed.lastIndexOf("@") + 1).toLowerCase();
  }
  return null;
}

function isDigestRecordedRollbackCapable(
  priorBundle: EmitMetadata,
  imageRefOrDigest: string,
): boolean {
  const targetDigest = normalizeVerifiedEntryDigest(imageRefOrDigest);
  if (!targetDigest || !priorBundle.verifiedCutoverImages) return false;
  for (const [key, caps] of Object.entries(priorBundle.verifiedCutoverImages)) {
    if (
      normalizeVerifiedEntryDigest(key) === targetDigest &&
      Array.isArray(caps) &&
      caps.includes(CUTOVER_ROLLBACK_CAPABILITY)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve the cutover Job image for `emit --rollback-to` by binding rollback capability to
 * positive OCI label evidence for the canonical `sha256:...` digest (never to repository
 * aliases and never trusting a forward bundle's claim alone).
 *
 *  - Live OCI labels on the supplied ref are ALWAYS checked first: an image whose config
 *    lacks `rollback-v1` is hard-refused even with `--allow-unverified-cutover-image`.
 *  - When live OCI inspection succeeds (`verified`), capability is bound to the canonical
 *    `sha256:...` digest in `verifiedCutoverImages`.
 *  - When OCI inspection is unavailable offline (`unverifiable`):
 *      1. If `priorBundle.verifiedCutoverImages` already carries positive OCI proof for the
 *         exact canonical `sha256:...` digest, it is accepted.
 *      2. Otherwise, any unverified ref — including a repository alias (`mirror@sha256:<same>`)
 *         of the unverified prior digest — is refused by default. Only an explicit
 *         `--cutover-image` with a strictly DIFFERENT `sha256:...` digest PLUS explicit
 *         `--allow-unverified-cutover-image` is permitted offline (without stamping
 *         `verifiedCutoverImages`).
 */
async function resolveVerifiedRollbackCutoverImage(opts: {
  priorBundle: EmitMetadata;
  priorCutoverImage: string;
  explicitCutoverImage: string;
  allowUnverifiedCutoverImage: boolean;
  currentBuildId: string;
}): Promise<{ cutoverImage: string; digest: string; verified: boolean }> {
  const {
    priorBundle,
    priorCutoverImage,
    explicitCutoverImage,
    allowUnverifiedCutoverImage,
    currentBuildId,
  } = opts;

  const priorDigest =
    priorCutoverImage && CASE_INSENSITIVE_IMAGE_DIGEST_RE.test(priorCutoverImage)
      ? priorCutoverImage.slice(priorCutoverImage.lastIndexOf("@") + 1).toLowerCase()
      : null;

  const targetRef = explicitCutoverImage || priorCutoverImage;
  if (!targetRef) {
    throw new Error(
      `Cannot emit a forward rollback bundle: prior bundle "${currentBuildId}" has no pinned ` +
        `values.cutover.image. Pass a rollback-capable digest via --cutover-image ` +
        `<name@sha256:...> (or ADAPTER_K8S_CUTOVER_IMAGE).`,
    );
  }
  const targetDigest = extractCutoverImageDigest(targetRef);

  // Always inspect OCI labels for whatever ref was supplied so a live legacy image can never
  // slip through under any repository name or flag.
  const check = await inspectCutoverImageRollbackCapability(targetRef);
  if (check.status === "verified") {
    return { cutoverImage: targetRef, digest: targetDigest, verified: true };
  }
  if (check.status === "unsupported") {
    const label = explicitCutoverImage
      ? `--cutover-image ${explicitCutoverImage}`
      : `values.cutover.image (${priorCutoverImage})`;
    throw new Error(
      `Refusing ${label} (digest ${targetDigest}) for rollback: ${check.reason}. ` +
        `A legacy cutover Job image ignores metadata.rollback and would run forward promotion ` +
        `instead. Build and push a rollback-capable cutover Job image from ` +
        `docker/cutover-job.Dockerfile carrying ${CUTOVER_OCI_CONTRACT_LABEL}="${CUTOVER_CONTRACT_VERSION}" ` +
        `and ${CUTOVER_OCI_CAPABILITIES_LABEL}="${CUTOVER_ROLLBACK_CAPABILITY}".`,
    );
  }

  // OCI labels could not be inspected live (`unverifiable`): accept if positive OCI proof
  // was already recorded for this exact canonical content digest (`sha256:...`).
  if (isDigestRecordedRollbackCapable(priorBundle, targetDigest)) {
    return { cutoverImage: targetRef, digest: targetDigest, verified: true };
  }

  if (!explicitCutoverImage) {
    throw new Error(
      `Cannot inherit unverified values.cutover.image (${priorCutoverImage}, digest ${targetDigest}) ` +
        `from bundle "${currentBuildId}": a forward bundle alone cannot vouch that this digest ` +
        `implements ${CUTOVER_ROLLBACK_CAPABILITY}, and ${check.reason}. Run where docker, ` +
        `podman, crane, or skopeo can verify the OCI labels (${CUTOVER_OCI_CONTRACT_LABEL}>=${CUTOVER_CONTRACT_VERSION}, ` +
        `${CUTOVER_OCI_CAPABILITIES_LABEL}=${CUTOVER_ROLLBACK_CAPABILITY}) on this digest, or ` +
        `pass a verified rollback-capable digest via --cutover-image <name@sha256:...> ` +
        `(or ADAPTER_K8S_CUTOVER_IMAGE).`,
    );
  }

  // Compare canonical lowercase `sha256:...` digests (NOT full repository strings) so a
  // repository alias such as `cutover-mirror@sha256:<same>` — even when the prior values file
  // was hand-edited with uppercase hex — can never bypass the refusal for an unverified SHA.
  if (priorDigest && targetDigest.toLowerCase() === priorDigest) {
    throw new Error(
      `Refusing to emit a rollback bundle with unverified prior digest ${targetDigest} ` +
        `(supplied as ${explicitCutoverImage}): ${check.reason}. Renaming or mirroring the ` +
        `repository for the same unverified SHA does not verify ${CUTOVER_ROLLBACK_CAPABILITY}. ` +
        `Verify the image's OCI labels online (docker/podman/crane/skopeo) or build and push a ` +
        `distinct rollback-capable digest.`,
    );
  }

  if (!allowUnverifiedCutoverImage) {
    throw new Error(
      `Refusing unverified --cutover-image ${explicitCutoverImage} (digest ${targetDigest}) for ` +
        `rollback: positive OCI label evidence (${CUTOVER_OCI_CONTRACT_LABEL}>=${CUTOVER_CONTRACT_VERSION}, ` +
        `${CUTOVER_OCI_CAPABILITIES_LABEL}=${CUTOVER_ROLLBACK_CAPABILITY}) is required, and ` +
        `${check.reason}. Run where docker, podman, crane, or skopeo can verify this digest, or ` +
        `in an air-gapped environment assert explicit trust with --allow-unverified-cutover-image.`,
    );
  }

  console.warn(
    `  ! --allow-unverified-cutover-image set: could not verify OCI labels on ` +
      `${explicitCutoverImage} (${targetDigest}: ${check.reason}); proceeding with explicit ` +
      `operator trust without marking this digest OCI-verified in emit-metadata.json.`,
  );
  return { cutoverImage: explicitCutoverImage, digest: targetDigest, verified: false };
}

function loadPriorBundleCompositionPlan(sourceChartDir: string): CompositionPlan | null {
  const templatePath = path.join(sourceChartDir, "templates", "composition-plan.yaml");
  if (!existsSync(templatePath)) return null;
  const content = readFileSync(templatePath, "utf-8");
  const digestMatch = content.match(
    /adapter-k8s\.dev\/composition-digest:\s*"(sha256:[a-f0-9]{64})"/,
  );
  const blockMatch = content.match(/\n  plan\.json: \|-\n([\s\S]+?)\n?$/);
  if (!digestMatch?.[1] || !blockMatch?.[1]) {
    throw new Error(
      `Cannot read composition plan from ${templatePath}: missing composition digest annotation or plan.json block.`,
    );
  }
  const rawPlanJson = blockMatch[1]
    .split("\n")
    .map((line) => (line.startsWith("    ") ? line.slice(4) : line))
    .join("\n")
    .split('{{ "{{" }}')
    .join("{{");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPlanJson);
  } catch (err) {
    throw new Error(
      `Cannot parse composition plan JSON from ${templatePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return parseAndVerifyCompositionPlan(parsed, digestMatch[1] as CompositionPlanDigest);
}

/**
 * Emit a FORWARD GitOps rollback bundle (`adapter-k8s emit --rollback-to <buildId>`).
 *
 * Why forward instead of `git revert`:
 *   1. Reverting a bundle PR restores an old cutover Job name that ALREADY RAN and completed
 *      in Kubernetes, so Kubernetes never re-runs it;
 *   2. Reverting restores old Service selectors pointing at an even earlier build that E6 GC
 *      already deleted — draining stable Services to zero endpoints;
 *   3. Under `--secrets sops` + Flux prune, reverting can prune the currently-serving build's
 *      dispatch Secret before traffic moves away from it.
 *
 * This function starts from the currently committed prior bundle (serving build B), verifies
 * that `<buildId>` IS the retained previous build (A), keeps B's serving resources and
 * selectors untouched during sync, bumps `Chart.yaml`, and renders a FRESH cutover Job +
 * emit-metadata ConfigMap carrying `rollback: { fromBuildId: B, toBuildId: A, sequence }`.
 * When reconciled, the in-cluster Job verifies A's retained resources still exist live,
 * scales A back up to B's capacity, verifies `/readyz` + gates, moves the routing tier to A,
 * flips selectors, swaps cluster state, and parks B.
 */
async function runEmitRollback(options: EmitOptions): Promise<void> {
  const { projectDir, releaseName, previousBundle, previousBuild, firstDeploy } = options;
  const targetBuildId = options.rollbackTo!;
  assertSafeBuildId(targetBuildId);

  if (
    options.manifests !== undefined &&
    options.manifests !== "render" &&
    options.manifests !== "skip"
  ) {
    throw new Error(
      `Invalid --manifests mode ${JSON.stringify(options.manifests as string)}: expected ` +
        `"render" (default) or "skip".`,
    );
  }
  if (firstDeploy) {
    throw new Error(
      `--rollback-to and --first-deploy contradict each other: there is no retained previous ` +
        `build on a first deploy.`,
    );
  }
  if (previousBuild !== undefined) {
    throw new Error(
      `--rollback-to cannot be combined with --previous-build: a forward rollback bundle reads ` +
        `the currently committed bundle (via --previous-bundle <path> or the local bundle ` +
        `directory) so it can preserve serving resources and verify the retained rollback target.`,
    );
  }
  if (options.cutover === "none") {
    throw new Error(
      `--rollback-to requires --cutover job so the in-cluster cutover Job safely scales up, ` +
        `verifies, and re-promotes the retained build without moving Service selectors at sync ` +
        `time. For cutover.mode: none releases, roll back with \`adapter-k8s rollback\` instead.`,
    );
  }
  if (options.sopsAgeRecipients !== undefined || options.sopsConfig !== undefined) {
    throw new Error(
      `--sops-age-recipient and --sops-config are not used with --rollback-to: a forward ` +
        `rollback bundle preserves the prior bundle's encrypted secrets/ verbatim without ` +
        `re-encrypting.`,
    );
  }

  const bundleDirRelative = path.join(".k8s-adapter", gitopsDirName());
  const bundleDir = path.join(projectDir, bundleDirRelative);
  const sourceBundleDir =
    previousBundle !== undefined
      ? (() => {
          const resolved = path.resolve(projectDir, previousBundle);
          return path.basename(resolved) === "emit-metadata.json"
            ? path.dirname(resolved)
            : resolved;
        })()
      : bundleDir;

  // Read namespace from infrastructure.json when present (cross-checking against the prior
  // bundle to prevent cross-wiring); if absent during a bare cluster-repo incident rollback
  // with --previous-bundle, trust the validated prior bundle's namespace.
  let expectedNamespace: string | undefined;
  const infraPath = infrastructurePath(projectDir);
  if (existsSync(infraPath)) {
    let infra: Record<string, string | undefined>;
    try {
      infra = JSON.parse(readFileSync(infraPath, "utf-8"));
    } catch (err) {
      throw new Error(
        `Failed to parse ${infraPath}: ${err instanceof Error ? err.message : String(err)}.`,
      );
    }
    expectedNamespace = resolveK8sNamespace(infra.namespace);
  } else if (previousBundle === undefined) {
    throw new Error(
      "infrastructure.json not found. Run `npx adapter-k8s init` first, or pass " +
        "`--previous-bundle <path>` pointing at the currently committed bundle.",
    );
  }

  const priorBundle =
    previousBundle !== undefined
      ? readPreviousBundleMetadata(path.resolve(projectDir, previousBundle), {
          releaseName,
          ...(expectedNamespace !== undefined ? { namespace: expectedNamespace } : {}),
        })
      : readPriorBundleMetadata(bundleDir, {
          releaseName,
          ...(expectedNamespace !== undefined ? { namespace: expectedNamespace } : {}),
        });
  if (priorBundle === null) {
    throw new Error(
      `Cannot emit a forward rollback bundle for "${targetBuildId}": no prior bundle exists at ` +
        `${path.join(bundleDir, "emit-metadata.json")}. Pass --previous-bundle <path> pointing ` +
        `at the currently committed bundle, or run from a checkout holding it.`,
    );
  }
  if (priorBundle.cutover !== "job") {
    throw new Error(
      `Cannot emit a forward rollback bundle from a cutover.mode: none bundle (build ` +
        `"${priorBundle.buildId}"). Forward GitOps rollback bundles require a --cutover job ` +
        `release; for mode: none releases, run \`adapter-k8s rollback\` instead.`,
    );
  }

  const currentBuildId = priorBundle.buildId;
  if (targetBuildId === currentBuildId) {
    throw new Error(
      `Cannot roll back to build "${targetBuildId}": it is already the currently serving build ` +
        `recorded in the prior bundle.`,
    );
  }
  if (!priorBundle.previousBuildId) {
    throw new Error(
      `Cannot roll back to build "${targetBuildId}": the prior bundle (build ` +
        `"${currentBuildId}") was a first deploy with no retained previous build.`,
    );
  }
  if (targetBuildId !== priorBundle.previousBuildId) {
    throw new Error(
      `Cannot roll back to build "${targetBuildId}": the prior bundle (serving ` +
        `"${currentBuildId}") only retains previous build "${priorBundle.previousBuildId}". ` +
        `Earlier builds have already been deleted by post-cutover cleanup and their resources ` +
        `are gone. Roll back to "${priorBundle.previousBuildId}" instead, or rebuild and emit ` +
        `"${targetBuildId}" as a new forward build.`,
    );
  }

  const sourceChartDir = path.join(sourceBundleDir, "chart");
  const sourceValuesPath = path.join(sourceBundleDir, "values", "values.yaml");
  if (
    !existsSync(path.join(sourceChartDir, "Chart.yaml")) ||
    !existsSync(path.join(sourceChartDir, "values.yaml")) ||
    !existsSync(path.join(sourceChartDir, "templates", "cutover-rbac.yaml")) ||
    !existsSync(sourceValuesPath)
  ) {
    throw new Error(
      `Cannot emit a forward rollback bundle from ${sourceBundleDir}: the prior bundle is ` +
        `missing required job-mode chart/values files (expected chart/Chart.yaml, ` +
        `chart/values.yaml, chart/templates/cutover-rbac.yaml, and values/values.yaml).`,
    );
  }

  const namespace = priorBundle.namespace;
  assertSafeNamespace(namespace);
  assertSafeImageRegistry(priorBundle.registry);

  const { header, values } = parseChartValues(readFileSync(sourceValuesPath, "utf-8"));
  const cutoverValues = values.cutover as Record<string, unknown> | undefined;
  if (!cutoverValues) {
    throw new Error(
      `Cannot emit a forward rollback bundle: prior bundle values/values.yaml has no "cutover" gate.`,
    );
  }
  const priorCutoverImage =
    typeof cutoverValues.image === "string" ? cutoverValues.image.trim() : "";
  const explicitCutoverImage =
    options.cutoverImage?.trim() || process.env.ADAPTER_K8S_CUTOVER_IMAGE?.trim() || "";
  const {
    cutoverImage,
    digest: cutoverImageDigest,
    verified: cutoverImageVerified,
  } = await resolveVerifiedRollbackCutoverImage({
    priorBundle,
    priorCutoverImage,
    explicitCutoverImage,
    allowUnverifiedCutoverImage: options.allowUnverifiedCutoverImage === true,
    currentBuildId,
  });

  const currentPools = priorBundle.poolTopology;
  const currentDefaultPool = priorBundle.defaultPool;
  // copying build B's chart cannot materialize stable Services for pools that B
  // removed (Helm's empty keep policy can already have deleted them), nor safely omit Services
  // for pools that B added. Reject missing prior topology or any pool topology change BEFORE
  // emitting a rollback bundle.
  if (!priorBundle.previousPoolTopology || priorBundle.previousPoolTopology.length === 0) {
    throw new Error(
      `Cannot emit a forward rollback bundle from "${currentBuildId}" to "${targetBuildId}": ` +
        `the prior bundle does not record previousPoolTopology, so emit cannot prove that pool ` +
        `Services match between the two builds. Re-deploy "${targetBuildId}" as a fresh forward ` +
        `build (or run \`adapter-k8s rollback\` against the live cluster).`,
    );
  }
  const targetPools = priorBundle.previousPoolTopology;
  const sortedCurrentPools = [...currentPools].sort();
  const sortedTargetPools = [...targetPools].sort();
  if (
    sortedCurrentPools.length !== sortedTargetPools.length ||
    sortedCurrentPools.some((pool, i) => pool !== sortedTargetPools[i])
  ) {
    const removedInCurrent = sortedTargetPools.filter((p) => !currentPools.includes(p));
    const addedInCurrent = sortedCurrentPools.filter((p) => !targetPools.includes(p));
    const deltaParts = [
      ...(removedInCurrent.length > 0 ? [`removed pools: [${removedInCurrent.join(", ")}]`] : []),
      ...(addedInCurrent.length > 0 ? [`added pools: [${addedInCurrent.join(", ")}]`] : []),
    ];
    throw new Error(
      `Cannot emit a forward rollback bundle from "${currentBuildId}" to "${targetBuildId}": ` +
        `pool topology changed between the two builds (${deltaParts.join("; ")}). Copying ` +
        `"${currentBuildId}"'s chart cannot realize missing stable Services for removed pools ` +
        `or reconcile Services for newly added pools. Re-deploy "${targetBuildId}" as a fresh ` +
        `forward build so Helm renders the complete chart for its pool topology.`,
    );
  }
  const targetDefaultPool = priorBundle.previousDefaultPool ?? currentDefaultPool;
  if (!targetPools.includes(targetDefaultPool)) {
    throw new Error(
      `Prior bundle records previousDefaultPool ${JSON.stringify(targetDefaultPool)}, which is ` +
        `not in target pool topology [${targetPools.join(", ")}]. Refusing to emit a broken ` +
        `rollback bundle.`,
    );
  }
  const rollbackSeq = (priorBundle.rollback?.sequence ?? 0) + 1;
  const rollbackInfo = {
    fromBuildId: currentBuildId,
    toBuildId: targetBuildId,
    sequence: rollbackSeq,
  };
  const targetPlatform =
    priorBundle.targetPlatforms?.[targetBuildId] ??
    priorBundle.targetPlatforms?.[currentBuildId] ??
    "linux/amd64";

  const jobMetadata: EmitMetadata = {
    emitVersion: EMIT_VERSION,
    ...(priorBundle.adapterVersion ? { adapterVersion: priorBundle.adapterVersion } : {}),
    buildId: targetBuildId,
    previousBuildId: currentBuildId,
    previousDefaultPool: currentDefaultPool,
    previousPoolTopology: currentPools,
    releaseName,
    namespace,
    registry: priorBundle.registry,
    digests: {},
    cdnTag: cdnTagForBuildId(targetBuildId),
    poolTopology: targetPools,
    defaultPool: targetDefaultPool,
    targetPlatforms: { [targetBuildId]: targetPlatform },
    secretsMode: priorBundle.secretsMode,
    ...(priorBundle.imagePullSecrets && priorBundle.imagePullSecrets.length > 0
      ? { imagePullSecrets: priorBundle.imagePullSecrets }
      : {}),
    ...(priorBundle.cacheExistingSecret
      ? { cacheExistingSecret: priorBundle.cacheExistingSecret }
      : {}),
    cutover: "job",
    cutoverContractVersion: CUTOVER_CONTRACT_VERSION,
    ...(cutoverImageVerified
      ? {
          cutoverCapabilities: [CUTOVER_ROLLBACK_CAPABILITY],
          verifiedCutoverImages: { [cutoverImageDigest]: [CUTOVER_ROLLBACK_CAPABILITY] },
        }
      : {}),
    rollback: rollbackInfo,
    hasRouteExtJob: priorBundle.hasRouteExtJob === true,
    hasEnvoyExtensionPolicy: priorBundle.hasEnvoyExtensionPolicy === true,
    ...(priorBundle.trafficExtension ? { trafficExtension: priorBundle.trafficExtension } : {}),
    cdnEnabled: priorBundle.cdnEnabled === true,
    hasPortableOrigin: priorBundle.hasPortableOrigin === true,
    hasRoutingTier: priorBundle.hasRoutingTier === true,
    hasHealthCheckPolicy: priorBundle.hasHealthCheckPolicy === true,
    ...(priorBundle.projectId ? { projectId: priorBundle.projectId } : {}),
  };

  // assemble and validate the COMPLETE replacement bundle (including `helm
  // template` and `emit-metadata.json`) inside a temporary sibling on the same filesystem,
  // and atomically swap it into `bundleDir` ONLY after every step succeeds — so a render
  // failure never destroys an in-place prior bundle.
  mkdirSync(path.dirname(bundleDir), { recursive: true });
  const stagingDir = mkdtempSync(path.join(path.dirname(bundleDir), ".gitops-rollback-staging-"));
  try {
    console.log(
      `\n  → Writing FORWARD GitOps rollback bundle (#${rollbackSeq}: ${currentBuildId} → ` +
        `${targetBuildId}) to ${bundleDirRelative}/`,
    );
    mkdirSync(path.join(stagingDir, "chart"), { recursive: true });
    mkdirSync(path.join(stagingDir, "values"), { recursive: true });
    cpSync(sourceChartDir, path.join(stagingDir, "chart"), { recursive: true });

    const sourceSecretsDir = path.join(sourceBundleDir, "secrets");
    const copiedSopsFiles: string[] = [];
    if (priorBundle.secretsMode === "sops" && existsSync(sourceSecretsDir)) {
      mkdirSync(path.join(stagingDir, "secrets"), { recursive: true });
      for (const entry of readdirSync(sourceSecretsDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (entry.isFile() && entry.name.endsWith(".sops.yaml")) {
          const destSecret = path.join(stagingDir, "secrets", entry.name);
          cpSync(path.join(sourceSecretsDir, entry.name), destSecret);
          chmodSync(destSecret, 0o600);
          copiedSopsFiles.push(`secrets/${entry.name}`);
        }
      }
    }

    // Fresh Chart.yaml version so Helm creates a new revision and Flux reconciles it.
    const nextChartVersion = rollbackChartVersion(currentBuildId, targetBuildId, rollbackSeq);
    writeFileSync(
      path.join(stagingDir, "chart", "Chart.yaml"),
      renderChartYaml({ name: releaseName, version: nextChartVersion }),
    );

    // Pin selectors at the CURRENTLY SERVING build so applying the bundle never moves
    // traffic before the in-cluster rollback Job verifies the retained target build.
    values.activeBuildId = sanitizeK8sName(targetBuildId);
    if (values.activeDefaultPool !== undefined) {
      values.activeDefaultPool = targetDefaultPool;
    }
    values.previousBuildId = sanitizeK8sName(currentBuildId);
    values.previousDefaultPool = currentDefaultPool;
    if ("establishedPools" in values) {
      values.establishedPools = [...currentPools];
    }
    if ("retainedFallbackPool" in values) {
      values.retainedFallbackPool = "";
    }
    cutoverValues.mode = "job";
    cutoverValues.image = cutoverImage;
    cutoverValues.forcePromotion = false;
    const stagingValuesPath = path.join(stagingDir, "values", "values.yaml");
    writeFileSync(stagingValuesPath, header + JSON.stringify(values, null, 2));

    // Fresh cutover Job + rollback-specific RBAC + emit-metadata ConfigMap so Kubernetes
    // runs the rollback Job under a Role scoped to what `runRevert` actually calls (HPA
    // create for `kubectl autoscale`, target-build HPA patch, outgoing-build HPA delete,
    // EndpointSlice readiness for `waitPreviousBuildServing`, and routing-manifest snapshot
    // retention — rather than inheriting the forward bundle's Role whose HPA patch names only
    // the outgoing build and which lacks HPA create and snapshot patch). `pods/exec` is only
    // granted when build retention is enabled (for `/retention/index.json` projection checks).
    const priorPlan = loadPriorBundleCompositionPlan(sourceChartDir);
    const rollbackReadiness = priorPlan
      ? [
          ...priorPlan.operations.resources.readiness,
          ...priorPlan.operations.routing.dataplane.readiness,
        ]
      : [];
    const priorRbacContent = readFileSync(
      path.join(sourceChartDir, "templates", "cutover-rbac.yaml"),
      "utf-8",
    );
    const priorHadGkeIdentity = priorRbacContent.includes("iam.gke.io/gcp-service-account:");
    const rollbackGkeProjectId =
      priorPlan?.target.identity.kind === "gke-resource"
        ? priorPlan.target.identity.projectId
        : priorHadGkeIdentity ||
            priorBundle.hasHealthCheckPolicy ||
            priorBundle.hasRouteExtJob ||
            Boolean(priorBundle.trafficExtension)
          ? (priorBundle.projectId ?? priorBundle.trafficExtension?.projectId)
          : undefined;
    const rollbackHasRetention = existsSync(
      path.join(sourceChartDir, "templates", "retained-build-inventory.yaml"),
    );

    const templatesDir = path.join(stagingDir, "chart", "templates");
    const rollbackTarget = { fromBuildId: currentBuildId, sequence: rollbackSeq };
    writeFileSync(
      path.join(templatesDir, "cutover-job.yaml"),
      renderCutoverJob({
        releaseName,
        buildId: targetBuildId,
        ...(priorBundle.imagePullSecrets && priorBundle.imagePullSecrets.length > 0
          ? { pullSecrets: priorBundle.imagePullSecrets }
          : {}),
        rollback: rollbackTarget,
      }),
    );
    writeFileSync(
      path.join(templatesDir, "cutover-rbac.yaml"),
      renderCutoverRbac({
        releaseName,
        namespace,
        readiness: rollbackReadiness,
        buildId: targetBuildId,
        rollback: { fromBuildId: currentBuildId },
        pools: targetPools,
        hasPortableOrigin: priorBundle.hasPortableOrigin === true,
        hasRoutingTier: priorBundle.hasRoutingTier === true,
        hasRetention: rollbackHasRetention,
        gkeProjectId: rollbackGkeProjectId,
        hasExternalSecrets: priorBundle.secretsMode === "external",
        hasEnvoyExtensionPolicy: priorBundle.hasEnvoyExtensionPolicy === true,
      }),
    );
    writeFileSync(
      path.join(templatesDir, "emit-metadata-configmap.yaml"),
      renderEmitMetadataConfigMap({
        releaseName,
        buildId: targetBuildId,
        emitMetadataJson: JSON.stringify(jobMetadata, null, 2),
        rollback: rollbackTarget,
      }),
    );

    let manifestsNote: { skipped: true; note: string } | undefined;
    const helmProbe =
      options.manifests === "skip"
        ? null
        : await execCapture("helm", ["version", "--short"], {
            timeoutMs: EXEC_TIMEOUTS.kubectl,
          }).catch(() => null);
    if (options.manifests === "skip") {
      manifestsNote = {
        skipped: true,
        note:
          "manifests/all.yaml was not rendered (--manifests skip). The chart/ + values/ pair is " +
          "the complete bundle; Helm-based consumers (Flux HelmRelease, Argo CD Helm sources) " +
          "never read the pre-rendered copy.",
      };
      console.log(`    Skipped manifests/all.yaml (--manifests skip)`);
    } else if (!helmProbe || helmProbe.exitCode !== 0) {
      manifestsNote = {
        skipped: true,
        note:
          "helm was not available at emit time, so manifests/all.yaml was not rendered. " +
          "The chart/ + values/ pair is complete; re-run emit with helm on PATH to add the " +
          "pre-rendered manifests.",
      };
      console.warn(`    ! ${manifestsNote.note}`);
    } else {
      const rendered = await execCapture(
        "helm",
        [
          "template",
          releaseName,
          path.join(stagingDir, "chart"),
          "--namespace",
          namespace,
          "-f",
          stagingValuesPath,
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (rendered.exitCode !== 0) {
        throw new Error(
          `helm template failed on the emitted rollback bundle (exit ${rendered.exitCode}): ` +
            `${sanitizeForTerminal(rendered.stderr.trim())}. The prior bundle at ${bundleDir} was left untouched.`,
        );
      }
      mkdirSync(path.join(stagingDir, "manifests"), { recursive: true });
      const stagingManifestsPath = path.join(stagingDir, "manifests", "all.yaml");
      writeFileSync(
        stagingManifestsPath,
        rendered.stdout,
        priorBundle.secretsMode === "inline" ? { mode: 0o600 } : undefined,
      );
      if (priorBundle.secretsMode === "inline") {
        chmodSync(stagingManifestsPath, 0o600);
      }
      console.log(`    Rendered manifests/all.yaml (helm template)`);
    }

    const emitMetadata: EmitMetadata = {
      ...jobMetadata,
      ...(copiedSopsFiles.length > 0 ? { sopsFiles: copiedSopsFiles } : {}),
      ...(manifestsNote ? { manifests: manifestsNote } : {}),
    };
    writeFileSync(
      path.join(stagingDir, "emit-metadata.json"),
      JSON.stringify(emitMetadata, null, 2) + "\n",
    );

    const bundleDirPosix = bundleDirRelative.split(path.sep).join("/");
    writeFileSync(path.join(stagingDir, "renovate.json5"), renderRenovateFence(bundleDirPosix));
    writeFileSync(
      path.join(stagingDir, "README.md"),
      renderBundleReadme(emitMetadata, bundleDirPosix),
    );

    // Atomic sibling swap: replace `bundleDir` only now that the full replacement bundle is
    // complete and validated, restoring the prior bundle if rename fails. Keep the backup
    // dot-prefixed so it stays matched by `.k8s-adapter/*` (never `!.k8s-adapter/gitops.*/`).
    const backupDir = path.join(path.dirname(bundleDir), `.gitops-rollback-prev-${process.pid}`);
    rmSync(backupDir, { recursive: true, force: true });
    const hadExistingBundle = existsSync(bundleDir);
    if (hadExistingBundle) {
      renameSync(bundleDir, backupDir);
    }
    try {
      renameSync(stagingDir, bundleDir);
    } catch (swapErr) {
      if (hadExistingBundle && existsSync(backupDir) && !existsSync(bundleDir)) {
        renameSync(backupDir, bundleDir);
      }
      throw swapErr;
    }
    if (hadExistingBundle) {
      rmSync(backupDir, { recursive: true, force: true });
    }

    const jobName = cutoverRollbackJobName(releaseName, currentBuildId, targetBuildId, rollbackSeq);
    console.log(
      `\n  ✓ Forward rollback bundle written (Job: ${jobName}, chart version: ${nextChartVersion}).\n` +
        `    Commit ${bundleDirRelative}/ (replace the cluster repo bundle wholesale) and merge:\n` +
        `    selectors stay pinned to "${currentBuildId}" at sync time, and the fresh cutover Job\n` +
        `    verifies "${targetBuildId}"'s retained resources, scales it up, checks /readyz, and\n` +
        `    switches traffic safely.`,
    );
    warnIfBundleGitIgnored(projectDir, bundleDirRelative, bundleDirPosix);
  } finally {
    if (existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

function warnIfBundleGitIgnored(
  projectDir: string,
  bundleDirRelative: string,
  bundleDirPosix: string,
): void {
  const ignoredBy = findGitIgnoreRule(
    projectDir,
    path.posix.join(bundleDirPosix, "emit-metadata.json"),
  );
  if (ignoredBy === null) return;
  console.warn(
    `\n  ! Git is currently ignoring ${bundleDirRelative}/` +
      (ignoredBy ? ` (${ignoredBy})` : "") +
      `, so \`git add ${bundleDirRelative}\` will be refused.\n` +
      `    To commit GitOps bundles from this repo while keeping keys, state, and build output\n` +
      `    ignored, update .gitignore to:\n` +
      STATE_DIR_GITIGNORE_RULES.map((rule) => `      ${rule}`).join("\n"),
  );
}

export async function runEmit(options: EmitOptions): Promise<void> {
  if (options.rollbackTo !== undefined) {
    return runEmitRollback(options);
  }
  const {
    projectDir,
    releaseName,
    skipBuild,
    skipPush,
    allowMutableTags,
    allowNoNetworkPolicy,
    previousBuild,
    firstDeploy,
    previousBundle,
  } = options;
  if (
    options.manifests !== undefined &&
    options.manifests !== "render" &&
    options.manifests !== "skip"
  ) {
    throw new Error(
      `Invalid --manifests mode ${JSON.stringify(options.manifests as string)}: expected ` +
        `"render" (default) or "skip".`,
    );
  }
  const cutoverMode: "none" | "job" = options.cutover ?? "none";
  if (cutoverMode !== "none" && cutoverMode !== "job") {
    throw new Error(
      `Invalid --cutover mode ${JSON.stringify(cutoverMode as string)}: expected "none" ` +
        `(default — the sync never repoints traffic; the operator cuts over per ` +
        `docs/ci-cd.md) or "job" (the bundle chart renders the in-cluster cutover Job).`,
    );
  }
  // Fail before next build, docker build/push, or wiping the bundle directory when
  // --cutover job lacks a digest-pinned cutover image.
  if (cutoverMode === "job") {
    const preflightCutoverImage =
      options.cutoverImage?.trim() || process.env.ADAPTER_K8S_CUTOVER_IMAGE?.trim() || "";
    assertDigestPinnedCutoverImage(preflightCutoverImage);
  }
  // --previous-bundle contradictions — refused HERE, before any build/push cost. Each
  // pair has two sources of truth for the same fact; guessing which wins is exactly how
  // a CI variable typo turns into wrong selector semantics.
  if (previousBundle !== undefined && firstDeploy) {
    throw new Error(
      `--previous-bundle and --first-deploy contradict each other: one names a checkout ` +
        `holding the prior bundle, the other asserts no prior deploy exists. Pass exactly ` +
        `one.`,
    );
  }
  if (previousBundle !== undefined && previousBuild !== undefined) {
    throw new Error(
      `--previous-bundle and --previous-build were both given — two sources of truth for ` +
        `the previous build. Pass exactly one: --previous-bundle reads (and validates) the ` +
        `prior bundle's emit-metadata.json; --previous-build pins a bare id.`,
    );
  }
  const secretsMode: EmitSecretsMode = options.secrets ?? "external";
  if (secretsMode !== "external" && secretsMode !== "inline" && secretsMode !== "sops") {
    throw new Error(
      `Invalid --secrets mode ${JSON.stringify(secretsMode as string)}: expected "external" ` +
        `(default — the bundle chart carries no secret material), "sops" (encrypt the secret ` +
        `manifests into secrets/ with the repo's .sops.yaml creation rules), or "inline" ` +
        `(verbatim chart, for private repos, loudly warned about).`,
    );
  }

  // PR1 review note #2 (design §4.2 "determinism trap"): the modes that EMBED secret
  // material in the bundle (inline, sops) need the dispatch secret to be REPRODUCIBLE.
  // deriveInternalSecret (adapter.ts) is an HMAC of "<namespace>\0<release>\0<buildId>" under a key
  // from ADAPTER_K8S_INTERNAL_SECRET_KEY or .k8s-adapter/internal-secret.key — and when
  // NEITHER exists the build MINTS a fresh random key. A fresh CI checkout is exactly that
  // case: every emit of the same build would then derive a DIFFERENT dispatch secret,
  // breaking bundle determinism (the re-emit diff is the N50 audit) and rotating a value
  // the already-rendered pods disagree about. Refuse HERE, before `next build` can mint
  // one silently — "no key anywhere" is the would-mint-fresh signature.
  // Council S2: deriveInternalSecret refuses keys under 32 bytes; check the env key here too
  // so the refusal costs seconds rather than a full `next build`.
  {
    const envKey = process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY;
    if (envKey && Buffer.byteLength(envKey, "utf-8") < MIN_INTERNAL_SECRET_KEY_BYTES) {
      throw new Error(
        `ADAPTER_K8S_INTERNAL_SECRET_KEY is shorter than ${MIN_INTERNAL_SECRET_KEY_BYTES} bytes. ` +
          `Use a random key, for example \`openssl rand -hex 32\`.`,
      );
    }
  }
  if (secretsMode === "inline" || secretsMode === "sops") {
    const envKey = process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY;
    const keyFile = path.join(projectDir, ".k8s-adapter", "internal-secret.key");
    if (!(envKey && envKey.length > 0) && !existsSync(keyFile)) {
      throw new Error(
        `--secrets ${secretsMode} embeds the internal dispatch secret in the bundle, so its ` +
          `key source must be STABLE across emits — but neither ` +
          `ADAPTER_K8S_INTERNAL_SECRET_KEY nor ${keyFile} exists, and the build would mint ` +
          `a fresh random key (deriveInternalSecret), giving every re-emit of the same ` +
          `build a different secret. Set ADAPTER_K8S_INTERNAL_SECRET_KEY (CI: from the CI ` +
          `secret store) or restore the gitignored key file, then re-run.`,
      );
    }
  }

  const bundleDirRelative = path.join(".k8s-adapter", gitopsDirName());
  const bundleDir = path.join(projectDir, bundleDirRelative);

  // --secrets sops preflight — BEFORE the build/push so a refusal costs seconds, not a full
  // build. Checks: flag consistency, sops binary, config/recipients, AND a fast dry-run
  // encryption against the real bundle secrets/ path so a bad `.sops.yaml` path_regex or
  // unusable recipient fails immediately.
  if (options.sopsAgeRecipients !== undefined && secretsMode !== "sops") {
    throw new Error(`--sops-age-recipient only applies with --secrets sops.`);
  }
  if (options.sopsConfig !== undefined && secretsMode !== "sops") {
    throw new Error(`--sops-config only applies with --secrets sops.`);
  }
  if (options.sopsConfig !== undefined && options.sopsAgeRecipients !== undefined) {
    throw new Error(
      `--sops-config and --sops-age-recipient cannot be combined: pass either a .sops.yaml ` +
        `config or explicit age recipients.`,
    );
  }
  let sopsTarget: SopsEncryptionTarget | null = null;
  const probedSopsFiles = new Set<string>();
  if (secretsMode === "sops") {
    if (options.sopsAgeRecipients !== undefined) {
      if (options.sopsAgeRecipients.length === 0) {
        throw new Error(`--sops-age-recipient requires at least one public age recipient.`);
      }
      for (const r of options.sopsAgeRecipients) assertSafeAgeRecipient(r);
    }
    let probe: ExecCaptureResult | null = null;
    try {
      probe = await execCapture("sops", ["--version"], { timeoutMs: EXEC_TIMEOUTS.kubectl });
    } catch {
      probe = null;
    }
    if (!probe || probe.exitCode !== 0) {
      throw new Error(
        `--secrets sops requires the \`sops\` binary on PATH, which is ` +
          (probe
            ? `present but failing (exit ${probe.exitCode}: ` +
              `${sanitizeForTerminal(probe.stderr.trim())})`
            : `not there`) +
          `. Install sops (https://github.com/getsops/sops) or pick another --secrets ` +
          `mode — emit never falls back to writing plaintext secrets.`,
      );
    }
    if (!sopsVersionAtLeastMinimum(probe.stdout)) {
      throw new Error(
        `--secrets sops requires sops >= ${MIN_SOPS_VERSION.join(".")} (for ` +
          `--filename-override, so plaintext never touches the bundle); found ` +
          `${JSON.stringify(sanitizeForTerminal(probe.stdout.trim().split("\n")[0] ?? ""))}. ` +
          `Upgrade sops (https://github.com/getsops/sops/releases).`,
      );
    }
    if (options.sopsAgeRecipients !== undefined) {
      sopsTarget = { kind: "age-recipients", recipients: options.sopsAgeRecipients };
    } else if (options.sopsConfig !== undefined) {
      const explicit = path.resolve(projectDir, options.sopsConfig);
      if (!existsSync(explicit)) {
        throw new Error(
          `--sops-config ${JSON.stringify(options.sopsConfig)} does not exist ` +
            `(resolved to ${explicit}).`,
        );
      }
      sopsTarget = { kind: "config", configPath: explicit, explicit: true };
    } else {
      const discovered = findSopsConfig(bundleDir);
      if (!discovered) {
        throw new Error(
          `--secrets sops found no .sops.yaml walking up from ${bundleDir}, and emit NEVER ` +
            `falls back to emitting plaintext. Pass --sops-age-recipient <age1...> directly ` +
            `(repeatable, no .sops.yaml required), create a .sops.yaml whose creation_rules ` +
            `cover ${bundleDirRelative}/secrets/*.sops.yaml, or name one explicitly with ` +
            `--sops-config <path>.`,
        );
      }
      sopsTarget = { kind: "config", configPath: discovered, explicit: false };
    }
    // Dry-run encrypt dummy Secrets at the REAL target basenames under `<bundleDir>/secrets/`
    // before next build / docker push so a creation_rules path_regex mismatch, bad
    // `encrypted_regex`, or recipient error fails in seconds.
    const probeFileNames = ["internal-secret.sops.yaml"];
    const stagedValkeyTemplate = path.join(
      projectDir,
      ".k8s-adapter",
      outputDirName(),
      "chart",
      "templates",
      "valkey-secret.yaml",
    );
    const priorValkeySops = path.join(bundleDir, "secrets", "valkey-secret.sops.yaml");
    if (existsSync(stagedValkeyTemplate) || existsSync(priorValkeySops)) {
      probeFileNames.push("valkey-secret.sops.yaml");
    }
    await preflightSopsEncryption({
      bundleDir,
      bundleDirRelative,
      target: sopsTarget,
      probeFileNames,
    });
    for (const name of probeFileNames) probedSopsFiles.add(name);
  }

  const infraPath = infrastructurePath(projectDir);
  if (!existsSync(infraPath)) {
    throw new Error(
      "infrastructure.json not found. Run `npx adapter-k8s init` first, " +
        "or create .k8s-adapter/infrastructure.json manually.",
    );
  }
  let infra: Record<string, string | undefined>;
  try {
    infra = JSON.parse(readFileSync(infraPath, "utf-8"));
  } catch (err) {
    throw new Error(
      `Failed to parse ${infraPath}: ${err instanceof Error ? err.message : String(err)}. ` +
        `Fix the file by hand or regenerate it with \`npx adapter-k8s init\`.`,
    );
  }
  const namespace = resolveK8sNamespace(infra.namespace);
  if (infra.containerRegistry) assertSafeImageRegistry(infra.containerRegistry);
  if (!infra.containerRegistry) {
    throw new Error(
      "infrastructure.json is missing containerRegistry — image tags cannot be formed. " +
        "Run `npx adapter-k8s init` to regenerate it, or set containerRegistry in " +
        ".k8s-adapter/infrastructure.json.",
    );
  }
  const registry = infra.containerRegistry;
  const firstDeployCommand = formatFirstDeployCommand(options, infra.releaseName);
  const outputDirRelative = path.join(".k8s-adapter", outputDirName());
  const outputDir = path.join(projectDir, outputDirRelative);

  // 0. Previous-bundle preflight — BEFORE next build, so a missing --previous-bundle or
  // missing --first-deploy fails immediately with the exact command to run instead.
  // --previous-bundle (split app/cluster repos) is AUTHORITATIVE: the same-repo lookup is
  // skipped entirely, and its read is fail-closed (a missing path throws, never falls back).
  const priorBundle =
    previousBundle !== undefined
      ? readPreviousBundleMetadata(
          path.resolve(projectDir, previousBundle),
          { releaseName, namespace },
          firstDeployCommand,
        )
      : readPriorBundleMetadata(bundleDir, { releaseName, namespace });
  if (previousBuild === undefined && firstDeploy !== true && priorBundle === null) {
    resolvePreviousBuildId({
      buildId: "pending",
      previousBuildFlag: undefined,
      firstDeploy: false,
      priorBundle: null,
      bundleDir,
      firstDeployCommand,
    });
  }

  // 1. next build — always runs a fresh nonce-verified build unless `--skip-build` is passed.
  if (!skipBuild) {
    console.log(`\n  → Running next build...`);
    // Invalidate any stale handoff BEFORE invoking `next build`, and require `onBuildComplete`
    // to publish a fresh handoff matching this invocation's nonce + `<distDir>/BUILD_ID`.
    // Prevents a build with `adapterPath` disabled (e.g. missing `USE_ADAPTER_K8S=1`) from
    // leaving prior adapter output behind and silently packaging a stale bundle.
    invalidateBuildHandoffSync(outputDir);
    const buildNonce = generateEmitBuildNonce();
    await execOrThrow("npx", ["next", "build"], {
      cwd: projectDir,
      timeoutMs: EXEC_TIMEOUTS.build,
      env: { [EMIT_BUILD_NONCE_ENV]: buildNonce },
    });
    verifyEmitBuildHandoff({
      projectDir,
      outputDir,
      expectedNonce: buildNonce,
    });
  }

  // 2. Build metadata + A2 fingerprints + topology (identical to deploy by construction).
  const metadataPath = path.join(outputDir, "build-metadata.json");
  if (!existsSync(metadataPath)) {
    throw new Error(`Build metadata not found at ${metadataPath}. Did next build run?`);
  }
  const metadata = JSON.parse(readFileSync(metadataPath, "utf-8"));
  const buildId: string = metadata.buildId;
  assertSafeBuildId(buildId);
  // Recorded by the adapter itself at `onBuildComplete` (build-metadata.json), so it names the
  // adapter that produced these artifacts, not whatever is installed when emit runs. Validated
  // at the point of consumption; older builds without the field simply omit it. Carried into
  // both emit-metadata.json and, under `--cutover job`, the Job's metadata ConfigMap.
  const adapterVersion =
    typeof metadata.adapterVersion === "string" &&
    /^[0-9A-Za-z.+-]{1,64}$/.test(metadata.adapterVersion)
      ? (metadata.adapterVersion as string)
      : undefined;
  const compositionSnapshot = loadLocalCompositionPlan(outputDir, metadata);
  if (compositionSnapshot) {
    assertCompositionPlanInvocation(compositionSnapshot.plan, {
      releaseName,
      namespace,
      buildId,
    });
    if (compositionSnapshot.plan.target.registry.repository !== registry) {
      throw new Error(
        `Composition plan registry ${JSON.stringify(compositionSnapshot.plan.target.registry.repository)} ` +
          `does not match infrastructure registry ${JSON.stringify(registry)}. ` +
          `Rebuild for the selected target.`,
      );
    }
  }
  const pools: string[] = metadata.pools;
  const defaultPool: string | undefined =
    typeof metadata.defaultPool === "string" ? metadata.defaultPool : pools?.[0];
  // config imagePullSecrets, via build metadata — validated at the point of consumption
  // (the names land in the bundle README and emit-metadata.json).
  const imagePullSecrets: string[] = Array.isArray(metadata.imagePullSecrets)
    ? metadata.imagePullSecrets.filter((s: unknown): s is string => typeof s === "string")
    : [];
  for (const name of imagePullSecrets) assertSafeSecretName(name);
  const cacheExistingSecret =
    typeof metadata.cacheExistingSecret === "string" && metadata.cacheExistingSecret.length > 0
      ? (metadata.cacheExistingSecret as string)
      : undefined;
  if (cacheExistingSecret !== undefined) assertSafeSecretName(cacheExistingSecret);
  const builtTargetPlatform = resolveBuiltTargetPlatform(metadata);
  assertTargetFingerprint({
    outputDirRelative,
    metadata,
    deployRegistry: registry,
    deployNamespace: namespace,
  });
  assertDeployablePoolTopology(pools, defaultPool);

  const chartSrcDir = path.join(outputDir, "chart");
  if (!existsSync(path.join(chartSrcDir, "values.yaml"))) {
    throw new Error(`No chart at ${chartSrcDir}. Did next build run with the adapter configured?`);
  }

  // Under `--skip-build`, keep BUILD_ID consistency verification whenever `<distDir>/BUILD_ID`
  // is present on disk (refusing cross-wired `.next` vs `.k8s-adapter/output`).
  if (skipBuild) {
    const distDirRel = typeof metadata.distDir === "string" ? metadata.distDir : ".next";
    if (
      distDirRel !== "" &&
      !path.isAbsolute(distDirRel) &&
      !path.normalize(distDirRel).startsWith("..")
    ) {
      const buildIdFile = path.join(projectDir, distDirRel, "BUILD_ID");
      if (existsSync(buildIdFile)) {
        const diskBuildId = readFileSync(buildIdFile, "utf-8").trim();
        const expectedNextBuildId =
          typeof metadata.nextBuildId === "string" && metadata.nextBuildId.length > 0
            ? metadata.nextBuildId
            : buildId;
        if (diskBuildId !== expectedNextBuildId) {
          throw new Error(
            `--skip-build refused: ${distDirRel}/BUILD_ID (${diskBuildId}) does not match ` +
              `adapter output (${expectedNextBuildId}). Re-run \`next build\` with the adapter ` +
              `enabled, or drop --skip-build.`,
          );
        }
      }
    }
  }

  // If the build produced Secret templates that did not exist before build (for example, a
  // brand-new first build enabling Valkey cache), preflight SOPS encryption on their full
  // schema BEFORE Docker build/push so a partial `.sops.yaml` rule still fails fast.
  if (sopsTarget !== null) {
    const postBuildSopsFiles: string[] = [];
    for (const rel of SECRET_CHART_FILES) {
      if (!existsSync(path.join(chartSrcDir, rel))) continue;
      const sopsName = `${path.basename(rel, ".yaml")}.sops.yaml`;
      if (!probedSopsFiles.has(sopsName)) {
        postBuildSopsFiles.push(sopsName);
      }
    }
    if (postBuildSopsFiles.length > 0) {
      await preflightSopsEncryption({
        bundleDir,
        bundleDirRelative,
        target: sopsTarget,
        probeFileNames: postBuildSopsFiles,
      });
      for (const name of postBuildSopsFiles) probedSopsFiles.add(name);
    }
  }

  console.log(`\n  Build ID: ${buildId}`);
  console.log(`  Pools: ${pools.join(", ")}`);

  // 3. Resolve previous-build semantics against the actual buildId (priorBundle was already
  // read and validated before next build above).
  const { previousBuildId, previousDefaultPool, previousPools } = resolvePreviousBuildId({
    buildId,
    previousBuildFlag: previousBuild,
    firstDeploy: firstDeploy === true,
    priorBundle,
    bundleDir,
    firstDeployCommand,
  });
  if (previousBuildId) {
    console.log(`  Previous build (selectors stay pinned here): ${previousBuildId}`);
  } else {
    console.log(`  First deploy asserted (--first-deploy): selectors render at ${buildId}`);
  }

  // B2 collision guards (pipeline/fingerprints.ts — identical to deploy). N14 first.
  assertBuildIdChangedSinceServing(buildId, previousBuildId);
  if (previousBuildId && previousPools && previousPools.length > 0) {
    for (const p of previousPools) assertSafePoolName(p);
    assertNoCrossBuildNameCollision(
      releaseName,
      { buildId, pools },
      { buildId: previousBuildId, pools: previousPools },
    );
  } else if (previousBuildId) {
    // --previous-build without a prior bundle: the previous topology is unknowable without
    // a cluster (which emit never contacts). The self-collision check below still runs;
    // deploy re-runs the full cross-build check with cluster knowledge at cutover time.
    console.warn(
      `  ! Previous build "${previousBuildId}" has no prior bundle recording its pool ` +
        `topology — the cross-build name-collision check is skipped (emit has no cluster ` +
        `to ask). The imperative cutover path re-checks it.`,
    );
  }
  assertNoSelfNameCollision(releaseName, pools, buildId);

  const goOnlyPools = Array.isArray(metadata.goOnlyPools)
    ? metadata.goOnlyPools.filter((p: unknown): p is string => typeof p === "string")
    : [];
  for (const pool of goOnlyPools) assertSafePoolName(pool);

  // 4. CIDRs — from CONFIG, never discovery (deploy inventory A4 "replaced"). Fail-closed:
  // the values default is `strict: true`, and the chart {{- fail }}s at render time when
  // strict has no nodeCidrs — surface that here, at emit time, with the fix spelled out.
  // Accept both build-metadata CIDRs (from networkPolicy.* or static cluster network config)
  // and static CIDRs directly from the verified composition plan.
  const metadataNodeCidrs: string[] = Array.isArray(metadata.nodeCidrs)
    ? metadata.nodeCidrs.filter((c: unknown): c is string => typeof c === "string")
    : [];
  const metadataPodCidrs: string[] = Array.isArray(metadata.podCidrs)
    ? metadata.podCidrs.filter((c: unknown): c is string => typeof c === "string")
    : [];
  const planNodeCidrs =
    compositionSnapshot?.plan.operations.network.nodeCidrs.kind === "static"
      ? compositionSnapshot.plan.operations.network.nodeCidrs.cidrs
      : [];
  const planPodCidrs =
    compositionSnapshot?.plan.operations.network.podCidrs.kind === "static"
      ? compositionSnapshot.plan.operations.network.podCidrs.cidrs
      : [];
  const nodeCidrs = metadataNodeCidrs.length > 0 ? metadataNodeCidrs : planNodeCidrs;
  const podCidrs = metadataPodCidrs.length > 0 ? metadataPodCidrs : planPodCidrs;
  // Validated at the point of consumption: these land in the bundle's values arrays that
  // the NetworkPolicy template splices into rendered YAML.
  assertSafeCidrList(nodeCidrs, "networkPolicy.nodeCidrs (via build metadata)");
  assertSafeCidrList(podCidrs, "networkPolicy.podCidrs (via build metadata)");
  let strict = true;
  if (nodeCidrs.length === 0) {
    if (!allowNoNetworkPolicy) {
      throw new Error(
        `emit cannot render the strict NetworkPolicy posture: no node CIDRs are configured. ` +
          `emit performs NO cluster discovery (that is the point — see ` +
          `plans/gitops-deployment-strategies.md §4.2), so the ranges must come from config: ` +
          `set networkPolicy.nodeCidrs (and optionally networkPolicy.podCidrs) or ` +
          `kubernetesCluster({ network: { nodeCidrs: { kind: "static", cidrs: [...] } } }) in ` +
          `adapter.config — docs/configuration.md — and rebuild. provider.generic.nodeCidrs ` +
          `also still maps in. Or pass --allow-no-network-policy to emit a bundle WITHOUT ` +
          `network isolation, deliberately.`,
      );
    }
    strict = false;
    console.warn(
      "  ! No node CIDRs configured — emitting with strict NetworkPolicies OFF " +
        "(--allow-no-network-policy). " +
        (podCidrs.length > 0
          ? "The broad pod-isolation posture still renders from networkPolicy.podCidrs."
          : "With no podCidrs either, the bundle renders NO NetworkPolicies at all: the " +
            "routing service stays reachable from in-cluster pods."),
    );
    if (podCidrs.length === 0 && goOnlyPools.length > 0) {
      console.warn(
        "  ! Next.js Go route binaries listen on all pod interfaces. Without a NetworkPolicy, " +
          "in-cluster traffic can reach their child ports directly. Configure networkPolicy.nodeCidrs to restrict ingress.",
      );
    }
  }

  // 5. A6/A7 — image build/push (CI is exactly where these belong). --skip-push opts out.
  const containerStrategy = metadata.containerStrategy ?? "traced-assets";
  const poolImageLayout = parsePoolImageLayout(metadata.poolImageLayout);
  const imageRepositories = resolveImageRepositoriesFromMetadata({
    metadata,
    releaseName,
    pools,
    containerStrategy,
  });
  let containerCli = "docker";
  if (!skipPush) {
    containerCli = await resolveContainerCli();
    if (containerCli !== "docker") console.log(`\n  Container runtime: ${containerCli}`);
    refreshFetchCacheStaging(projectDir, outputDir, {
      distDir: metadata.distDir,
      fetchCacheSource: metadata.fetchCacheSource,
      pools,
      ...(goOnlyPools.length ? { goOnlyPools } : {}),
      containerStrategy,
      poolImageLayout,
    });
    const dockerCommands = buildDockerCommands({
      pools,
      ...(goOnlyPools.length ? { goOnlyPools } : {}),
      buildId,
      registry,
      outputDir: outputDirRelative,
      containerStrategy,
      releaseName,
      imageRepositories,
      ...(poolImageLayout ? { poolImageLayout } : {}),
      containerCli,
      targetPlatform: builtTargetPlatform,
      ...(compositionSnapshot
        ? {
            registryAuthentication: compositionSnapshot.plan.target.registry.authentication,
            includeRoutingService:
              compositionSnapshot.plan.operations.routing.protocol !== "pool-local-v1",
          }
        : {}),
    });
    for (const cmd of dockerCommands) {
      console.log(`\n  → ${cmd.description}`);
      await execOrThrow(cmd.command, cmd.args, {
        cwd: projectDir,
        timeoutMs: EXEC_TIMEOUTS.build,
      });
    }
  }

  // 6. A8 — digest resolution, same fail-closed posture and same refs as deploy.
  const refs: Array<[string, string]> = pools.map((p) => [
    p,
    `${registry}/${imageRepositories.pools[p]!}:${buildId}`,
  ]);
  if (
    !compositionSnapshot ||
    compositionSnapshot.plan.operations.routing.protocol !== "pool-local-v1"
  ) {
    refs.push(["routingService", `${registry}/${imageRepositories.routingService}:${buildId}`]);
  }
  const imageDigests = await resolveDeployImageDigests({
    refs,
    projectId: infra.projectId ?? "",
    allowMutableTags: allowMutableTags ?? false,
    containerCli,
    targetPlatform: builtTargetPlatform,
    ...(compositionSnapshot
      ? { digestLookup: compositionSnapshot.plan.target.registry.digestLookup }
      : {}),
  });
  const pinned = Object.keys(imageDigests).length;
  if (pinned > 0) console.log(`    Pinned ${pinned} image(s) to immutable digests`);

  // Parse and validate the chart's values.yaml before removing the previous bundle so an
  // outdated chart (missing the job-mode cutover gate) fails without leaving a partial bundle.
  const { header, values } = parseChartValues(
    readFileSync(path.join(chartSrcDir, "values.yaml"), "utf-8"),
  );
  if (cutoverMode === "job" && !values.cutover) {
    throw new Error(
      `--cutover job requires a chart with the cutover values gate, but this build's ` +
        `values.yaml has no "cutover" key. Rebuild with the current adapter version ` +
        `(the chart templates render the gate), or emit with --cutover none.`,
    );
  }

  // 7. Assemble the bundle in a dot-prefixed sibling staging directory and swap it into
  // `bundleDir` atomically only after every step (including SOPS encryption and `helm
  // template`) succeeds, so a mid-assembly failure never leaves a partial bundle or destroys
  // a working prior bundle. Under --secrets sops the prior bundle's encrypted files are
  // captured FIRST: a re-emit reuses one when it still decrypts to the same plaintext,
  // keeping the re-emit diff quiet (sops output is otherwise fresh-keyed per run — see
  // emitBundleSopsSecrets).
  console.log(`\n  → Writing GitOps bundle to ${bundleDirRelative}/`);
  const priorSopsFiles = new Map<string, string>();
  if (secretsMode === "sops" && existsSync(path.join(bundleDir, "secrets"))) {
    for (const entry of readdirSync(path.join(bundleDir, "secrets"), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".sops.yaml")) {
        priorSopsFiles.set(
          entry.name,
          readFileSync(path.join(bundleDir, "secrets", entry.name), "utf-8"),
        );
      }
    }
  }
  mkdirSync(path.dirname(bundleDir), { recursive: true });
  const stagingDir = mkdtempSync(path.join(path.dirname(bundleDir), ".gitops-staging-"));
  const bundleDirPosix = bundleDirRelative.split(path.sep).join("/");
  try {
    mkdirSync(path.join(stagingDir, "chart"), { recursive: true });
    mkdirSync(path.join(stagingDir, "values"), { recursive: true });

    // 7a. chart/ — verbatim, minus the secret templates under --secrets external AND sops
    // (§3 item 3: committing chart/ commits credentials, and the 0600 mode does not survive
    // Git; under sops the same objects ship ENCRYPTED under secrets/ instead).
    const chartFiles = listFilesRecursive(chartSrcDir);
    const hasHealthCheckPolicy = chartFiles.some((relativePath) =>
      readFileSync(path.join(chartSrcDir, relativePath), "utf8").includes(
        "kind: HealthCheckPolicy",
      ),
    );
    const excluded: string[] = [];
    for (const rel of chartFiles) {
      // Imperative deploy injects outgoing Services into its local chart.
      if (/^templates\/[^/]+-prev-service\.yaml$/.test(rel)) continue;
      if (secretsMode !== "inline" && SECRET_CHART_FILES.has(rel)) {
        excluded.push(rel);
        continue;
      }
      const dest = path.join(stagingDir, "chart", rel);
      mkdirSync(path.dirname(dest), { recursive: true });
      // cpSync preserves the source mode — the 0600 secret files stay 0600 under inline.
      cpSync(path.join(chartSrcDir, rel), dest);
    }
    let sopsFiles: string[] | undefined;
    if (secretsMode === "sops") {
      // The same secret OBJECTS inline mode ships in-chart, as plain YAML sources.
      // Resolve the ONE Helm conditional the real internal-secret template carries (job-mode
      // reconciler retention). Any remaining action can be an escaped literal "{{" in a secret
      // value, which only Helm would undo; these files bypass Helm and are applied decrypted/raw.
      // The dispatch secret is HMAC hex so it never trips this; a Valkey URL/AUTH could. Refuse
      // rather than deliver a mangled credential.
      const sources = excluded.map((rel) => {
        const plaintext = materializeSopsSecretTemplate(
          readFileSync(path.join(chartSrcDir, rel), "utf-8"),
          cutoverMode,
        );
        if (plaintext.includes("{{")) {
          throw new Error(
            `--secrets sops: ${rel} contains unsupported Helm template syntax ("{{" — ` +
              `possibly a secret value with a literal "{{" that was Helm-escaped at render ` +
              `time), but sops-mode secrets are applied WITHOUT Helm, so the action would ` +
              `reach the cluster verbatim. Remove the "{{" from the secret value ` +
              `(cache.url/cache.password), or use --secrets external/inline.`,
          );
        }
        return { fileName: path.basename(rel, ".yaml"), plaintext };
      });
      if (sources.length === 0) {
        throw new Error(
          `--secrets sops: the build's chart carries no secret templates to encrypt ` +
            `(expected ${[...SECRET_CHART_FILES].join(", ")} under ${chartSrcDir}). ` +
            `Did next build run with the adapter configured?`,
        );
      }
      sopsFiles = await emitBundleSopsSecrets({
        bundleDir,
        writeBundleDir: stagingDir,
        sources,
        prior: priorSopsFiles,
        ...(sopsTarget!.kind === "age-recipients"
          ? { ageRecipients: sopsTarget!.recipients }
          : { config: { configPath: sopsTarget!.configPath, explicit: sopsTarget!.explicit } }),
      });
      const sopsDesc =
        sopsTarget!.kind === "age-recipients"
          ? `age recipients: ${sopsTarget!.recipients.length}`
          : `config: ${sopsTarget!.configPath}`;
      console.log(
        `    Secrets: sops — omitted ${excluded.join(", ")} from chart/; encrypted ` +
          `${sopsFiles.join(", ")} (${sopsDesc}). Apply them via your ` +
          `GitOps engine's SOPS decryption (see the bundle README).`,
      );
    } else if (secretsMode === "external") {
      const includeValkey =
        // An operator-named existing Secret (cache.existingSecret) is theirs to provide, so it is
        // never part of the external-secret contract; otherwise an enabled cache needs one even
        // when the chart carries no rendered credentials.
        !cacheExistingSecret &&
        (metadata.cacheEnabled === true || chartFiles.includes("templates/valkey-secret.yaml"));
      writeFileSync(
        path.join(stagingDir, "chart", "templates", "external-secret.yaml"),
        renderExternalSecrets({
          releaseName,
          buildId,
          includeValkey,
        }),
      );
      console.log(
        `    Secrets: external — omitted ${excluded.join(", ") || "(none present)"}; ` +
          `emitted templates/external-secret.yaml (gated on externalSecrets.storeName). ` +
          `See the bundle README for the required Secret names/keys.`,
      );
    } else {
      console.warn(
        `\n  !!! WARNING: --secrets inline — the bundle chart contains REAL credentials in plaintext ` +
          `(templates/internal-secret.yaml${chartFiles.includes("templates/valkey-secret.yaml") ? ", templates/valkey-secret.yaml" : ""}` +
          `${options.manifests !== "skip" ? ", and manifests/all.yaml" : ""}).\n` +
          `      ${bundleDirRelative}/ is NOT gitignored by default, so a plain \`git add -A\` WILL\n` +
          `      stage these plaintext Secrets, and Git does not preserve the 0600 file mode.\n` +
          `      Use --secrets sops or --secrets external for any repository that gets committed;\n` +
          `      use --secrets inline only for local inspection or a private repo whose readership\n` +
          `      you would trust with the dispatch secret itself.\n`,
      );
    }

    // 7b. values/values.yaml — the chart's own values with the per-release facts pinned:
    // registry/tag, resolved digests, config CIDRs, and — the load-bearing line —
    // activeBuildId at the PREVIOUS build (deploy.ts's buildHelmUpgradeArgs trick, done at
    // values-write time), so applying the bundle never repoints traffic.
    // A previous bundle describes intent, not live Service availability. Re-emits and
    // both GitOps cutover modes must not inherit an earlier CLI optimization choice.
    if ("nativePoolRouting" in values) {
      values.nativePoolRouting = false;
      if (compositionSnapshot?.plan.operations.resources.objects.some(isNativePoolRoutingRoute)) {
        console.log(
          "  → Native owning-pool routing: origin fallback (offline bundle; no live endpoint verification)",
        );
      }
    }
    const global = values.global as {
      image: Record<string, string>;
      networkPolicy: Record<string, unknown>;
    };
    global.image.registry = registry;
    global.image.tag = buildId;
    global.networkPolicy.podCidrs = podCidrs;
    global.networkPolicy.nodeCidrs = nodeCidrs;
    global.networkPolicy.strict = strict;
    const valuePools = values.pools as Record<string, { image: Record<string, string> }>;
    for (const [key, digest] of Object.entries(imageDigests)) {
      if (key === "routingService") {
        (values.routingService as { image: Record<string, string> }).image.digest = digest;
      } else if (valuePools[key]) {
        valuePools[key].image.digest = digest;
      }
    }
    // The pin actually written (recorded in emit-metadata.json as previousDefaultPool so a
    // re-emit of the same build reproduces it byte-identically — see EmitMetadata).
    let pinnedDefaultPool: string | null = null;
    let resolvedCutoverImage: string | undefined;
    if (cutoverMode === "job") {
      // §4.2 cutover model: under mode job, activeBuildId names the NEW build
      // (metadata-only — no selector renders from it), and the selectors render from
      // previousBuildId/previousDefaultPool instead. The ordering, not the values trick,
      // is what enforces safety: sync stands the build up pinned at the previous build,
      // and the in-cluster Job repoints after the gates pass.
      values.activeBuildId = sanitizeK8sName(buildId);
      if (values.activeDefaultPool !== undefined) {
        values.activeDefaultPool = defaultPool as string;
      }
      const cutoverValues = values.cutover as Record<string, unknown> | undefined;
      if (!cutoverValues) {
        // A chart without the cutover values gate predates PR2 — its templates cannot
        // render the previous-build selectors or the Job, so pinning values alone would
        // produce a bundle that LOOKS job-mode while behaving as mode none.
        throw new Error(
          `--cutover job requires a chart with the cutover values gate, but this build's ` +
            `values.yaml has no "cutover" key. Rebuild with the current adapter version ` +
            `(the chart templates render the gate), or emit with --cutover none.`,
        );
      }
      cutoverValues.mode = "job";
      const cutoverImage =
        options.cutoverImage?.trim() ||
        process.env.ADAPTER_K8S_CUTOVER_IMAGE?.trim() ||
        (typeof cutoverValues.image === "string" ? cutoverValues.image : "");
      assertDigestPinnedCutoverImage(cutoverImage);
      resolvedCutoverImage = cutoverImage;
      cutoverValues.image = cutoverImage;
      // Invariant 3's mismatch clause verbatim on the new render path: the selector value
      // must pass through sanitizeK8sName exactly as activeBuildId does.
      values.previousBuildId = sanitizeK8sName(previousBuildId ?? buildId);
      const jobDefaultPool = previousBuildId
        ? (previousDefaultPool ?? (defaultPool as string))
        : (defaultPool as string);
      values.previousDefaultPool = jobDefaultPool;
      if (previousBuildId) pinnedDefaultPool = jobDefaultPool;
    } else {
      values.activeBuildId = sanitizeK8sName(previousBuildId ?? buildId);
      if (values.activeDefaultPool !== undefined) {
        values.activeDefaultPool = previousBuildId
          ? (previousDefaultPool ?? (values.activeDefaultPool as string))
          : (defaultPool as string);
        if (previousBuildId) pinnedDefaultPool = values.activeDefaultPool as string;
      }
    }
    // Council B1 / R1: withhold newly added pools from the legacy HTTPRoute until cutover
    // establishes them (on first deploy all incoming pools are established; on upgrades only
    // the prior bundle's pools are; when the prior topology is unknown, fail safe to []).
    // GitOps never retains removed pools' stable Services, so `retainedFallbackPool` stays "".
    if ("establishedPools" in values) {
      values.establishedPools = resolveEstablishedPools({
        previousBuildId,
        previousPools,
        pools,
      });
    }
    if ("retainedFallbackPool" in values) {
      values.retainedFallbackPool = "";
    }
    if (
      previousBuildId &&
      previousPools &&
      previousPools.length > 0 &&
      !pools.some((pool) => previousPools.includes(pool))
    ) {
      console.warn(
        `  ! Every pool in this build is new relative to previous build "${previousBuildId}" ` +
          `(previous: [${previousPools.join(", ")}], incoming: [${pools.join(", ")}]). ` +
          `GitOps sync prunes removed pools' stable Services, so legacy HTTPRoute catch-all ` +
          `requests will return 503 from sync until cutover flips selectors. Keep at least ` +
          `one pool name across the transition for zero-downtime GitOps pool renames.`,
      );
    }
    const valuesPath = path.join(stagingDir, "values", "values.yaml");
    writeFileSync(valuesPath, header + JSON.stringify(values, null, 2));

    // 7b-bis (--cutover job): render the in-cluster cutover Job, its namespace-scoped
    // RBAC, and the per-build emit-metadata ConfigMap INTO THE BUNDLE CHART, before the
    // helm-template step below so manifests/all.yaml carries them too. In the chart (not
    // only a cutover/ sidecar directory) because an Argo Application sourcing chart/ never
    // applies files outside its source path — a Job that only lived beside the chart would
    // silently never run (§4.2). Each template is values-gated on cutover.mode, so the
    // SAME chart flipped to mode none renders none of them. The Job is a PLAIN versioned
    // Job (Flux-native, gap #4): applied with the bundle, runs once per build name, no
    // hook annotations — Argo PostSync sugar is PR3 recipe scope.
    //
    // The Job-mode facts are computed once and spread into BOTH the mounted ConfigMap and
    // the bundle-root emit-metadata.json (7d). Before, 7d re-derived them from chart-file
    // probes alone, so the bundle root could disagree with the ConfigMap the Job actually
    // reads (composition-plan EnvoyExtensionPolicy, trafficExtension, the GKE identity
    // project) — a reviewer or the next emit saw different facts than the cluster ran on.
    let cutoverJobFacts: Partial<EmitMetadata> | undefined;
    if (cutoverMode === "job") {
      // The metadata the Job's gates consume — the same facts as the bundle-root
      // emit-metadata.json plus the Job-only fields (the three chart-template existence
      // probes deploy performs on disk, the portable-origin fact, and projectId for CDN
      // invalidation). Derived from the BUILD's chart (chartFiles), not the bundle copy —
      // the bundle chart under external/sops modes omits secret templates but never these.
      const plan = compositionSnapshot?.plan;
      const readiness = [
        ...(plan?.operations.resources.readiness ?? []),
        ...(plan?.operations.routing.dataplane.readiness ?? []),
      ];
      const trafficExtension = readiness.find((check) => check.kind === "gcp-traffic-extension");
      const hasEnvoyExtensionPolicy =
        plan?.operations.resources.objects.some(
          (object) => object.kind === "EnvoyExtensionPolicy",
        ) ?? chartFiles.includes("templates/envoy-extension-policy.yaml");
      const needsGkeIdentity =
        metadata.provider === "gke" ||
        hasHealthCheckPolicy ||
        Boolean(trafficExtension) ||
        chartFiles.includes("templates/route-ext-update-job.yaml");
      const gkeProjectId =
        plan?.target.identity.kind === "gke-resource"
          ? plan.target.identity.projectId
          : needsGkeIdentity
            ? (infra.projectId ?? trafficExtension?.projectId)
            : undefined;
      if (needsGkeIdentity && !gkeProjectId) {
        throw new Error(
          "GKE cutover requires a Google Cloud project for Workload Identity and backend health checks.",
        );
      }

      cutoverJobFacts = {
        cutover: "job",
        cutoverContractVersion: CUTOVER_CONTRACT_VERSION,
        hasRouteExtJob: chartFiles.includes("templates/route-ext-update-job.yaml"),
        hasEnvoyExtensionPolicy,
        ...(trafficExtension
          ? {
              trafficExtension: {
                projectId: trafficExtension.projectId,
                extensionName: trafficExtension.extensionName,
              },
            }
          : {}),
        cdnEnabled: chartFiles.includes("templates/cdn-http-filter.yaml"),
        hasPortableOrigin: chartFiles.includes("templates/origin-service.yaml"),
        hasRoutingTier: chartFiles.includes("templates/routing-service-deployment.yaml"),
        hasHealthCheckPolicy,
        ...(gkeProjectId || infra.projectId
          ? { projectId: (gkeProjectId ?? infra.projectId)! }
          : {}),
      };
      const jobMetadata: EmitMetadata = {
        emitVersion: EMIT_VERSION,
        ...(adapterVersion ? { adapterVersion } : {}),
        buildId,
        previousBuildId,
        ...(pinnedDefaultPool !== null ? { previousDefaultPool: pinnedDefaultPool } : {}),
        ...(previousPools && previousPools.length > 0
          ? { previousPoolTopology: previousPools }
          : {}),
        releaseName,
        namespace,
        registry,
        digests: Object.fromEntries(
          Object.keys(imageDigests)
            .sort()
            .map((k) => [k, imageDigests[k]!]),
        ),
        cdnTag: cdnTagForBuildId(buildId),
        poolTopology: pools,
        defaultPool: defaultPool as string,
        targetPlatforms: { [buildId]: builtTargetPlatform },
        secretsMode,
        ...(imagePullSecrets.length > 0 ? { imagePullSecrets } : {}),
        ...(cacheExistingSecret ? { cacheExistingSecret } : {}),
        // No cutoverCapabilities here: a forward bundle never vouches for its cutover image without
        // OCI label evidence (only `emit --rollback-to` records it), and the mounted facts must
        // stay the same object as the bundle root's.
        ...cutoverJobFacts,
      };
      const templatesDir = path.join(stagingDir, "chart", "templates");
      writeFileSync(
        path.join(templatesDir, "cutover-job.yaml"),
        renderCutoverJob({
          releaseName,
          buildId,
          ...(imagePullSecrets.length > 0 ? { pullSecrets: imagePullSecrets } : {}),
        }),
      );
      writeFileSync(
        path.join(templatesDir, "cutover-rbac.yaml"),
        renderCutoverRbac({
          releaseName,
          namespace,
          readiness,
          buildId,
          pools,
          ...(previousPools && previousPools.length > 0 ? { previousPools } : {}),
          hasPortableOrigin: jobMetadata.hasPortableOrigin === true,
          hasRetention: chartFiles.includes("templates/retained-build-inventory.yaml"),
          gkeProjectId,
          hasExternalSecrets: secretsMode === "external",
          hasEnvoyExtensionPolicy,
          hasHealthCheckPolicy,
        }),
      );
      writeFileSync(
        path.join(templatesDir, "emit-metadata-configmap.yaml"),
        renderEmitMetadataConfigMap({
          releaseName,
          buildId,
          emitMetadataJson: JSON.stringify(jobMetadata, null, 2),
        }),
      );
      console.log(
        `    Cutover: job — rendered templates/cutover-job.yaml, templates/cutover-rbac.yaml, ` +
          `templates/emit-metadata-configmap.yaml (values cutover.mode: job; selectors render ` +
          `from previousBuildId; keep-at-birth annotations on every per-build resource).`,
      );
    }

    // 7c. manifests/all.yaml — `helm template` of chart+values, for raw-YAML appliers. Helm
    // is optional at emit time: absent ⇒ skip with a note in emit-metadata.json; present but
    // FAILING ⇒ hard error (a bundle whose chart cannot render should never be committed).
    let manifestsNote: { skipped: true; note: string } | undefined;
    const helmProbe =
      options.manifests === "skip"
        ? null
        : await execCapture("helm", ["version", "--short"], {
            timeoutMs: EXEC_TIMEOUTS.kubectl,
          }).catch(() => null);
    if (options.manifests === "skip") {
      manifestsNote = {
        skipped: true,
        note:
          "manifests/all.yaml was not rendered (--manifests skip). The chart/ + values/ pair is " +
          "the complete bundle; Helm-based consumers (Flux HelmRelease, Argo CD Helm sources) " +
          "never read the pre-rendered copy.",
      };
      console.log(`    Skipped manifests/all.yaml (--manifests skip)`);
    } else if (!helmProbe || helmProbe.exitCode !== 0) {
      manifestsNote = {
        skipped: true,
        note:
          "helm was not available at emit time, so manifests/all.yaml was not rendered. " +
          "The chart/ + values/ pair is complete; re-run emit with helm on PATH to add the " +
          "pre-rendered manifests.",
      };
      console.warn(`    ! ${manifestsNote.note}`);
    } else {
      const rendered = await execCapture(
        "helm",
        [
          "template",
          releaseName,
          path.join(stagingDir, "chart"),
          "--namespace",
          namespace,
          "-f",
          valuesPath,
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (rendered.exitCode !== 0) {
        throw new Error(
          `helm template failed on the emitted bundle (exit ${rendered.exitCode}): ` +
            `${sanitizeForTerminal(rendered.stderr.trim())}. The prior bundle at ${bundleDir} ` +
            `was left untouched — fix the render error before committing anything.`,
        );
      }
      mkdirSync(path.join(stagingDir, "manifests"), { recursive: true });
      const manifestsPath = path.join(stagingDir, "manifests", "all.yaml");
      const manifestsMode = secretsMode === "inline" ? 0o600 : 0o644;
      writeFileSync(manifestsPath, rendered.stdout, { mode: manifestsMode });
      // `mode` applies only when the file is created; restate it over an existing all.yaml, since
      // under inline secrets it holds real credentials.
      chmodSync(manifestsPath, manifestsMode);
      console.log(`    Rendered manifests/all.yaml (helm template)`);
    }

    // 7d. emit-metadata.json — the per-bundle facts (and the NEXT emit's previous-build
    // source). Keys are written in a fixed order and digests sorted, so a re-emit of the
    // same inputs is byte-identical (no timestamps anywhere in the bundle — the same N68
    // determinism rule values.yaml follows).
    const emitMetadata: EmitMetadata = {
      emitVersion: EMIT_VERSION,
      ...(adapterVersion ? { adapterVersion } : {}),
      buildId,
      previousBuildId,
      ...(pinnedDefaultPool !== null ? { previousDefaultPool: pinnedDefaultPool } : {}),
      ...(previousPools && previousPools.length > 0 ? { previousPoolTopology: previousPools } : {}),
      releaseName,
      namespace,
      registry,
      digests: Object.fromEntries(
        Object.keys(imageDigests)
          .sort()
          .map((k) => [k, imageDigests[k]!]),
      ),
      cdnTag: cdnTagForBuildId(buildId),
      poolTopology: pools,
      defaultPool: defaultPool as string,
      targetPlatforms: { [buildId]: builtTargetPlatform },
      secretsMode,
      ...(sopsFiles ? { sopsFiles } : {}),
      ...(imagePullSecrets.length > 0 ? { imagePullSecrets } : {}),
      ...(cacheExistingSecret ? { cacheExistingSecret } : {}),
      ...(manifestsNote ? { manifests: manifestsNote } : {}),
      // Job mode records the cutover model and the Job-only facts in the bundle root too,
      // so a reviewer (and the NEXT emit's prior-bundle read) sees the same facts the
      // chart's emit-metadata ConfigMap mounts — the SAME object, not a re-derivation (see
      // 7b-bis). Absent under mode none — PR1 bundles stay byte-identical.
      ...cutoverJobFacts,
      // Never vouch for an arbitrary forward `--cutover-image` digest as rollback-capable:
      // preserve OCI-verified evidence ONLY when the exact same digest was already proven
      // on `priorBundle`. Otherwise `emit --rollback-to` verifies OCI labels for the digest.
      ...(cutoverMode === "job" &&
      priorBundle &&
      resolvedCutoverImage !== undefined &&
      isDigestRecordedRollbackCapable(priorBundle, resolvedCutoverImage)
        ? {
            verifiedCutoverImages: {
              [extractCutoverImageDigest(resolvedCutoverImage)]: [CUTOVER_ROLLBACK_CAPABILITY],
            },
          }
        : {}),
    };
    writeFileSync(
      path.join(stagingDir, "emit-metadata.json"),
      JSON.stringify(emitMetadata, null, 2) + "\n",
    );

    // 7e. renovate.json5 — the update-bot fence (real-cluster gap #6). 78% of the target
    // population runs Renovate (often automerge), and Flux image-automation writes
    // $imagepolicy-marked fields; a bot edit to any image tag/digest INSIDE the bundle
    // desyncs the routing tier's manifest-digest check (it refuses a manifest that does not
    // byte-match its image — by design) → crashloop after automerge. The artifact is a COPY
    // SOURCE for the repo's existing Renovate config, not a file Renovate discovers here.
    writeFileSync(path.join(stagingDir, "renovate.json5"), renderRenovateFence(bundleDirPosix));

    // 7f. README.md — what a reviewer of the bundle PR needs, including (under external
    // secrets) the exact Secret names/keys the operator must make exist.
    writeFileSync(
      path.join(stagingDir, "README.md"),
      renderBundleReadme(emitMetadata, bundleDirPosix),
    );

    // Atomic sibling swap: replace `bundleDir` only now that the full bundle is complete and
    // validated, restoring the prior bundle if rename fails. Keep the backup dot-prefixed so
    // it stays ignored by `.k8s-adapter/*`.
    const backupDir = path.join(path.dirname(bundleDir), `.gitops-prev-${process.pid}`);
    rmSync(backupDir, { recursive: true, force: true });
    const hadExistingBundle = existsSync(bundleDir);
    if (hadExistingBundle) {
      renameSync(bundleDir, backupDir);
    }
    try {
      renameSync(stagingDir, bundleDir);
    } catch (swapErr) {
      if (hadExistingBundle && existsSync(backupDir) && !existsSync(bundleDir)) {
        renameSync(backupDir, bundleDir);
      }
      throw swapErr;
    }
    if (hadExistingBundle) {
      rmSync(backupDir, { recursive: true, force: true });
    }
  } finally {
    if (existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  console.log(
    cutoverMode === "job"
      ? `\n  ✓ Bundle written. Commit ${bundleDirRelative}/ and let your reconciler apply it ` +
          `(cutover.mode: job — the sync stands the build up pinned at the previous build; ` +
          `the in-cluster cutover Job promotes after its gates pass). Prerequisite for ` +
          `releases with imperative deploy history: \`adapter-k8s migrate\` (docs/gitops.md).`
      : `\n  ✓ Bundle written. Commit ${bundleDirRelative}/ and apply it per docs/ci-cd.md ` +
          `(cutover.mode: none — the sync never repoints traffic; the documented cutover does).`,
  );
  warnIfBundleGitIgnored(projectDir, bundleDirRelative, bundleDirPosix);
}

/**
 * The bundle's update-bot fence artifact (real-cluster gap #6) — deterministic (the only
 * input is the bundle path, which is fixed per variant). This is a COPY SOURCE: Renovate
 * only auto-discovers config at the repo root (renovate.json[5], .renovaterc*, .github/…),
 * never at this path, so merging the ignorePaths entry into the repo's EXISTING config is
 * the required step, documented here and in the README's "Update bots" section.
 */
export function renderRenovateFence(bundleDirPosix: string): string {
  return `// renovate.json5 — update-bot fence for the adapter-k8s GitOps bundle.
//
// WHY: every file in this bundle is a build artifact of ONE \`adapter-k8s emit\` run. The
// routing tier verifies at startup that its manifest byte-matches the digest baked into
// its own image (the manifest-digest check — fail-closed by design). A bot edit to any
// image tag/digest field inside the bundle (Renovate's helm-values manager, Flux
// image-automation's $imagepolicy markers) breaks that match and crashloops the routing
// pod — silently, after automerge. NOTHING inside the bundle may be independently
// updated; the bundle changes only by re-emitting it wholesale.
//
// HOW TO USE: Renovate does NOT discover this file at this path — it is a copy source.
// Merge the ignorePaths entry below into your repo's EXISTING Renovate config
// (renovate.json, renovate.json5, .renovaterc, or .github/renovate.json5):
//
//   "ignorePaths": ["${bundleDirPosix}/**"]
//
// (ignorePaths REPLACES the default list when set — keep your existing entries and the
// defaults you rely on, e.g. "**/node_modules/**", alongside this one.)
//
// Point Renovate and Flux image-automation at your APP repo — where the next build runs —
// never at bundle contents. New images reach the cluster via the next \`emit\`, which
// re-resolves digests and replaces this directory wholesale.
{
  ignorePaths: [
    "${bundleDirPosix}/**",
  ],
}
`;
}

/** The bundle's own README — deterministic (per-build facts only, no timestamps). */
export function renderBundleReadme(
  meta: EmitMetadata,
  bundleDirPosix = ".k8s-adapter/gitops",
): string {
  const pullSecretsSection =
    meta.imagePullSecrets && meta.imagePullSecrets.length > 0
      ? `## Image pull secrets (operator prerequisite)

Every pod spec in this bundle references \`imagePullSecrets\`: ${meta.imagePullSecrets
          .map((s) => `\`${s}\``)
          .join(", ")}.
The named \`kubernetes.io/dockerconfigjson\` Secret(s) must EXIST in namespace
\`${meta.namespace}\` before this bundle is applied — deliver them via your secrets flow
(\`kubectl create secret docker-registry\`, ExternalSecrets, SealedSecrets). The bundle
never carries them, and a missing one is ImagePullBackOff on every pod that references it.

`
      : "";
  const valkeyExistingSecretSection = meta.cacheExistingSecret
    ? `## Valkey cache secret (operator-managed)

Pool pods read \`VALKEY_URL\` (key \`url\`, required), \`VALKEY_AUTH\` (key \`auth\`, optional),
and \`VALKEY_CA_CERT\` (key \`ca\`, optional) from the operator-managed Secret
\`${meta.cacheExistingSecret}\` in namespace \`${meta.namespace}\` (configured via
\`cache.existingSecret\`). This bundle intentionally omits \`templates/valkey-secret.yaml\`,
any Valkey \`ExternalSecret\`, and any SOPS \`valkey-secret.sops.yaml\`; ensure Secret
\`${meta.cacheExistingSecret}\` exists in namespace \`${meta.namespace}\` before rollout.

`
    : "";
  const externalValkeyRow = meta.cacheExistingSecret
    ? ""
    : `\n| \`${meta.releaseName + "-" + VALKEY_SECRET_NAME}\` (only when the cache is enabled) | \`url\` (required), \`auth\`, \`ca\` (optional) | the Valkey/Redis connection URL, AUTH string, and server CA. |`;
  const secretSection =
    meta.secretsMode === "sops"
      ? `## Secrets (SOPS-encrypted)

This bundle's chart carries NO plaintext secret material. The secret manifests —
${(meta.sopsFiles ?? []).map((f) => `\`${f}\``).join(", ")} — are encrypted with SOPS
and live under \`secrets/\`, to be decrypted and
applied by your GitOps engine's SOPS integration. With Flux, point a Kustomization at
\`secrets/\` with a decryption block:

\`\`\`yaml
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
spec:
  path: ./${bundleDirPosix}/secrets
  targetNamespace: ${meta.namespace}
  decryption:
    provider: sops
    secretRef:
      name: sops-age   # the Secret holding your age key (flux create secret ...)
\`\`\`

(Argo CD needs a SOPS plugin, e.g. KSOPS; \`sops -d secrets/<f> | kubectl apply -f -\`
works for hand-applied flows.)

Determinism caveat: \`secrets/\` is EXCLUDED from the bundle's byte-determinism
guarantee — sops embeds fresh data keys and MACs on every encryption, so two encryptions
of the same plaintext differ byte-wise. To keep re-emit diffs quiet, emit REUSES an
existing encrypted file when it still decrypts (recipients unchanged) to the same
plaintext, and re-encrypts otherwise. A changed \`secrets/\` file in a re-emit diff
therefore means the plaintext OR the recipients changed — never noise.

A build's dispatch Secret must OUTLIVE the sync that applies the next build's bundle —
the retained previous build's pods reference it by name (rollback target). Keep the
superseded builds' encrypted files applied until their build is garbage-collected.
`
      : meta.secretsMode === "external"
        ? `## Secrets (externalized)

This bundle's chart deliberately carries NO secret material. The pods reference these
Secrets by name via \`secretKeyRef\`; make them exist by any mechanism you trust
(ExternalSecrets via \`templates/external-secret.yaml\` — set \`externalSecrets.storeName\`
in values — SealedSecrets, SOPS, or \`kubectl create secret\`):

| Secret name | Key | Value |
| --- | --- | --- |
| \`${meta.releaseName}\`-scoped per-build dispatch secret (see \`emit-metadata.json\` buildId; name rendered in \`templates/external-secret.yaml\`) | \`secret\` | the deterministic per-build dispatch secret: HMAC-SHA256 of \`"<namespace>\\0<release>\\0<buildId>"\` under the operator key (\`ADAPTER_K8S_INTERNAL_SECRET_KEY\` / \`.k8s-adapter/internal-secret.key\`). The build output's \`chart/templates/internal-secret.yaml\` (gitignored, mode 0600) holds the rendered value for one-time loading into your store. |${externalValkeyRow}

A build's dispatch Secret must OUTLIVE the sync that applies the next build's bundle —
the retained previous build's pods reference it by name (rollback target). Keep
superseded build-scoped entries in your store until their build is garbage-collected.
`
        : `## Secrets (INLINE — read this)

This bundle was emitted with \`--secrets inline\`: \`chart/templates/internal-secret.yaml\`
(and the Valkey Secret and \`manifests/all.yaml\`, when present) contain REAL credentials
in plaintext. \`${bundleDirPosix}/\` is NOT gitignored by default, so \`git add -A\` stages
these Secrets into Git (which does not preserve mode 0600). Use \`--secrets sops\` or
\`--secrets external\` for any repository that gets committed; rotate these credentials if
this repo's readership ever widens.
`;

  // The README must describe the bundle that was ACTUALLY emitted: a job-mode bundle
  // whose README hands the operator mode-none's out-of-band cutover instructions sends
  // them to patch selectors the Job owns. Mode none keeps its text byte-identical.
  const cutoverMode = meta.cutover ?? "none";
  const cutoverSection =
    cutoverMode === "job"
      ? `## Cutover model (mode: job)

${
  meta.rollback
    ? `**FORWARD ROLLBACK bundle (#${meta.rollback.sequence}: \`${meta.rollback.fromBuildId}\` → \`${meta.rollback.toBuildId}\`).**
This bundle was generated by \`adapter-k8s emit --rollback-to ${meta.rollback.toBuildId}\`.
\`values/values.yaml\` keeps the stable Services' selectors pinned to the currently serving build
(\`${meta.rollback.fromBuildId}\`), and a **fresh** cutover Job verifies that retained build
\`${meta.rollback.toBuildId}\`'s Deployments, dispatch Secret, and routing revision still exist
in-cluster before scaling it up, checking \`/readyz\`, reverting the routing edge, flipping
Service selectors, swapping cluster state, and parking \`${meta.rollback.fromBuildId}\`.

`
    : ""
}\`values/values.yaml\` pins the stable Services' selectors to the PREVIOUS build, so
applying this bundle stands the new build up WITHOUT repointing traffic. The bundle's
per-build cutover Job (\`templates/cutover-job.yaml\`) then promotes IN-CLUSTER after
the same gate battery \`adapter-k8s deploy\` runs, patches the selectors, and commits
the state ConfigMap; a failed gate reads as a failed Job and records a poison pill
(docs/gitops.md). \`cutover.image\` in values/values.yaml is pinned BY DIGEST to the
image this emit was given (\`--cutover-image\`; built from the adapter repo's
docker/cutover-job.Dockerfile) — your cluster must be able to pull it. A release with
imperative deploy history needs \`adapter-k8s migrate\` once before a pruning
reconciler is enabled. Selector ignore rules are STILL required for an
auto-syncing reconciler (see docs/gitops.md) — drift correction of the selector after
the Job's promotion is an outage.

**Rolling back:** NEVER \`git revert\` a bundle PR (a reverted bundle's cutover Job name
already ran so Kubernetes will not re-run it, and its selectors point at an older build
that cleanup already deleted). Instead, emit a forward rollback bundle with
\`npx adapter-k8s emit --rollback-to <previousBuildId> [--previous-bundle <path>]\`.`
      : `## Cutover model (mode: none)

\`values/values.yaml\` pins \`activeBuildId\` to the PREVIOUS build, so applying this
bundle stands the new build up WITHOUT repointing traffic. Cut over per docs/ci-cd.md
(verify \`/readyz\` per pod, then patch the stable Service selectors), or use
\`adapter-k8s deploy\` from a credentialed machine. Do NOT point an auto-syncing
reconciler at this bundle without the ignore rules described in
plans/gitops-deployment-strategies.md — drift correction of the selector after a manual
cutover is an outage.`;

  return `# GitOps bundle — ${meta.releaseName} @ ${meta.buildId}

Generated by \`adapter-k8s emit\` (cutover.mode: ${cutoverMode}). Replace this directory WHOLESALE
per release; never hand-edit individual files (the routing tier refuses a manifest that
does not match its build, by design).

- **Build:** \`${meta.buildId}\`
- **Selectors pinned to:** \`${meta.previousBuildId ?? `${meta.buildId} (first deploy)`}\`
- **Namespace:** \`${meta.namespace}\`
- **Registry:** \`${meta.registry}\`
- **Pools:** ${meta.poolTopology.map((p) => `\`${p}\``).join(", ")} (default \`${meta.defaultPool}\`)

${cutoverSection}

## CI recipe (split app/cluster repos)

When the bundle lives in a separate cluster repo (this app repo runs CI and \`emit\`; the
cluster repo holds the committed bundles), the prior bundle is not at this repo's
\`${bundleDirPosix}/\` — point emit at the cluster-repo checkout instead with
\`--previous-bundle\` (authoritative: the same-repo lookup is skipped, and a missing or
unreadable path is a hard error, never treated as a first deploy):

\`\`\`yaml
# app-repo CI (shape, not a literal workflow)
- checkout: cluster-repo            # e.g. into ../cluster-repo
- run: npx adapter-k8s emit \\
    --previous-bundle ../cluster-repo/apps/${meta.releaseName}/.k8s-adapter/gitops
- run: |                            # replace the cluster repo's bundle WHOLESALE
    rm -rf ../cluster-repo/apps/${meta.releaseName}/.k8s-adapter/gitops
    cp -R ${bundleDirPosix} ../cluster-repo/apps/${meta.releaseName}/.k8s-adapter/gitops
- commit + PR against cluster-repo
\`\`\`

The path may name the bundle directory or its \`emit-metadata.json\` directly. The same
release/namespace/emitVersion cross-checks apply to it as to a same-repo prior bundle.
Monorepo flows (bundle committed to this repo) need no flag: emit reads the last
committed bundle from \`${bundleDirPosix}/\` automatically.

## Update bots (Renovate / Flux image-automation)

Nothing inside this bundle may be independently updated: the routing tier refuses a
manifest that does not byte-match the digest baked into its image (the manifest-digest
check, fail-closed by design), so a bot edit to any image tag/digest field here —
Renovate's \`helm-values\` manager, Flux image-automation's \`$imagepolicy\` markers —
crashloops the routing pod after automerge. Point Renovate and Flux image-automation at
your APP repo (where the next build runs), never at bundle contents; the bundle updates
only by re-emitting it.

Renovate does not auto-discover the bundled \`renovate.json5\` at this path — it is a
copy source. Merge this entry into your repo's EXISTING Renovate config (ignorePaths
replaces the defaults when set; keep your existing entries alongside it):

\`\`\`json5
"ignorePaths": ["${bundleDirPosix}/**"]
\`\`\`

${pullSecretsSection}${valkeyExistingSecretSection}${secretSection}`;
}
