import { renderRetentionInventory } from "./emit/templates/retention.js";
// src/adapter.ts
import {
  writeFile,
  mkdir,
  copyFile,
  cp,
  rm,
  realpath,
  readdir,
  lstat,
  chmod,
  rename,
  symlink,
} from "node:fs/promises";
import { constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type {
  NextAdapter,
  K8sAdapterConfig,
  BuildCompleteContext,
  PoolDefinition,
} from "./types.js";
import { genericConfigOf, gkeConfigOf, providerGatewayHosts } from "./types.js";
import { resolveProvider } from "./providers/index.js";
import { compileTarget } from "./target/index.js";
import { invalidateBuildHandoffAsync, writeEmitBuildNonceIfRequested } from "./build-handoff.js";
import { resolveConfiguredTarget } from "./target/legacy.js";
import { fingerprintCompositionPlan } from "./composition-plan/index.js";
import { assertSupportedNextVersion } from "./next-runtime/version.js";
import { normalizeNextDistDir } from "./next-runtime/dist-dir.js";
import {
  assertNoGoRuntimeOutputs,
  collectGoRouteOutputs,
  goProxyOutput,
  isGoOnlyPool,
  markStagedGoProxyExecutable,
  resolveGoOnlyPools,
} from "./next-runtime/go-outputs.js";
import { resolveRouteCacheKey } from "./next-runtime/route-cache-key.js";
import { infrastructurePath, outputDirName } from "./cli/infrastructure-validation.js";
import { ensureStateDirGitignored } from "./state-gitignore.js";

export { ensureStateDirGitignored };
import { deriveImageRepositories } from "./image-repositories.js";
import { targetPlatform, type TargetPlatform } from "./target-platform.js";
import {
  assertGoRoutesExecutableTargetPlatform,
  assertStagedNativeArtifactsTargetPlatform,
  pruneForeignSharpPackages,
} from "./native-artifacts.js";
import {
  factorSharedPoolFiles,
  LAYERED_POOL_IMAGE_LAYOUT,
  partitionPoolContextLayers,
  SHARED_POOL_IMAGE_LAYOUT,
  type PoolImageLayout,
} from "./pool-image-layout.js";
import { pruneNextRuntimePackage, pruneRuntimeSourceMaps } from "./runtime-image-prune.js";
import { REQUIRED_SERVER_FILES, verifyStagedContext } from "./verify-staged-context.js";

// Get current directory in a way that works in ESM and CJS bundle
const _dirname =
  typeof import.meta !== "undefined" && import.meta.url
    ? path.dirname(fileURLToPath(import.meta.url))
    : typeof __dirname !== "undefined"
      ? __dirname
      : process.cwd();

// Resolve a dependency's directory. The preferred resolution root depends on who OWNS the
// dep:
//   - "adapter" (default): deps the adapter declares (e.g. @next/routing). Strict package
//     managers (pnpm) do not expose the adapter's transitive deps from the app root, so
//     app-first resolution turns a valid install into "cannot find module". App-root is
//     kept as a fallback for hoisted layouts (npm) and for a symlinked adapter checkout.
//   - "app": deps the APP declares (e.g. next). The app's copy is the version its build
//     output requires at runtime; with a symlinked adapter checkout, adapter-first would
//     silently stage the ADAPTER repo's copy — a version skew between build and image.
//     Adapter-root is kept as a fallback for layouts where the app root cannot resolve it.
function resolveDepDir(
  dep: string,
  projectDir: string,
  owner: "adapter" | "app" = "adapter",
): string | undefined {
  const adapterRoot = path.join(_dirname, "index.js"); // adapter package (dist/)
  const appRoot = path.join(projectDir, "package.json"); // app root
  const fromFiles = owner === "app" ? [appRoot, adapterRoot] : [adapterRoot, appRoot];
  for (const fromFile of fromFiles) {
    try {
      return path.dirname(createRequire(fromFile).resolve(`${dep}/package.json`));
    } catch {
      // try the next resolution root
    }
  }
  return undefined;
}

import { validateConfig, applyDefaults, type NormalizedK8sAdapterConfig } from "./config.js";
import { classifyIntoPools } from "./classify.js";
import { buildRoutingManifest } from "./manifest.js";
import { generateHelmChart, SECRET_CHART_FILES } from "./emit/helm.js";
import {
  assertProbePathsUnowned,
  assertSafeBuildId,
  assertSafeImageRegistry,
  assertSafeNamespace,
  assertSafeProjectId,
  assertSafeRegion,
  findBuildIdNameCollision,
  findEmittedNameCollision,
  K8S_NAMESPACE,
} from "./emit/templates/utils.js";
import {
  generateDockerfile,
  generateLayeredPoolDockerfile,
  generatePoolBaseDockerfile,
  generatePoolDockerfile,
  generateRoutingServiceDockerfile,
  renderGoOnlyPoolDockerfile,
} from "./emit/dockerfiles.js";
import { generateBuildMetadata } from "./emit/metadata.js";
import { generateDockerignore } from "./emit/dockerignore.js";
import { buildStaticManifest } from "./emit/static-assets.js";
import { stripBasePath } from "./routing-common.js";
import { collectPublicPathnames } from "./pool-server/public-files.js";
import { generateCelExpression } from "./cel.js";
import { MIN_INTERNAL_SECRET_KEY_BYTES } from "./emit/templates/internal-secret.js";
import { generateExtensionChain, determineFailureMode } from "./extension-chain.js";

// Output directory matches §18.3 in the design doc
// Variant-scoped: see outputDirName(). A chart is only valid for the target it was emitted for,
// because the routing tier's registry is baked in at build time.
const OUTPUT_DIR = (): string => `.k8s-adapter/${outputDirName()}`;

// Where the adapter's esbuild bundles (pool-server.cjs, routing-service.cjs,
// cache-handler.cjs) live — next to this module in the published package's dist/.
// ADAPTER_K8S_BUNDLE_DIR overrides it for tests and for running the adapter straight from
// a source checkout, where the bundles sit in dist/ rather than beside adapter.ts.
function bundleDir(): string {
  return process.env.ADAPTER_K8S_BUNDLE_DIR || _dirname;
}

// N50 (review #29). These three bundles used to be read through
// `existsSync(src) ? readFileSync(src) : ""` followed by `if (content) write`. A missing
// bundle (a partial `npm run build`, a renamed esbuild output, a botched package) therefore
// staged a build context whose Dockerfile still `CMD`s the missing file: the image built and
// pushed cleanly and then CrashLoopBackOff'd, with ZERO build-time signal. For the cache
// handler it was worse — `next.config.cacheHandler` was silently dropped, so ISR/PPR-shell
// revalidation stopped being cross-replica while build-metadata still claimed the cache was
// enabled. Lines further down (@next/routing) show this class was already decided: throw.
declare const __ADAPTER_K8S_VERSION__: string | undefined;

const ADAPTER_VERSION_RE = /^[0-9A-Za-z.+-]{1,64}$/;

/**
 * This adapter's own version for build-metadata.json.
 *
 * Preferred source: `__ADAPTER_K8S_VERSION__`, baked into the esbuild bundles from
 * `package.json` at build time so re-scoped publishes (e.g. `@<owner>/adapter-k8s` on
 * GitHub Packages consumed via an npm alias) and vendored tarballs record their version
 * without depending on the installed package name or runtime `package.json` path.
 *
 * Unbundled fallback (e.g. unit tests running TypeScript source directly): reads `version`
 * from the sibling `package.json` without filtering on `pkg.name`.
 */
export function ownAdapterVersion(opts?: {
  bakedVersion?: string | undefined;
  packageJsonPath?: string;
}): string | undefined {
  const baked =
    opts && "bakedVersion" in opts
      ? opts.bakedVersion
      : typeof __ADAPTER_K8S_VERSION__ === "string"
        ? __ADAPTER_K8S_VERSION__
        : undefined;
  if (typeof baked === "string" && ADAPTER_VERSION_RE.test(baked)) {
    return baked;
  }
  try {
    const pkgPath = opts?.packageJsonPath ?? path.join(bundleDir(), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown };
    return typeof pkg.version === "string" && ADAPTER_VERSION_RE.test(pkg.version)
      ? pkg.version
      : undefined;
  } catch {
    return undefined;
  }
}

function adapterBundlePath(name: string): string {
  const src = path.join(bundleDir(), name);
  if (!existsSync(src)) {
    throw new Error(
      `[adapter-k8s] Missing adapter runtime bundle: ${src}. The emitted image's ` +
        `Dockerfile runs it, so a build without it would push an image that ` +
        `CrashLoopBackOffs with "Cannot find module". Run \`npm run build\` in the adapter ` +
        `package (or reinstall @next-community/adapter-k8s) and rebuild.`,
    );
  }
  return src;
}

function readAdapterBundle(name: string): string {
  return readFileSync(adapterBundlePath(name), "utf-8");
}

// A Docker tag must match `[\w][\w.-]*` — BUILD_ID_RE (assertSafeBuildId) permits
// `[A-Za-z0-9._-]`, i.e. it accepts ids starting with `.` or `-`, which `docker build -t`
// rejects with "invalid reference format" AFTER a full build. N50 (review #22): with the
// dead build-id generator, ~1 nanoid in 64 started with `-`. Assert the tag charset at the
// same place the build id is validated, so the failure is a build-time message rather than a
// docker error at push time.
// Next pins the BUILD ID to this literal whenever `config.deploymentId` is set (getBuildId,
// next/src/build/index.ts) — "skew protection is enabled and the deployment id will be used
// instead". Every one of the adapter's identities (blue/green resource names, image tags,
// CDN cutover cache-tag, `k8s:<buildId>:` Valkey namespace) derives from the build id, so
// consecutive builds would collide wholesale. Substitute the deploymentId itself: skew
// protection's own contract is that it is unique per deploy.
const NEXT_PINNED_BUILD_ID = "build-TfctsWXpff2fKS";
export function effectiveBuildId(buildId: string, deploymentId: string | undefined): string {
  if (buildId !== NEXT_PINNED_BUILD_ID) return buildId;
  if (!deploymentId) {
    throw new Error(
      `[adapter-k8s] Next pinned the build id to its deploymentId constant but no ` +
        `deploymentId is visible to the adapter. Set next.config \`deploymentId\` (or ` +
        `NEXT_DEPLOYMENT_ID) to a value that is unique per deploy.`,
    );
  }
  // Verbatim when already safe for every sink (docker tag ∩ BUILD_ID_RE, bounded length).
  if (/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(deploymentId) && deploymentId.length <= 63) {
    return deploymentId;
  }
  // Otherwise sanitize deterministically and disambiguate with a content hash — two
  // deploymentIds that sanitize identically must still produce distinct build ids.
  const sanitized = deploymentId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "");
  const hash = createHash("sha256").update(deploymentId).digest("hex").slice(0, 8);
  return `dpl-${sanitized.slice(0, 40)}-${hash}`.replace(/-+/g, "-");
}

function assertDockerTagSafeBuildId(buildId: string): void {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(buildId)) {
    throw new Error(
      `[adapter-k8s] buildId "${buildId}" cannot be used as a Docker image tag: a tag must ` +
        `match [A-Za-z0-9_][A-Za-z0-9._-]* (it may not start with "." or "-"). The build id ` +
        `is the image tag for every pool image and the routing service. Set generateBuildId ` +
        `in next.config to something that starts with a letter, digit or underscore.`,
    );
  }
}

// N50 (review, Medium): three call sites used a bare `JSON.parse(readFileSync(...))` on
// operator-editable JSON (.k8s-adapter/infrastructure.json, state.json). A hand-edited
// trailing comma surfaced as `SyntaxError: Unexpected token } in JSON at position 214` with
// no filename — and a comment in ensureConfig claimed "onBuildComplete reads the same file
// and surfaces the parse error with context", which it did not do. It does now.
function readJsonFile(filePath: string, label: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err) {
    throw new Error(
      `[adapter-k8s] Could not read ${label} (${filePath}): ${(err as Error).message}`,
    );
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `[adapter-k8s] ${label} is not valid JSON (${filePath}): ${(err as Error).message}. ` +
        `Fix the file, or delete it to regenerate (\`npx adapter-k8s init\` for ` +
        `infrastructure.json).`,
    );
  }
}

async function writeOutputFile(
  projectDir: string,
  relativePath: string,
  content: string,
  baseDir: string = OUTPUT_DIR(),
  mode?: number,
): Promise<void> {
  const fullPath = path.join(projectDir, baseDir, relativePath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, mode === undefined ? "utf-8" : { encoding: "utf-8", mode });
  // `writeFile`'s `mode` applies at creation only — tighten unconditionally so pre-existing
  // secret-bearing files (e.g. `build-metadata.json`, `internal-secret.yaml`, `valkey-secret.yaml`)
  // can never retain looser permissions across rebuilds.
  if (mode !== undefined) {
    await chmod(fullPath, mode);
  }
}

// Resolve and copy .next/node_modules/ — Turbopack creates symlinks to
// real node_modules packages. Docker COPY doesn't follow symlinks outside
// the build context, so we resolve each symlink and copy the real content.
export async function resolveAndCopyExternals(
  src: string,
  dest: string,
  workspaceRoot = path.dirname(path.dirname(src)),
  projectDir?: string,
  mode: "externals" | "installed-dependencies" | "preserve-links" = "externals",
): Promise<void> {
  if (!existsSync(src)) return;
  // Always rebuild — previous builds may have left stale symlinks
  if (existsSync(dest)) await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });

  const entries = await readdir(src);
  const workspace = canonicalBuildPath(workspaceRoot);

  for (const entry of entries) {
    const srcEntry = path.join(src, entry);
    const destEntry = path.join(dest, entry);
    const stat = await lstat(srcEntry);
    if (hasPrivateSegments(entry)) continue;

    if (stat.isSymbolicLink()) {
      // Resolve the symlink to its real target and copy the content.
      // N50 (review, Medium): this was a bare `await realpath(...)`, which REJECTS for a
      // dangling link — so a stale `.next/node_modules` entry (a package removed from
      // node_modules after the last build, or a pruned pnpm store) aborted `next build`
      // with an unattributed `ENOENT: no such file or directory, realpath '...'`, and the
      // `existsSync(realTarget)` guard below it was dead code (unreachable). Catch, then
      // fail with the entry name and the fix.
      const realTarget = existsSync(srcEntry) ? realpathSync.native(srcEntry) : null;
      if (realTarget === null || !existsSync(realTarget)) {
        if (mode === "installed-dependencies") {
          throw new Error(
            `[adapter-k8s] Dangling symlink in installed dependencies: ${srcEntry} does not ` +
              `resolve to an existing target. Restore the linked package or reinstall ` +
              `dependencies before running \`next build\`.`,
          );
        }
        throw new Error(
          `[adapter-k8s] Dangling symlink in the Turbopack externals directory: ` +
            `${srcEntry} does not resolve to an existing target. This usually means ` +
            `node_modules changed after the last build (a removed/upgraded package, a ` +
            `pruned pnpm store, or a switched branch) and ${path.dirname(src)} is stale. ` +
            `Delete the dist directory and re-run \`next build\`.`,
        );
      }
      if (!allowRuntimeSource(srcEntry, workspace, projectDir)) continue;
      const targetStat = statSync(realTarget);
      if (mode === "preserve-links") {
        await symlink(realTarget, destEntry, targetStat.isDirectory() ? "dir" : "file");
      } else if (targetStat.isDirectory()) {
        await cp(realTarget, destEntry, {
          filter: runtimeCopyFilter(realTarget, workspaceRoot, projectDir),
          recursive: true,
          dereference: true,
          mode: constants.COPYFILE_FICLONE,
        });
      } else {
        await copyFile(realTarget, destEntry, constants.COPYFILE_FICLONE);
      }
    } else if (stat.isDirectory() && entry.startsWith("@")) {
      await resolveAndCopyExternals(srcEntry, destEntry, workspaceRoot, projectDir, mode);
    } else if (stat.isDirectory()) {
      // Ordinary package trees are bounded copies. A nested link does not get the
      // same trust as a package alias at the root of node_modules.
      if (!allowRuntimeSource(srcEntry, workspace, projectDir)) continue;
      await cp(srcEntry, destEntry, {
        filter: runtimeCopyFilter(srcEntry, workspaceRoot, projectDir),
        recursive: true,
        dereference: mode !== "preserve-links",
        mode: constants.COPYFILE_FICLONE,
      });
    } else {
      await copyFile(srcEntry, destEntry, constants.COPYFILE_FICLONE);
    }
  }
}

// Traced-asset keys are relative to ctx.repoRoot (the tracing root), which differs from
// ctx.projectDir in a monorepo/workspace. Entrypoints are staged relative to projectDir,
// so an asset that lives *under* projectDir must be re-based to a projectDir-relative
// destination — otherwise Node's upward node_modules walk from the (projectDir-relative)
// entrypoint can't reach it. Assets outside projectDir but INSIDE repoRoot (hoisted to
// repoRoot/node_modules, which is already the common layout) keep their repoRoot-relative
// key, which lands them where the upward walk expects. Sibling-workspace-package assets
// remain a known gap (warned about at build time). When repoRoot === projectDir this is a
// no-op.
//
// N50 (review #9, reproduced). Next keys traced assets as `path.relative(repoRoot, file)`,
// so a traced file ABOVE the lockfile-detected root yields a `../`-prefixed key — real
// triggers: a `file:`/`link:` dependency, a linked `next` checkout, a pnpm store outside the
// tree, a narrow `outputFileTracingRoot`. This function returned that key verbatim and
// `stageFile` did a bare `path.join(stageDir, key)`, with two observed outcomes:
//   (a) the asset lands OUTSIDE `context/`, so `COPY context/ .` misses it and the image
//       silently lacks a runtime dependency (exactly the sharp-incident shape); and
//   (b) with enough `../` segments, `cp -r` OVERWRITES FILES IN THE REPO. Measured:
//       stageFile(projectDir, evil, "../../../../../../package.json") replaced
//       `<repo>/package.json` with the source file's contents.
// Escaping keys are now rebased into a synthetic in-context path (never `..`), and
// stageFile asserts containment as a backstop.
const EXTERNAL_ASSET_DIR = ".adapter-k8s-external";
const rebasedAssetWarnings = new Set<string>();

function escapesContext(relPath: string): boolean {
  const normalized = path.normalize(relPath);
  return (
    path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(".." + path.sep)
  );
}

function canonicalBuildPath(file: string): string {
  try {
    return realpathSync.native(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const parent = path.dirname(file);
    return parent === file ? file : path.join(canonicalBuildPath(parent), path.basename(file));
  }
}

async function assertBuildDirectory(projectDir: string, directory: string): Promise<void> {
  const candidate = path.join(projectDir, directory);
  assertStagedWithin(projectDir, candidate, directory);
  const entry = await lstat(candidate).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  if (entry && (!entry.isDirectory() || canonicalBuildPath(candidate) !== candidate)) {
    throw new Error(`[adapter-k8s] ${directory} must be a directory inside the project.`);
  }
}

function relativeWithin(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  return escapesContext(relative) ? undefined : relative;
}

// A traced package or external is an explicit copy root, even when npm links
// it outside the workspace. The recursive filter still restricts its children.
function allowRuntimeSource(source: string, workspace: string, projectDir?: string): boolean {
  const realSource = canonicalBuildPath(source);
  return (
    !hasPrivateSegments(path.basename(source)) &&
    !hasPrivateSegments(path.relative(workspace, realSource)) &&
    escapesContext(path.relative(realSource, canonicalBuildPath(path.dirname(source)))) &&
    (!projectDir || escapesContext(path.relative(realSource, projectDir)))
  );
}

function hasPrivateSegments(relative: string): boolean {
  // For an outside-workspace source, leading '..' segments leave only the
  // target path below the common ancestor to inspect.
  return relative
    .toLowerCase()
    .split(path.sep)
    .some((part) => part === ".git" || part === ".k8s-adapter" || /^\.env(?:\.|$)/.test(part));
}

function hasPrivateRuntimeDestination(destination: string): boolean {
  return hasPrivateSegments(
    destination.replace(
      /^\.k8s-adapter[/\\](?:relocated-next-dist|relocated-next-export|fetch-cache-seed)(?:[/\\]|$)/,
      "",
    ),
  );
}

function runtimeCopyFilter(copyRoot: string, workspaceRoot: string, projectDir?: string) {
  const realRoot = canonicalBuildPath(copyRoot);
  const workspace = canonicalBuildPath(workspaceRoot);
  return (source: string): boolean => {
    const relative = relativeWithin(copyRoot, source) ?? path.basename(source);
    if (hasPrivateSegments(relative)) return false;
    const realSource = canonicalBuildPath(source);
    const fromWorkspace = path.relative(workspace, realSource);
    if (hasPrivateSegments(fromWorkspace)) return false;
    // Package managers may use a store outside the workspace. Only allow an
    // out-of-tree link through a package store or the explicitly selected copy root.
    if (
      escapesContext(fromWorkspace) &&
      relativeWithin(realRoot, realSource) === undefined &&
      !fromWorkspace.split(path.sep).includes("node_modules")
    )
      return false;
    if (source === copyRoot) return true;
    return (
      escapesContext(path.relative(realSource, canonicalBuildPath(path.dirname(source)))) &&
      (!projectDir || escapesContext(path.relative(realSource, projectDir)))
    );
  };
}

export function assetDestPath(
  projectDir: string,
  repoRootRelativeKey: string,
  absAsset: string,
): string {
  const abs = path.isAbsolute(absAsset) ? absAsset : path.resolve(projectDir, absAsset);
  if (abs === projectDir || abs.startsWith(projectDir + path.sep)) {
    return path.relative(projectDir, abs);
  }
  if (!escapesContext(repoRootRelativeKey)) return path.normalize(repoRootRelativeKey);

  // The key escapes the build context. Rebase it into a path that stays inside:
  //   - anything under a `node_modules/` segment is re-rooted at the LAST such segment, so
  //     `../../pnpm-store/v3/node_modules/foo/index.js` → `node_modules/foo/index.js` and
  //     Node's upward walk from the staged entrypoint still resolves it;
  //   - anything else is flattened under `.adapter-k8s-external/`, which at least ships the
  //     bytes inside the image instead of silently dropping them (or clobbering the repo).
  const segments = path.normalize(repoRootRelativeKey).split(path.sep);
  const lastNodeModules = segments.lastIndexOf("node_modules");
  const rebased =
    lastNodeModules === -1
      ? path.join(
          EXTERNAL_ASSET_DIR,
          ...segments.filter((s) => s !== ".." && s !== "." && s !== ""),
        )
      : path.join(...segments.slice(lastNodeModules));
  if (!rebasedAssetWarnings.has(repoRootRelativeKey)) {
    rebasedAssetWarnings.add(repoRootRelativeKey);
    console.warn(
      `[adapter-k8s] Traced asset "${repoRootRelativeKey}" resolves ABOVE the tracing root ` +
        `(${absAsset}) — staging it as "${rebased}" so it stays inside the Docker build ` +
        `context. Runtime resolution is not guaranteed for such assets: prefer hoisting the ` +
        `dependency into the app's node_modules, or widen outputFileTracingRoot.`,
    );
  }
  return rebased;
}

// Track staged paths per build to avoid redundant work and loops
export const stagedPaths = new Set<string>();

// N50 (review, Medium): copy failures used to be swallowed as a `console.warn` buried in
// `next build` output — an EACCES/ENOSPC mid-copy shipped an image missing a page handler
// with an exit code of 0. Failures are collected here and thrown as a group at the end of
// onBuildComplete, so the build fails with the full list instead of one line per file.
export const stagingFailures: Array<{ source: string; dest: string; message: string }> = [];

export function assertNoStagingFailures(): void {
  if (stagingFailures.length === 0) return;
  const details = stagingFailures
    .map(({ source, dest, message }) => `  - ${source} -> ${dest}: ${message}`)
    .join("\n");
  const count = stagingFailures.length;
  stagingFailures.length = 0;
  throw new Error(
    `[adapter-k8s] ${count} file(s) could not be staged into the Docker build context(s). ` +
      `The emitted image would be missing them at runtime (module-not-found / 404 per route), ` +
      `so the build fails here instead:\n${details}`,
  );
}

// The staged destination must stay inside the build context. See the N50 note on
// assetDestPath: without this assertion a `../`-prefixed traced-asset key either put the
// file outside `context/` (silently absent from the image) or overwrote repo files.
function assertStagedWithin(stageDir: string, absDest: string, destRelativePath: string) {
  if (absDest !== stageDir && !absDest.startsWith(stageDir + path.sep)) {
    throw new Error(
      `[adapter-k8s] Refusing to stage outside the Docker build context: ` +
        `"${destRelativePath}" resolves to ${absDest}, which is not under ${stageDir}. ` +
        `A traced-asset key containing ".." (a dependency above the tracing root — a ` +
        `file:/link: dependency, a pnpm store outside the tree, or a narrow ` +
        `outputFileTracingRoot) would either be missing from the image or overwrite files ` +
        `in your repository. Hoist the dependency into the app's node_modules, or widen ` +
        `outputFileTracingRoot so the asset is traced under the root.`,
    );
  }
}

/**
 * `config/` inside a build context is the ADAPTER'S reserved namespace — the fresh
 * routing/pool/static manifests are written there by this build, and the routing image's
 * manifest-match guard treats that copy as the build's identity. A TRACED asset must never
 * land there: `adapter-k8s emulate` leaves scratch copies of those very files in
 * projectDir/config/, Next's tracer sweeps them into the NODE middleware's asset set, and
 * the asset loops would clobber the fresh manifests with days-old ones. Measured on GKE
 * 2026-07-30: eight consecutive deploys refused by the guard, staged manifest two days
 * older than its build.
 */
function isReservedContextDest(relDest: string): boolean {
  return relDest === "config" || relDest.startsWith("config/");
}

/**
 * Sibling files a prerendered document needs at RUNTIME that the static-assets manifest
 * does not carry:
 *   - the `.meta` next to a `server/{app,pages,route-cache}` html/body prerender (postponed
 *     state + segmentPaths — what FileSystemCache and the fs-mirror seed read);
 *   - as a belt-and-braces fallback for builds where `getRouteCacheKey` cannot be resolved,
 *     the `<route>.html` + `<route>.meta` next to a `.segments/*.segment.rsc` prerender.
 *     (`blockingFallbackShellFiles` already derives those paths for blocking templates, and
 *     concrete pages are already staged and deduped via `stagedPaths`.) Blocking
 *     (`fallback: null`, `response: "empty"`) PPR templates omit `fallback.filePath` on the
 *     primary HTML PRERENDER output in Next's build-complete, so static-assets.json only carries
 *     their segment files while Next still writes the empty `<route>.html` and `<route>.meta`
 *     (postponed state + `routeCache.isFallback`) on disk. At runtime `app-page-runtime` reads
 *     them under `isFallback: true` when a concrete entry misses under `partialPrefetching`;
 *     without them staged, runtime prerendering runs with `allowEmptyStaticShell: undefined`
 *     and throws `NEXT_STATIC_GEN_BAILOUT` (500).
 */
export function prerenderSiblingFiles(
  asset: { filePath: string; prerender?: boolean },
  rscConfig?: { prefetchSegmentDirSuffix?: string; prefetchSegmentSuffix?: string },
): string[] {
  if (!asset.prerender) return [];
  // Next 16.3.8+ / 16.5 writes every prerender under `server/route-cache/<kind>/<sha256>/$<path>`
  // instead of `server/{app,pages}` (build-complete.ts getRouteCacheKey). Matching only the old
  // roots staged no `.meta` at all there, so FileSystemCache and the fs-mirror seed missed every
  // prerender inside pool images.
  if (!/(^|[/\\])server[/\\](app|pages|route-cache)[/\\]/.test(asset.filePath)) return [];
  // App Route handler prerenders store their body as `.body`; FileSystemCache reads their
  // headers/status from the same `.meta` sidecar.
  const extension = /\.(html|body)$/.exec(asset.filePath)?.[0];
  if (extension) {
    return [`${asset.filePath.slice(0, -extension.length)}.meta`];
  }
  const segDirSuffix = rscConfig?.prefetchSegmentDirSuffix ?? ".segments";
  const segSuffix = rscConfig?.prefetchSegmentSuffix ?? ".segment.rsc";
  if (asset.filePath.endsWith(segSuffix)) {
    // Takes the first `<segDirSuffix>/` match (segment paths live under a single `.segments/` dir).
    const forwardIdx = asset.filePath.indexOf(`${segDirSuffix}/`);
    const backIdx = asset.filePath.indexOf(`${segDirSuffix}\\`);
    const segIdx =
      forwardIdx >= 0 && backIdx >= 0
        ? Math.min(forwardIdx, backIdx)
        : Math.max(forwardIdx, backIdx);
    if (segIdx > 0) {
      const base = asset.filePath.slice(0, segIdx);
      return [`${base}.html`, `${base}.meta`];
    }
  }
  return [];
}

/**
 * Candidate `.html` + `.meta` paths for blocking (`fallback: null`, `response: "empty"`) PPR
 * template prerenders whose primary PRERENDER output omits `fallback.filePath` — covering routes
 * even when no `.segments/*.segment.rsc` entries appear in static-assets.json (for instance when
 * `clientParamParsing` is disabled or `segmentPaths` is empty). Emits only the route-cache pair
 * when `routeCacheKey` resolves (Next 16.3.8+ / 16.5), falling back to legacy `server/app/` only
 * on earlier Next releases. `stageFile` skips missing sources and deduplicates already-staged paths.
 */
export function blockingFallbackShellFiles(
  outputs: Pick<BuildCompleteContext["outputs"], "appPages" | "prerenders">,
  distDirRel: string,
  options?: {
    basePath?: string;
    rscConfig?: { suffix?: string; prefetchSegmentDirSuffix?: string };
    routeCacheKey?: (pathname: string, owner: { kind: string; sourceRoute: string }) => string;
  },
): string[] {
  const basePath = options?.basePath ?? "";
  const rscSuffix = options?.rscConfig?.suffix ?? ".rsc";
  const segDirSuffix = options?.rscConfig?.prefetchSegmentDirSuffix ?? ".segments";
  const routeCacheKey = options?.routeCacheKey;
  const distPosix = distDirRel.split(path.sep).join("/");
  const appOwnersById = new Map<string, { kind: string; sourceRoute: string }>();
  for (const page of outputs.appPages) {
    const owner = appOutputCacheOwner(page);
    if (owner) appOwnersById.set(page.id, owner);
  }
  const seen = new Set<string>();
  const candidates: string[] = [];
  const addPair = (relWithoutExt: string): void => {
    for (const ext of [".html", ".meta"]) {
      const rel = `${relWithoutExt}${ext}`;
      if (!seen.has(rel)) {
        seen.add(rel);
        candidates.push(rel);
      }
    }
  };
  for (const prerender of outputs.prerenders) {
    if (prerender.fallback?.filePath) continue;
    if (prerender.config?.renderingMode !== "PARTIALLY_STATIC") continue;
    if (prerender.pathname.endsWith(rscSuffix) || prerender.pathname.includes(`${segDirSuffix}/`)) {
      continue;
    }
    const owner = appOwnersById.get(prerender.parentOutputId);
    if (!owner) continue;
    const stripped = stripBasePath(prerender.pathname, basePath);
    const routePath = stripped.startsWith("/") ? stripped : `/${stripped}`;
    const key = routeCacheKey ? routeCacheKey(routePath, owner) : "";
    if (key) {
      addPair(path.posix.join(distPosix, "server", key.replace(/^\/+/, "")));
    } else {
      const legacyPath = routePath === "/" ? "/index" : routePath;
      addPair(path.posix.join(distPosix, "server", "app", legacyPath.replace(/^\/+/, "")));
    }
  }
  return candidates;
}

/**
 * The response-cache owner Next 16.4+ stamps on a Node App Router output's cache keys
 * (route-cache-key.ts getResponseCacheOwner: `{ kind, sourceRoute: definition.page }`), from the
 * build output alone, so the pool can derive storage keys without importing the page module
 * (review M3: the seed and segment fast paths used to pay that import on first request).
 * `sourcePage` is the module's full app path, groups and slots included: build-complete orders the
 * entry page first among parallel-route siblings (orderAppPageKeysByEntry), and `.rsc` twins copy
 * it. Pages derive their owner from the route pathname, so they keep the runtime lookup; edge and
 * Go outputs never read the incremental cache through the pool. Undefined for those.
 */
export function appOutputCacheOwner(output: {
  type: string;
  runtime?: unknown;
  sourcePage?: unknown;
}): { kind: string; sourceRoute: string } | undefined {
  if (output.type !== "APP_PAGE" && output.type !== "APP_ROUTE") return undefined;
  if (output.runtime !== undefined && output.runtime !== "nodejs") return undefined;
  if (typeof output.sourcePage !== "string" || !output.sourcePage.startsWith("/")) return undefined;
  return { kind: output.type, sourceRoute: output.sourcePage };
}

export async function stageFile(
  projectDir: string,
  sourcePath: string,
  destRelativePath: string,
  poolName: string,
  isShared: boolean = false,
  stageDirOverride?: string,
  workspaceRoot = projectDir,
): Promise<void> {
  const absSource = path.isAbsolute(sourcePath) ? sourcePath : path.resolve(projectDir, sourcePath);

  const stageDir =
    stageDirOverride ??
    (isShared
      ? path.join(projectDir, OUTPUT_DIR(), "shared-context")
      : path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context"));

  // path.join normalizes, so `..` segments are resolved here — assert containment on the
  // RESULT (a `../`-keyed asset throws rather than escaping).
  const absDest = path.join(stageDir, destRelativePath);
  assertStagedWithin(stageDir, absDest, destRelativePath);

  if (stagedPaths.has(absDest)) return;
  if (!existsSync(absSource)) return;
  const realSource = canonicalBuildPath(absSource);
  const workspace = canonicalBuildPath(workspaceRoot);
  const fromWorkspace = path.relative(workspace, realSource);
  const adapterHandler = path.join(
    canonicalBuildPath(projectDir),
    ".k8s-adapter",
    "cache-handler.cjs",
  );
  if (
    realSource !== adapterHandler &&
    (hasPrivateRuntimeDestination(destRelativePath) || hasPrivateSegments(fromWorkspace))
  ) {
    throw new Error(`[adapter-k8s] Refusing to stage a private runtime file: ${destRelativePath}`);
  }
  // If destination already exists, check if it's the same as source
  if (existsSync(absDest)) {
    const realDest = await realpath(absDest).catch(() => absDest);
    if (realSource === realDest) return;
  }

  // Final guard: ensure dest is not inside source (prevents ERR_FS_CP_EINVAL)
  if (absDest.startsWith(realSource + path.sep) || absDest === realSource) {
    return;
  }

  try {
    await mkdir(path.dirname(absDest), { recursive: true });

    const sourceStat = statSync(absSource);
    if (sourceStat.isDirectory()) {
      // dereference: true is required to pull in symlinked node_modules content
      await cp(absSource, absDest, {
        filter: runtimeCopyFilter(absSource, workspaceRoot, canonicalBuildPath(projectDir)),
        recursive: true,
        dereference: true,
        mode: constants.COPYFILE_FICLONE,
      });
    } else {
      await copyFile(absSource, absDest, constants.COPYFILE_FICLONE);
    }
    // Mark done only AFTER a successful copy. Marking it up front meant a FAILED
    // destination was permanently recorded as staged, so a later call for the same dest
    // (from a different source, e.g. the same chunk reached via another output) was skipped
    // and the file never made it into the image.
    stagedPaths.add(absDest);
  } catch (err) {
    stagingFailures.push({
      source: sourcePath,
      dest: destRelativePath,
      message: (err as Error).message,
    });
  }
}

// Sharp's native runtime packages for the emitted pool container platform. The base image is
// Linux/glibc, while its architecture is selected per build. pool-server.cjs externalizes
// sharp, so the staged JS package loads the matching @img binding and libvips packages at
// runtime. Build XchOtaGFu6GdFrcdujVc0 shipped without the amd64 pair
// — every containerized /_next/image failed the sharp load (503 "sharp is
// unavailable") while local runs resolved the binding by walking up to the repo's own
// node_modules, which masked the gap.
const SHARP_RUNTIME_PACKAGES_BY_PLATFORM: Record<TargetPlatform, readonly [string, string]> = {
  "linux/amd64": ["@img/sharp-linux-x64", "@img/sharp-libvips-linux-x64"],
  "linux/arm64": ["@img/sharp-linux-arm64", "@img/sharp-libvips-linux-arm64"],
};

/** Backward-compatible default pair for callers/tests targeting the default amd64 platform. */
export const SHARP_RUNTIME_PACKAGES = SHARP_RUNTIME_PACKAGES_BY_PLATFORM["linux/amd64"];

function sharpRuntimePackagesForPlatform(platform: TargetPlatform): readonly [string, string] {
  return SHARP_RUNTIME_PACKAGES_BY_PLATFORM[platform];
}

// Resolver for sharp and its platform packages. Three resolution shapes must all work
// (they have all shipped): legacy sharp@0.34 has NO exports map (`package.json` resolves),
// the @img/* packages export "./package" but NOT "./package.json", and sharp@0.35 gained
// an exports map with NEITHER subpath — for that one, resolve the package ENTRY and walk
// up to its package.json. APP-FIRST (canary.97 image-cluster post-mortem): the pool
// bundle no longer inlines sharp's JS, so the version that matters is the one the APP's
// next install brought — resolving adapter-first staged a different generation's
// binaries than the app's sharp JS expects and 503'd every /_next/image.
function resolvePackageDirFromFiles(dep: string, fromFiles: string[]): string | undefined {
  for (const fromFile of fromFiles) {
    const req = createRequire(fromFile);
    for (const subpath of [`${dep}/package`, `${dep}/package.json`]) {
      try {
        return path.dirname(req.resolve(subpath));
      } catch {
        // exports map blocks this subpath — try the next shape
      }
    }
    try {
      // Exports map without any package.json subpath (sharp@0.35): resolve the entry and
      // walk up to the directory whose package.json names this dep.
      let dir = path.dirname(req.resolve(dep));
      for (let i = 0; i < 6; i++) {
        const pkgJson = path.join(dir, "package.json");
        if (existsSync(pkgJson)) {
          try {
            if ((JSON.parse(readFileSync(pkgJson, "utf-8")) as { name?: string }).name === dep) {
              return dir;
            }
          } catch {
            // unreadable package.json — keep walking
          }
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {
      // not resolvable from this root at all
    }
  }
  return undefined;
}

export function resolveSharpDepDir(dep: string, projectDir: string): string | undefined {
  const fromFiles = [
    path.join(projectDir, "package.json"), // app root (authoritative version)
    path.join(_dirname, "index.js"), // adapter package (dist/) fallback
  ];
  const resolved = resolvePackageDirFromFiles(dep, fromFiles);
  if (resolved) return resolved;
  if (dep !== "sharp") {
    // Check the sibling of EVERY resolvable sharp copy — one root's copy may simply not
    // have this platform package installed while another root's does.
    for (const fromFile of fromFiles) {
      try {
        const sharpDir = resolveSharpDepDir("sharp", projectDir);
        if (!sharpDir) break;
        const sibling = path.join(sharpDir, "..", ...dep.split("/"));
        if (existsSync(path.join(sibling, "package.json"))) return sibling;
        void fromFile;
        break;
      } catch {
        // try the next resolution root
      }
    }
  }
  return undefined;
}

/**
 * Stage a JS package and its transitive PRODUCTION dependency tree into the pool context
 * (BFS over `dependencies`; `optionalDependencies` — the platform-specific @img binaries —
 * are staged separately and platform-filtered). Written for sharp (canary.97 image-cluster
 * post-mortem): the pool bundle marks sharp external, so the container must carry the
 * APP's own sharp JS and everything it requires at runtime.
 */
async function stagePackageTree(
  projectDir: string,
  rootName: string,
  rootDir: string,
  poolName: string,
  isShared: boolean,
  stageDirOverride?: string,
  workspaceRoot = projectDir,
): Promise<void> {
  const queue: Array<[string, string]> = [[rootName, rootDir]];
  const seen = new Set<string>([rootName]);
  while (queue.length > 0) {
    const [name, dir] = queue.shift()!;
    await stageFile(
      projectDir,
      dir,
      `node_modules/${name}`,
      poolName,
      isShared,
      stageDirOverride,
      workspaceRoot,
    );
    let deps: string[] = [];
    try {
      const pkg = JSON.parse(
        readFileSync(path.join(canonicalBuildPath(dir), "package.json"), "utf-8"),
      ) as {
        dependencies?: Record<string, string>;
      };
      deps = Object.keys(pkg.dependencies ?? {});
    } catch {
      continue;
    }
    for (const dep of deps) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      // Resolve the dep relative to its dependent first (nested installs), then the app.
      let depDir = resolvePackageDirFromFiles(dep, [
        path.join(canonicalBuildPath(dir), "package.json"),
      ]);
      depDir ??= resolveSharpDepDir(dep, projectDir);
      if (depDir) queue.push([dep, depDir]);
      else {
        console.warn(
          `[adapter-k8s] could not resolve "${dep}" (dependency of "${name}") while staging ` +
            `the sharp runtime tree — /_next/image may fail to load sharp in the container.`,
        );
      }
    }
  }
}

// Turbopack's externals (`.next/node_modules/<name>-<hash>`) are COPIES of resolved
// packages, but at runtime they still require their OWN dependencies by bare specifier,
// resolved from /app/node_modules — which staging never shipped. An instrumentation hook's
// require-in-the-middle could not find `debug`, register() rejected, and the pool sat
// NOT READY forever (full-run v4, cache-components-allow-otel-spans; same class as
// @swc/helpers and scheduler, one layer deeper). Read each external's declared
// dependencies and resolve them from each external's install before falling back to the app.
export async function stageExternalsDependencies(
  projectDir: string,
  externalsDir: string,
  poolName: string,
  isShared: boolean = false,
  stageDirOverride?: string,
  workspaceRoot = projectDir,
): Promise<{ staged: string[]; unresolved: string[] }> {
  const staged: string[] = [];
  const unresolved: string[] = [];
  if (!existsSync(externalsDir)) return { staged, unresolved };

  const packageDirs: string[] = [];
  for (const entry of await readdir(externalsDir)) {
    const abs = path.join(externalsDir, entry);
    if (!statSync(abs).isDirectory()) continue;
    if (entry.startsWith("@")) {
      for (const sub of await readdir(abs)) {
        const subAbs = path.join(abs, sub);
        if (statSync(subAbs).isDirectory()) packageDirs.push(subAbs);
      }
    } else {
      packageDirs.push(abs);
    }
  }

  const seen = new Set<string>();
  for (const dir of packageDirs) {
    const packageFile = path.join(realpathSync.native(dir), "package.json");
    let deps: string[];
    try {
      const pkg = JSON.parse(readFileSync(packageFile, "utf-8")) as {
        dependencies?: Record<string, string>;
      };
      deps = Object.keys(pkg.dependencies ?? {});
    } catch {
      continue;
    }
    for (const dep of deps) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      const depDir = resolvePackageDirFromFiles(dep, [
        packageFile,
        path.join(projectDir, "package.json"),
      ]);
      if (!depDir || !existsSync(depDir)) {
        console.warn(
          `[adapter-k8s] Could not resolve "${dep}" (a dependency of the Turbopack external ` +
            `at ${path.basename(dir)}) from ${projectDir}. The "${poolName}" container may ` +
            `fail at runtime with a module-not-found error.`,
        );
        unresolved.push(dep);
        continue;
      }
      await stagePackageTree(
        projectDir,
        dep,
        depDir,
        poolName,
        isShared,
        stageDirOverride,
        workspaceRoot,
      );
      staged.push(dep);
    }
  }
  return { staged, unresolved };
}

// Stage `next`'s OWN declared runtime dependencies beside `next` in the traced context.
//
// Next resolves several packages at RUNTIME rather than bundling them, through mechanisms no
// tracer can follow: the pool's `appReq("next/dist/server/web/sandbox")`, and turbopack's
// externalRequire inside next-server's compiled runtimes. Two CrashLoops on GKE from the same
// gap, found by the cluster topology with upstream's middleware-responses fixture:
//
//   Cannot find module '@swc/helpers/_/_interop_require_default'
//     <- next/dist/shared/lib/constants.js <- next/dist/server/web/sandbox/context.js
//   Cannot find module 'styled-jsx'
//     <- next/dist/compiled/next-server/pages-turbo.runtime.prod.js  (route /_error)
//
// The traced image shipped 8 top-level packages. Naming victims one CrashLoop at a time does
// not converge, so mirror the declaration instead: whatever the app's installed `next` lists
// as a dependency is what Next expects to resolve at runtime. Reading it from the installed
// package (not a hardcoded list) is what stops this rotting as Next's deps move between
// releases. Cost is a few MB against a several-hundred-MB image.
//
// Resolves app-first: these must match the app's own next install, not the adapter's.
export async function stageNextRuntimeDependencies(
  projectDir: string,
  poolName: string,
  isShared: boolean = false,
  resolveDep?: (dep: string, projectDir: string) => string | undefined,
  options?: { stageDir?: string; workspaceRoot?: string },
): Promise<{ staged: string[]; unresolved: string[] }> {
  // App-ONLY, deliberately: resolveDepDir's adapter fallback would stage the ADAPTER's next
  // (and its deps) into an app that has none — a version pairing guaranteed not to match the
  // build output. An app without a resolvable next is not buildable anyway.
  const fromDir = (dep: string, dir: string): string | undefined => {
    return resolvePackageDirFromFiles(dep, [path.join(dir, "package.json")]);
  };
  const nextDir = (resolveDep ?? fromDir)("next", projectDir);
  const staged: string[] = [];
  const unresolved: string[] = [];
  if (!nextDir || !existsSync(nextDir)) return { staged, unresolved };

  let deps: string[];
  try {
    const pkg = JSON.parse(readFileSync(path.join(nextDir, "package.json"), "utf-8")) as {
      dependencies?: Record<string, string>;
    };
    deps = Object.keys(pkg.dependencies ?? {});
  } catch {
    // Unreadable next/package.json — the build would already be failing elsewhere.
    return { staged, unresolved };
  }

  // Resolve each dep from next's OWN location first (pnpm nests them there), then the app
  // root (npm/yarn hoist them). That is the same order next itself would resolve them in.
  const resolveRuntimeDep =
    resolveDep ??
    ((dep: string, dir: string) => fromDir(dep, canonicalBuildPath(nextDir)) ?? fromDir(dep, dir));

  // react and react-dom ride along with next's own list: they are next's PEER deps, resolved
  // from the APP at runtime by pages-router externals — and staging react-dom without its
  // dependency tree shipped an image whose /_error could not load react-dom/client ("Cannot
  // find module 'scheduler'", pool never Ready; Phase-2 pilot, app-tree). stagePackageTree
  // below walks each package's dependencies, which is what pulls scheduler in.
  for (const dep of [...deps, "react", "react-dom"]) {
    const dir = resolveRuntimeDep(dep, projectDir);
    if (!dir || !existsSync(dir)) {
      // Warn rather than throw. A pnpm/monorepo layout can hide one, and refusing to build
      // over a package the app may never load would be worse than the CrashLoop it prevents.
      // When it does matter, the pool now fails at startup naming the real missing module.
      console.warn(
        `[adapter-k8s] Could not resolve "${dep}" (a declared dependency of next) from ` +
          `${projectDir}. Next resolves some of these at runtime, so the "${poolName}" pool ` +
          `container may fail to start with a module-not-found error.`,
      );
      unresolved.push(dep);
      continue;
    }
    await stagePackageTree(
      projectDir,
      dep,
      dir,
      poolName,
      isShared,
      options?.stageDir,
      options?.workspaceRoot,
    );
    staged.push(dep);
  }
  return { staged, unresolved };
}

// Stage sharp's target-platform native packages into the pool's traced-assets context.
// npm installs platform-specific optional packages for the BUILD host only, so a
// build host often won't have the requested pair at all — in that case fall back to
// reporting the app's resolved sharp version so the caller can emit an npm-install
// step into the pool Dockerfile (running inside the image resolves the correct
// platform packages natively). `staged: false` with no version means sharp is not
// resolvable at all; image optimization will be unavailable in the container.
export async function stageSharpRuntimePackages(
  projectDir: string,
  poolName: string,
  resolveDep: (dep: string, projectDir: string) => string | undefined = resolveSharpDepDir,
  isShared: boolean = false,
  platform: TargetPlatform = targetPlatform(),
  workspaceRoot = projectDir,
): Promise<{ staged: boolean; sharpVersion?: string }> {
  const runtimePackages = sharpRuntimePackagesForPlatform(platform);
  const resolved = runtimePackages.map((pkg) => ({ pkg, dir: resolveDep(pkg, projectDir) }));
  const sharpJsDir = resolveDep("sharp", projectDir);
  if (
    resolved.every(({ dir }) => dir !== undefined && existsSync(dir)) &&
    sharpJsDir !== undefined &&
    existsSync(sharpJsDir)
  ) {
    for (const { pkg, dir } of resolved) {
      await stageFile(
        projectDir,
        dir!,
        `node_modules/${pkg}`,
        poolName,
        isShared,
        undefined,
        workspaceRoot,
      );
    }
    // The version-skew killer (canary.97): stage the APP's sharp JS + its runtime dep tree
    // next to the binaries it was installed with. pool-server.cjs marks sharp external.
    await stagePackageTree(
      projectDir,
      "sharp",
      sharpJsDir,
      poolName,
      isShared,
      undefined,
      workspaceRoot,
    );
    return { staged: true };
  }
  const sharpDir = resolveDep("sharp", projectDir);
  const sharpPkgJson = sharpDir ? path.join(sharpDir, "package.json") : undefined;
  if (sharpPkgJson && existsSync(sharpPkgJson)) {
    try {
      const version = (JSON.parse(readFileSync(sharpPkgJson, "utf-8")) as { version?: unknown })
        .version;
      if (typeof version === "string" && version.length > 0) {
        return { staged: false, sharpVersion: version };
      }
    } catch {
      // Unreadable/corrupt sharp package.json — fall through to the warning below.
    }
  }
  console.warn(
    `[adapter-k8s] Could not resolve sharp's ${platform} runtime packages ` +
      `(${runtimePackages.join(", ")}) or a local sharp install — ` +
      `/_next/image optimization will be UNAVAILABLE (503) in the "${poolName}" pool container.`,
  );
  return { staged: false };
}

// releaseName comes from infrastructure.json (written by init, so it matches the gcloud
// resource names — IP, gateway, etc.) with a project-dir-basename fallback. The fallback
// is capped at 40 chars to mirror assertSafeReleaseName's limit — an over-long directory
// basename otherwise flows into template rendering and fails there with a far less
// actionable error. An all-symbols basename sanitizes to "" — fall back to "nextjs"
// (the `??` on infra.releaseName used to be dead: .replace() never yields null/undefined).
function deriveReleaseName(projectDir: string): string {
  const infraPath = infrastructurePath(projectDir);
  const infra = existsSync(infraPath)
    ? (readJsonFile(infraPath, "infrastructure.json") as { releaseName?: string })
    : {};
  return (
    infra.releaseName ??
    (path
      .basename(projectDir)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "-")
      // Cap BEFORE stripping edge hyphens — the slice can land on one.
      .slice(0, 40)
      .replace(/^-+|-+$/g, "") ||
      "nextjs")
  );
}

// Internal dispatch secret (routing service ↔ pools). N50 (review #20): emit.helm.ts used
// to mint `randomBytes(32)` on every render because nothing passed a value, so re-emitting
// the chart for an unchanged build rotated the secret. That is not cosmetic: the new Secret
// applies immediately while the CURRENTLY-SERVING pods keep the old value, so for the whole
// rollout window they reject the routing service's dispatch headers and fall back to local
// resolution — middleware runs TWICE per request (rate limits, analytics). It also made
// invariant 5 unauditable (you cannot diff a regenerated chart against what was applied).
//
// Derivation: HMAC-SHA256(operatorKey, "<releaseName>\0<buildId>"). Same build ⇒ same
// secret, forever; different builds ⇒ unrelated secrets; and the value is never guessable
// from public inputs, because the key is operator-held:
//   1. ADAPTER_K8S_INTERNAL_SECRET_KEY (CI: keep it in the CI secret store), else
//   2. .k8s-adapter/internal-secret.key — created here on first build with 32 random bytes,
//      mode 0600, in the state dir the build itself keeps gitignored
//      (ensureStateDirGitignored — "already-gitignored" used to be an assumption, and it was
//      false on the build-before-init GitOps flow).
// A build cannot read the cluster (the other option the review floated), so the key file is
// what makes the derivation stable across re-emits on the same machine/checkout.
// M4b, enforced at BUILD time (init's step 6 is the other writer): ensureStateDirGitignored
// lives in src/state-gitignore.ts and is re-exported above so build and init share the exact
// same secret-boundary rules (ignoring `.k8s-adapter/*` while allowing `.k8s-adapter/gitops/`).

// Exported for unit tests (key-file mode discipline and derivation stability are pinned there).
export async function deriveInternalSecret(
  projectDir: string,
  releaseName: string,
  buildId: string,
  namespace = K8S_NAMESPACE,
): Promise<string> {
  assertSafeNamespace(namespace);
  const envKey = process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY;
  let key: string | undefined = envKey && envKey.length > 0 ? envKey : undefined;
  if (key === undefined) {
    const keyPath = path.join(projectDir, ".k8s-adapter", "internal-secret.key");
    if (existsSync(keyPath)) {
      key = readFileSync(keyPath, "utf-8").trim();
    }
    if (key === undefined || key.length === 0) {
      key = randomBytes(32).toString("hex");
      await mkdir(path.dirname(keyPath), { recursive: true });
      await writeFile(keyPath, key, { encoding: "utf-8", mode: 0o600 });
    }
    // writeFile's mode applies at CREATION only — a pre-existing key file (restored from a
    // loose backup, extracted from a tarball that dropped modes, hand-created empty) keeps
    // its mode, and the key then sits readable by every local user for the lifetime of
    // every deploy. Tighten unconditionally; deploy.ts's valkey-secret write pairs
    // writeFileSync+chmodSync for the same reason.
    await chmod(keyPath, 0o600);
  }
  // Council S2 (Dec 2026): the derived secret signs dispatch proofs that the pool accepts from
  // any caller, and nothing in front of the pool strips the proof header on requests that skip
  // the ext_proc callout. A short operator key (`a`) was accepted and could be guessed online.
  // Require at least 32 bytes — the auto-generated key is 64 hex characters.
  if (Buffer.byteLength(key, "utf-8") < MIN_INTERNAL_SECRET_KEY_BYTES) {
    throw new Error(
      `[adapter-k8s] The internal secret key (${envKey ? "ADAPTER_K8S_INTERNAL_SECRET_KEY" : ".k8s-adapter/internal-secret.key"}) ` +
        `is shorter than ${MIN_INTERNAL_SECRET_KEY_BYTES} bytes. Use a random key, for example ` +
        `\`openssl rand -hex 32\`, or delete the key file to let the adapter generate one.`,
    );
  }
  return createHmac("sha256", key).update(`${namespace}\0${releaseName}\0${buildId}`).digest("hex");
}

const SUPPORTED_CONFIG_EXTENSIONS = new Set(["mjs", "ts", "js"]);

function findUnsupportedConfigFile(projectDir: string, suffix: string): string | null {
  const prefix = `adapter.config${suffix}.`;
  let entries: string[];
  try {
    entries = readdirSync(projectDir).sort();
  } catch {
    return null;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const ext = name.slice(prefix.length);
    // Single extension only (no extra dot): avoids matching variant files like
    // `adapter.config.staging.mjs` or helper files like `adapter.config.base.mjs`
    // when checking the default suffix "".
    if (!/^[a-z0-9]+$/i.test(ext) || SUPPORTED_CONFIG_EXTENSIONS.has(ext.toLowerCase())) {
      continue;
    }
    const full = path.join(projectDir, name);
    try {
      if (statSync(full).isFile()) return full;
    } catch {
      // Ignore vanished entries.
    }
  }
  return null;
}

export function createK8sAdapter(userConfig?: K8sAdapterConfig): NextAdapter {
  let config: K8sAdapterConfig | undefined = userConfig;
  let configNormalized = false;

  async function ensureConfig(projectDir: string): Promise<NormalizedK8sAdapterConfig> {
    if (!config) {
      // ADAPTER_K8S_CONFIG selects a VARIANT, so one project can carry several targets side by
      // side — `adapter.config.scaleway.mjs` next to `adapter.config.mjs` — instead of swapping
      // one file back and forth. Swapping is how a GKE deploy ends up pushing to the wrong
      // registry: the file that decides the target is mutable global state, and forgetting to
      // restore it is silent until something deploys somewhere unintended.
      //
      // The value is a bare variant NAME (`scaleway`), not a path: it is interpolated into a
      // filename, so a path would let it escape the project directory.
      const variant = process.env.ADAPTER_K8S_CONFIG?.trim();
      if (variant !== undefined && !/^[a-z0-9][-a-z0-9_]*$/i.test(variant)) {
        throw new Error(
          `[adapter-k8s] ADAPTER_K8S_CONFIG=${JSON.stringify(variant)} is not a valid variant ` +
            `name. Use a bare name like "scaleway" (loads adapter.config.scaleway.mjs), not a path.`,
        );
      }
      const suffixes = variant ? [`.${variant}`, ""] : [""];
      // Try to load from project root, preferring the requested variant.
      for (const s of suffixes) {
        const candidates = [
          path.join(projectDir, `adapter.config${s}.mjs`),
          path.join(projectDir, `adapter.config${s}.ts`),
          path.join(projectDir, `adapter.config${s}.js`),
        ];
        const found = candidates.find((p) => existsSync(p));
        if (found) {
          // Fail closed when a config file exists on disk: swallowing an import error or
          // unusable default export would silently replace the user's target with the built-in
          // GKE/localhost default while `next build` exits 0, letting `deploy --yes` apply the
          // wrong Gateway/HTTPRoute and tear down managed cache.
          let mod: Record<string, unknown>;
          try {
            mod = await import(pathToFileURL(found).href);
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(
              `[adapter-k8s] Failed to load adapter config from ${found}: ${detail}`,
              { cause: err },
            );
          }
          const exported = mod.default;
          if (!exported || typeof exported !== "object" || Array.isArray(exported)) {
            throw new Error(
              `[adapter-k8s] Adapter config ${found} has no usable default export ` +
                `(expected a config object or a createK8sAdapter() instance).`,
            );
          }
          const raw =
            "config" in exported && exported.config !== undefined ? exported.config : exported;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            throw new Error(
              `[adapter-k8s] Adapter config ${found} default export has an unusable "config" property ` +
                `(expected a config object).`,
            );
          }
          config = raw as K8sAdapterConfig;
          break;
        }
        // Fail closed on unsupported config extensions (.mts, .cjs, .cts, .json, …) rather
        // than silently falling through to the default config or built-in GKE defaults.
        const unsupported = findUnsupportedConfigFile(projectDir, s);
        if (unsupported) {
          throw new Error(
            `[adapter-k8s] Unsupported adapter config extension in ${unsupported}: ` +
              `supported extensions are .mjs, .ts, and .js. Rename it (for example to ` +
              `adapter.config${s}.mjs).`,
          );
        }
      }

      if (!config) {
        console.log("[adapter-k8s] No adapter config found, using defaults");
        config = {
          pools: {
            default: { routes: ["appPages", "appRoutes", "pagesApi", "pages"] },
          },
          provider: {
            gke: {
              gateway: {
                type: "gateway-api",
                className: "gke-l7-global-external-managed",
                hosts: [{ hostname: "localhost", tls: { enabled: false } }],
              },
            },
          },
        };
      }
    }

    if (!configNormalized) {
      // Pass the release name (when derivable) so validateConfig can enforce the
      // COMBINED release+pool length budget — the per-field 40-char caps alone
      // permit composed resource names whose build id truncates away entirely.
      let releaseNameForBudget: string | undefined;
      try {
        releaseNameForBudget = deriveReleaseName(projectDir);
      } catch {
        // Corrupt infrastructure.json — skip the combined check here. onBuildComplete reads
        // the same file through readJsonFile, which names the file and the fix (N50: the
        // comment used to claim that and both readers were bare `JSON.parse`).
      }
      validateConfig(config, releaseNameForBudget);
      config = applyDefaults(config);
      configNormalized = true;
    }
    return config as NormalizedK8sAdapterConfig;
  }

  // A user may paste a URL ("https://App.Example.com/path") where a hostname is expected;
  // Next's allowedOrigins matches host[:port] values (globs allowed — gateway wildcards like
  // `*.example.com` pass through). Scheme and path are stripped, the host lowercased.
  function normalizeDeploymentHost(value: string | undefined): string | undefined {
    if (!value) return undefined;
    const host = value
      .trim()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .split("/", 1)[0]
      ?.toLowerCase();
    return host || undefined;
  }

  const adapter: NextAdapter = {
    name: "k8s",

    async modifyConfig(nextConfig, ctx) {
      if (ctx.nextVersion !== undefined) {
        assertSupportedNextVersion(ctx.nextVersion, "Next.js build configuration");
      }
      // Next can invoke `next build apps/site` from a workspace root. The adapter contract's
      // projectDir is the application root; cwd belongs to the caller and may be another package.
      // The fallback keeps direct unit harnesses written against the early canary API working.
      const projectDir = ctx.projectDir ?? process.cwd();
      const cfg = await ensureConfig(projectDir);

      // N14: `deploymentId` (Next's skew protection) makes Next return a CONSTANT build id
      // — literally `build-TfctsWXpff2fKS` for every build, forever (see getBuildId in
      // next/src/build/index.ts: with skew protection the deployment-id header identifies
      // the version instead). This adapter keys blue/green on the build id: Deployment /
      // Service / HPA / HealthCheckPolicy names, the routing-manifest snapshot, the
      // adapter-k8s.dev/build-id label, and the CDN cutover cache-tag. A constant build id
      // makes consecutive deploys share every one of those names, so a "new" build would
      // adopt the serving Deployment mid-cutover instead of standing up beside it. The
      // composed-name collision guard in onBuildComplete would abort the deploy anyway;
      // fail here instead, at the point where the cause is visible and fixable.
      // WARN, don't throw: a build is not a deploy. The Next.js e2e deploy harness sets
      // NEXT_DEPLOYMENT_ID (→ config.deploymentId) on purpose to exercise `?dpl=` asset
      // versioning, and it never runs `adapter-k8s deploy` — it drives the pool server
      // directly, where a constant build id is harmless. The hazard is real only at CUTOVER,
      // so `adapter-k8s deploy` refuses it there (see the build-id collision guard in
      // src/cli/deploy.ts, which aborts on identical composed names).
      if ((nextConfig as { deploymentId?: string }).deploymentId) {
        console.log(
          "[adapter-k8s] next.config `deploymentId` detected. Next pins its BUILD_ID to a " +
            "constant in this mode, so the adapter derives its blue/green identity (resource " +
            "names, image tags, cache-tags, the Valkey namespace) from the deploymentId " +
            "instead — which therefore MUST be unique per deploy, exactly as skew " +
            "protection already requires.",
        );
      }

      type MutableNextConfig = Omit<typeof nextConfig, "output"> & {
        output?: typeof nextConfig.output;
      };
      const modified: MutableNextConfig = {
        ...nextConfig,
        // Response compression belongs in the proxy, outside the Node runtime.
        // Override the app's value through the deployment adapter hook too.
        compress: false,
        ...(cfg.retention?.enabled && !nextConfig.deploymentId
          ? { deploymentId: `b${Date.now().toString(36)}${randomBytes(6).toString("hex")}` }
          : {}),
        // Set turbopack root to the project directory to avoid workspace detection issues
        // when the adapter is loaded from outside the project tree (e.g., e2e tests)
        turbopack: {
          ...nextConfig.turbopack,
          root: nextConfig.turbopack?.root ?? projectDir,
        },
        // Generate K8s-friendly build ids: `b` + base36 timestamp + base36 random, i.e.
        // lowercase alphanumeric only — safe as a Docker tag, a DNS-1123 name fragment, and
        // a label value.
        //
        // N50 (review #22): this used to be `nextConfig.generateBuildId ?? (() => …)`, which
        // NEVER fell through. Next's *default* config value for `generateBuildId` is a
        // FUNCTION — `generateBuildId: () => null` (next/src/server/config-shared.ts) — so
        // `??` always took the user branch, Next's `generateBuildId(fn, nanoid)` saw the
        // null, and the build id was a raw 21-char nanoid. Proof: the committed fixture
        // output carries `buildId: z84KgootQN1WpGZR3aUBj`, and no fixture sets
        // generateBuildId. nanoid's alphabet includes `A-Z`, `_` and `-`, and this id is the
        // DOCKER IMAGE TAG: a tag must match `[\w][\w.-]*`, so roughly 1 build in 64 (2 of
        // nanoid's 64 alphabet symbols) started with `-` and failed `docker build` with
        // "invalid reference format" AFTER the whole build. Test the type, call the user's
        // function, and fall back to our generator when it declines (returns null/undefined,
        // which is precisely what the default does).
        generateBuildId: async () => {
          const userGenerate = nextConfig.generateBuildId;
          if (typeof userGenerate === "function") {
            const userId = await userGenerate();
            if (typeof userId === "string" && userId.length > 0) return userId;
          }
          const timestamp = Date.now().toString(36);
          const random = Math.random().toString(36).slice(2, 8);
          return `b${timestamp}${random}`;
        },
      };

      // A deployment adapter and Next's standalone server are two competing packagers for the
      // same build. This adapter traces each route into pool-specific Docker contexts and never
      // consumes `.next/standalone`; keeping the flag only asks Next to run its standalone
      // finalizer after `onBuildComplete`. Next 16.3 can then fail looking for root trace files it
      // deliberately omits when an adapter is active. Normalize the redundant setting here so
      // existing self-hosting configs work when the adapter is enabled conditionally.
      if (nextConfig.output === "standalone") {
        delete modified.output;
        console.warn(
          '[adapter-k8s] Ignoring next.config output: "standalone": adapter-k8s emits its own ' +
            "traced, adapter-owned Docker contexts and Kubernetes runtime.",
        );
      }

      // Opt into immutable static assets (Turbopack-only). Next then content-addresses immutable
      // assets and drops the `?dpl` skew token from their URLs (mutable assets like service workers
      // keep it), and the adapter serves them per Next's own header policy (see static-asset-headers).
      // Respect an explicit user opt-out.
      //
      // DELIBERATELY FORWARD-LOOKING, and a silent no-op below Next 16.3.
      // `supportsImmutableAssets` is the 16.3 adapter capability. Next temporarily mirrors the
      // deprecated experimental spelling for compatibility, but adapters should return the
      // top-level field consumed by build-complete and runtime configuration. The 16.2 equivalent,
      // `experimental.immutableAssetToken`, SUPPLIES a `?dpl=` token — the inverse intent — so do
      // not backport to it:
      //   * on 16.3 this is correct (content-addressed assets, `?dpl=` suppressed);
      //   * on 16.2 Next ignores the unknown key without warning and emits no
      //     `/_next/static/immutable/` directory — harmless, because with no `deploymentId`
      //     configured the `?dpl=` suffix is empty there anyway (build/define-env.js:89);
      //   * setting `immutableAssetToken` on 16.2 would ADD the token we do not want, and would be
      //     dead config the moment 16.3 lands.
      // Do NOT, however, reason from "this adapter enables immutable assets" when explaining 16.2
      // behaviour — below 16.3 it enables nothing. What actually versions asset URLs on both is
      // Turbopack's content-derived chunk naming (measured: a one-line client-component change moved
      // `07-7zvnown312.js` → `3v9mo0_pueesb.js`), which is also why no `?dpl=` token is needed.
      // See docs/superpowers/specs/2026-07-26-phase7-skew-protection.md (version-support policy).
      // ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS=1 forces it off — used to A/B whether the immutable
      // asset split regresses client bootstrap (asset URLs move under /_next/static/immutable/).
      const immutableAssetsDisabled = process.env.ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS === "1";
      modified.supportsImmutableAssets = immutableAssetsDisabled
        ? false
        : (nextConfig.supportsImmutableAssets ?? true);

      // Turbopack's production filesystem cache is still opt-in in Next 16. The adapter runs
      // after Next has loaded next.config but before compilation, so this is the only adapter
      // hook that can avoid repeating unchanged compilation work across builds. The cache lives
      // under <distDir>/cache; local builds reuse it naturally, while ephemeral CI runners must
      // restore that directory before `next build` (see docs/ci-cd.md). It does NOT reuse static
      // generation output: generateStaticParams/prerendering still run according to Next's own
      // build semantics.
      //
      // Keep an explicit app choice authoritative. This matters while the Next feature remains
      // experimental: an app that encounters an upstream cache invalidation bug must be able to
      // turn it off without replacing the adapter.
      //
      // A3-F3: "without replacing the adapter" was still "with a next.config edit", i.e. a code
      // change, a review and a rebuild — which is not what an incident has time for, and not how
      // you A/B whether the cache is the thing producing a stale bundle. ADAPTER_K8S_DISABLE_
      // TURBOPACK_BUILD_CACHE=1 forces it off exactly like ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS=1
      // does for the immutable-asset split above: the env var wins over an explicit `true` in
      // next.config as well as over this default, because the operator holding the incident is
      // the one who needs the last word (and an app that has pinned `true` is precisely the app
      // that cannot disable it any other way without a code change).
      {
        const userBuildCache = (
          nextConfig.experimental as { turbopackFileSystemCacheForBuild?: boolean } | undefined
        )?.turbopackFileSystemCacheForBuild;
        const disabled = process.env.ADAPTER_K8S_DISABLE_TURBOPACK_BUILD_CACHE === "1";
        modified.experimental = {
          ...modified.experimental,
          turbopackFileSystemCacheForBuild: disabled ? false : (userBuildCache ?? true),
        };
      }

      // Local build profile: cap workers and memory for constrained environments
      // (e2e tests, local emulation). Set ADAPTER_K8S_BUILD_CPUS to activate.
      const buildCpus = parseInt(process.env.ADAPTER_K8S_BUILD_CPUS ?? "", 10);
      if (buildCpus > 0) {
        modified.experimental = {
          ...modified.experimental,
          cpus: buildCpus,
          memoryBasedWorkersCount: false,
          parallelServerCompiles: false,
          parallelServerBuildTraces: false,
          webpackBuildWorker: false,
        };
      }

      // Server Action origin trust (survey Tier 1 #1 — plans/lessons-from-sibling-adapters.md).
      // Next's Server Action CSRF check compares the request Origin against the host Next
      // believes it serves; behind Envoy + Cloud CDN the pool sees the pod/service host, so
      // browser POSTs from the public hostname 403 in production while passing in emulate.
      // trustHostHeader additionally makes Pages `res.revalidate()` and absolute-URL derivation
      // trust x-forwarded-host (both reference adapters set it; aws adapter.ts:164-197).
      // Unlike aws there is no first-deploy chicken-and-egg: the gateway config already declares
      // the public hostnames. ADAPTER_K8S_DEPLOYMENT_HOST covers hosts in front of the gateway
      // (a CDN domain, a tunnel) without a config edit.
      {
        const allowedOrigins = new Set<string>(
          nextConfig.experimental?.serverActions?.allowedOrigins ?? [],
        );
        // Server Actions compare Origin vs Host, and every provider serves the app on its
        // gateway hosts — so this is provider-independent, not a GKE detail.
        for (const host of providerGatewayHosts(cfg)) {
          const normalized = normalizeDeploymentHost(host.hostname);
          if (normalized) allowedOrigins.add(normalized);
        }
        const envHost = normalizeDeploymentHost(process.env.ADAPTER_K8S_DEPLOYMENT_HOST);
        if (envHost) allowedOrigins.add(envHost);
        const existingServerActions = nextConfig.experimental?.serverActions ?? {};
        // Deliberately NOT experimental.trustHostHeader, though the aws reference adapter sets
        // it: it is baked into the build via define-env.ts, so its blast radius is the whole
        // compiled output. The res.revalidate() invariant it exists for is already satisfied
        // by the pool's requestMeta.revalidate channel, and the full upstream suite passes
        // 3,342/0 without it (2026-07-28). Absent a measured need, a build-wide define stays
        // out; if it is ever reconsidered, land it alone and re-run the full suite.
        modified.experimental = {
          ...modified.experimental,
          ...(allowedOrigins.size > 0
            ? {
                serverActions: {
                  ...existingServerActions,
                  allowedOrigins: [...allowedOrigins],
                },
              }
            : undefined),
        };
      }

      // Register the Valkey-backed incremental cache handler when the cache is enabled. The
      // bundled module (shipped in the adapter's dist) is copied to a build-surviving path and set
      // as `next.config.cacheHandler`. It falls back to Next's file-system cache when VALKEY_URL is
      // absent — so it is inert during `next build` and local runs, and only backs the incremental
      // cache (PPR shells + ISR pages) with Valkey at runtime in the pool, where VALKEY_URL +
      // NEXT_BUILD_ID are injected. Sharing this store is what makes those revalidate cross-replica.
      // No edge-middleware skip anymore: the bundled handler is now edge-COMPILE-safe (every
      // node builtin loads via process.getBuiltinModule — no static specifier for Turbopack
      // to refuse in the Edge Runtime compilation; see resp-client.ts / stream-codec.ts).
      // The skip silently cost edge-middleware apps ALL cross-replica ISR/PPR materialization
      // (Phase-0 measured: sub-shell-generation-middleware wrote ZERO Valkey entries and
      // served MISS forever).
      if (cfg.cache?.enabled && nextConfig.output !== "export") {
        // Respect an application-provided cacheHandler rather than silently overwriting it — the two
        // are mutually exclusive (a custom handler owns the incremental cache, so the adapter's
        // shared store can't also own it). Warn and keep theirs; the V2 `use cache` handler still
        // registers at runtime, but cross-replica ISR/PPR-shell sharing needs the adapter's handler.
        const existingHandler = modified.cacheHandler ?? nextConfig.cacheHandler;
        if (existingHandler) {
          console.warn(
            "[adapter-k8s] cache.enabled but next.config already sets `cacheHandler` — keeping " +
              "yours and skipping the adapter's shared incremental cache. Remove your cacheHandler " +
              "for cross-replica ISR / PPR-shell revalidation, or set cache.enabled=false to silence.",
          );
        } else {
          // N50 (review #29): `if (existsSync(src))` silently skipped registration when the
          // bundle was missing, which dropped cross-replica ISR/PPR-shell revalidation with
          // no log line while build-metadata still advertised the cache. adapterBundlePath
          // throws with the path and the fix.
          const src = adapterBundlePath("cache-handler.cjs");
          const canonicalProject = canonicalBuildPath(projectDir);
          await assertBuildDirectory(canonicalProject, ".k8s-adapter");
          const destDir = path.join(canonicalProject, ".k8s-adapter");
          await mkdir(destDir, { recursive: true });
          const dest = path.join(destDir, "cache-handler.cjs");
          await copyFile(src, dest, constants.COPYFILE_FICLONE);
          // Copied (and checked) through the canonical path, but handed to Next through the
          // project path Next was given. Turbopack roots its filesystem at that path and joins
          // the handler relative to it; a canonical path behind a symlinked alias of a
          // different depth (macOS /tmp -> /private/tmp, a programmatic `build(alias)`) walks
          // above that root and panics. `next build` realpaths its directory first, so this is
          // the same string there. onBuildComplete canonicalizes before comparing, and
          // rebaseHandler probes the lexical and canonical dist dirs, so both spellings resolve.
          modified.cacheHandler = path.join(
            path.resolve(projectDir),
            ".k8s-adapter",
            "cache-handler.cjs",
          );
          // Next keeps a per-process in-memory LRU IN FRONT of any custom cacheHandler
          // (cacheMaxMemorySize, 50MB default). With replicas that layer is incoherent by
          // construction: its tag manifest is process-local, so a `revalidateTag` performed
          // on any OTHER pod — or in an EDGE sandbox even on the SAME pod, which has its own
          // module graph — never invalidates it, and the entry serves as fresh for its whole
          // revalidate window. MEASURED on GKE (2026-07-30): upstream app-static's
          // "revalidate tag correctly with edge route handler" pinned a tagged fetch entry
          // for 360s; the value was in NO Valkey key (39 scanned) — pure memory-layer serve —
          // and the harness's keep-alive connection pinned every iteration to the same pod.
          // The upstream suite only passes the node variant because keep-alive pins it to the
          // pod that healed itself. Zero disables the layer so the shared handler — whose tag
          // logic reads the SHARED manifest — is authoritative on every read. In-VPC Valkey
          // RTT is ~1ms; correctness across replicas is the entire point of the shared cache.
          modified.cacheMaxMemorySize = 0;
          // The handler's bundled Redis client uses only `node:net`/`node:tls` (loaded lazily),
          // which Next externalizes automatically — so there's no third-party package to mark
          // external or stage into the pool container.
        }
      }

      // SAFETY: Next's normalized config type marks `output` required even though the runtime
      // contract treats an absent value as the default server output. Clearing `standalone` is
      // intentional because the adapter owns packaging; every other field retains its input type.
      return modified as typeof nextConfig;
    },

    async onBuildComplete(ctx: BuildCompleteContext) {
      const {
        routing,
        outputs: nextOutputs,
        projectDir: inputProjectDir,
        config: nextConfig,
        buildId: ctxBuildId,
        nextVersion,
      } = ctx;
      // Runtime startup repeats this check as a skew/tamper defense, but an unsupported build
      // must fail before the adapter emits or stages any deployment artifact.
      assertSupportedNextVersion(nextVersion, "Next.js build output");
      // Next reports export HTML as /index or /section/index. Keep the original paths
      // and add the directory URLs so the normal static manifest and resolver can serve them.
      const staticExport = nextConfig.output === "export";
      const basePath = nextConfig.basePath ?? "";
      const exportPaths = staticExport
        ? new Set(nextOutputs.staticFiles.map((file) => file.pathname))
        : undefined;
      const outputs = staticExport
        ? {
            ...nextOutputs,
            staticFiles: nextOutputs.staticFiles.flatMap((file) => {
              const pathname = file.pathname;
              const isIndex =
                pathname === `${basePath}/index` ||
                (nextConfig.trailingSlash && pathname.endsWith("/index"));
              if (!isIndex || !file.filePath.endsWith(".html")) return [file];
              const directory = pathname.slice(0, -"/index".length) || "/";
              if (exportPaths?.has(directory)) return [file];
              return [file, { ...file, pathname: directory }];
            }),
          }
        : nextOutputs;
      const deploymentId = (nextConfig as { deploymentId?: string }).deploymentId;
      // Substitute Next's pinned deploymentId-mode constant with a unique id — see
      // effectiveBuildId. Everything below (resource names, image tags, Valkey namespace,
      // NEXT_BUILD_ID env) flows from this one variable.
      const buildId = effectiveBuildId(ctxBuildId, deploymentId);
      // The finalized build id (Next's default or a custom `generateBuildId()` — commonly
      // a git ref in CI) flows into helm `--set` values, K8s resource names/labels, image
      // tags, and chart YAML. Validate it here, at the source, so an unsafe id fails the
      // build with a clear message instead of injecting into any of those sinks.
      assertSafeBuildId(buildId);
      // …and the tighter Docker-tag charset (see assertDockerTagSafeBuildId): BUILD_ID_RE
      // accepts a leading "." or "-", which `docker build -t` rejects after a full build.
      assertDockerTagSafeBuildId(buildId);

      // Resolve once for the whole artifact. Sharp staging, Docker builds, digest selection,
      // and pod scheduling must all describe the same platform; reading the env independently
      // at deploy time allowed an arm64 image to carry amd64 native bindings.
      const imageTargetPlatform = targetPlatform();
      const projectDir = realpathSync.native(inputProjectDir);
      const repoRoot = realpathSync.native(ctx.repoRoot ?? projectDir);
      await assertBuildDirectory(projectDir, ".k8s-adapter");
      await assertBuildDirectory(projectDir, OUTPUT_DIR());
      await rm(path.join(projectDir, OUTPUT_DIR(), "build-metadata.json"), { force: true });
      await rm(path.join(projectDir, OUTPUT_DIR(), "composition-plan.json"), { force: true });
      await assertBuildDirectory(projectDir, path.join(OUTPUT_DIR(), "debug"));

      const skipStaging = process.env.ADAPTER_K8S_SKIP_STAGING === "1";
      const projectAlias = path.resolve(inputProjectDir);
      const repoAlias = path.resolve(ctx.repoRoot ?? inputProjectDir);
      const normalizeWorkspaceAlias = (absolute: string) => {
        const fromApp = relativeWithin(projectAlias, absolute);
        if (fromApp !== undefined) return path.join(projectDir, fromApp);
        const fromWorkspace = relativeWithin(repoAlias, absolute);
        return fromWorkspace === undefined ? absolute : path.join(repoRoot, fromWorkspace);
      };
      const lexicalDist = normalizeWorkspaceAlias(path.resolve(projectDir, ctx.distDir ?? ".next"));
      const rawLexicalDist = path.resolve(projectAlias, ctx.distDir ?? ".next");
      const distDir = canonicalBuildPath(lexicalDist);
      const buildTree = (source: string, label: string, relocated: string) => {
        const relative = path.relative(projectDir, source);
        if (!escapesContext(path.relative(source, projectDir))) {
          throw new Error(
            `[adapter-k8s] A project-root ${label} would recursively copy the project into its own .k8s-adapter output.`,
          );
        }
        if (!escapesContext(relative)) return relative;
        const fromRoot = path.relative(repoRoot, source);
        if (
          !fromRoot ||
          escapesContext(fromRoot) ||
          escapesContext(path.relative(repoRoot, projectDir))
        ) {
          throw new Error(
            `[adapter-k8s] An upward ${label} must resolve to a separate directory inside the workspace.`,
          );
        }
        return relocated;
      };
      const distDestination = buildTree(distDir, "distDir", ".k8s-adapter/relocated-next-dist");
      const lexicalDistRelative = path.relative(projectDir, lexicalDist);
      const distDirRel = normalizeNextDistDir(
        !escapesContext(path.relative(projectDir, distDir)) && !escapesContext(lexicalDistRelative)
          ? lexicalDistRelative
          : distDestination,
      );
      const upwardDistDir = escapesContext(path.relative(projectDir, distDir));
      const lexicalExport = path.resolve(
        projectDir,
        nextConfig.distDir && nextConfig.distDir !== ".next" ? nextConfig.distDir : "out",
      );
      const exportDir = staticExport ? canonicalBuildPath(lexicalExport) : undefined;
      const exportDirRel =
        exportDir && buildTree(exportDir, "export directory", ".k8s-adapter/relocated-next-export");
      const trees = [
        { source: distDir, lexical: lexicalDist, dest: distDirRel },
        ...(exportDir && exportDirRel
          ? [{ source: exportDir, lexical: lexicalExport, dest: exportDirRel }]
          : []),
      ];
      // Keep lexical names only for artifact and package aliases. All containment
      // checks use native realpaths, including on case-insensitive filesystems.
      const tracedProject = path.relative(repoRoot, projectDir);
      const projectAliasPath = (absolute: string) =>
        relativeWithin(projectDir, absolute) ?? relativeWithin(projectAlias, absolute);
      const mappedFilePath = (source: string): string => {
        const absolute = path.resolve(projectDir, source);
        const canonical = canonicalBuildPath(absolute);
        for (const tree of trees) {
          const relative = relativeWithin(tree.source, canonical);
          if (relative !== undefined) return path.join(tree.dest, relative);
        }
        return path.relative(projectDir, canonical);
      };
      const runtimeFilePath = (source: string): string => {
        const dest = mappedFilePath(source);
        assertStagedWithin(projectDir, path.resolve(projectDir, dest), dest);
        if (hasPrivateRuntimeDestination(dest)) {
          throw new Error(`[adapter-k8s] Refusing to stage a private runtime file: ${dest}`);
        }
        return dest;
      };
      const runtimeAssetPath = (key: string, source: string): string => {
        const absolute = path.resolve(projectDir, source);
        const workspacePath = normalizeWorkspaceAlias(absolute);
        for (const tree of trees) {
          const lexical =
            relativeWithin(tree.lexical, absolute) ??
            relativeWithin(tree.lexical, workspacePath) ??
            relativeWithin(tree.source, workspacePath);
          if (lexical !== undefined) return path.join(tree.dest, lexical);
        }
        const alias = projectAliasPath(absolute) ?? projectAliasPath(workspacePath);
        if (alias !== undefined) return alias;
        const keyInProject = tracedProject && relativeWithin(tracedProject, path.normalize(key));
        if (keyInProject) return keyInProject;
        const dest = mappedFilePath(source);
        return escapesContext(dest) ? assetDestPath(projectDir, key, source) : dest;
      };
      const sourceFilePath = (runtimePath: string): string => {
        for (const tree of trees) {
          const relative = path.relative(tree.dest, runtimePath);
          if (!escapesContext(relative)) return path.resolve(tree.source, relative);
        }
        return path.resolve(projectDir, runtimePath);
      };

      // Staging bookkeeping is module-level (exported for tests) — reset both at the START
      // of the build so a previous run in the same process cannot leak state or failures.
      stagedPaths.clear();
      stagingFailures.length = 0;

      // Config and release name are needed by the collision guard below (and the
      // rest of the build); resolve them before any artifact is touched.
      const configured = await ensureConfig(projectDir);
      const cfg = staticExport
        ? { ...configured, cache: { ...configured.cache, enabled: false } }
        : configured;
      const releaseName = deriveReleaseName(projectDir);

      // Next 16.5 experimental.goRoutes. Refused unless the operator opted in, and decided here
      // — the first point the adapter config is known — before any artifact is staged, minted
      // or pushed.
      const goRoutesEnabled = cfg.experimental?.goRoutes === true;
      assertNoGoRuntimeOutputs(nextOutputs, {
        allowGoRoutes: goRoutesEnabled,
        allowGoProxy: goRoutesEnabled,
      });
      const goRoutes = collectGoRouteOutputs(nextOutputs);
      const goProxy = goProxyOutput(nextOutputs);
      // ADAPTER_K8S_SKIP_STAGING builds only feed local emulation, which runs the executable
      // on this machine: the host's own binary is the right one there.
      if (goRoutes.executable && !skipStaging) {
        await assertGoRoutesExecutableTargetPlatform(
          goRoutes.executable,
          imageTargetPlatform,
          "route",
        );
      }
      if (goProxy && !skipStaging) {
        await assertGoRoutesExecutableTargetPlatform(
          goProxy.filePath,
          imageTargetPlatform,
          "proxy",
        );
      }

      // This build is about to mint secret material under .k8s-adapter/ (the HMAC key and
      // the rendered internal-secret.yaml) — make sure the directory can never be committed
      // even when `init` has not run yet (the GitOps two-PR flow builds first).
      ensureStateDirGitignored(projectDir);

      // Blue/green requires the new and current builds to have DISTINCT sanitized K8s
      // names: resource names, pod labels, and the active-Service selector all derive
      // from `${releaseName}-${poolName}-${buildId}` truncated to 63 chars (59 for the
      // -hpa/-hcp variants). Compare the COMPOSED truncated names — comparing
      // sanitizeK8sName(buildId) alone misses the case where a long release+pool
      // prefix truncates the build id away entirely, making EVERY consecutive deploy
      // collide. The deploy CLI performs the same composed-name check against cluster
      // state; catching it at build time fails before any artifact is emitted.
      // Best-effort read: no state file (first deploy) means no comparison. Only the
      // read/parse sits inside the try — the comparison and its throw are OUTSIDE, so
      // the catch can never swallow the guard's own error (the old shape re-threw by
      // matching a message prefix; a reworded message would have no-op'd the guard).
      let previousBuildId: string | null = null;
      try {
        const statePath = path.join(projectDir, ".k8s-adapter", "state.json");
        if (existsSync(statePath)) {
          const state = readJsonFile(statePath, "deploy state (state.json)");
          if (typeof state.buildId === "string") previousBuildId = state.buildId;
        }
      } catch {
        // Unreadable/corrupt state.json: ignore — the deploy-side check is authoritative.
      }
      if (previousBuildId !== null) {
        const collision = findBuildIdNameCollision(
          releaseName,
          Object.keys(cfg.pools),
          buildId,
          previousBuildId,
        );
        if (collision !== null) {
          throw new Error(
            `[adapter-k8s] build id sanitizes to the same K8s name as the previous build: ` +
              `"${buildId}" and "${previousBuildId}" both produce the ${collision.kind} name ` +
              `"${collision.name}" after sanitization and 63-char truncation (release ` +
              `"${releaseName}") — blue/green resource names, pod labels, and the ` +
              `active-Service selector would collide. Choose a distinct generateBuildId, ` +
              `or shorten the release/pool names so more of the build id survives.`,
          );
        }
      }

      // N62 (review #25, routing-tier handoff). Cross-pool collision WITHIN this build —
      // independent of any previous build, so it must run even on a FIRST deploy (state.json
      // is absent in CI: init gitignores .k8s-adapter/, so the guard below never ran there).
      // A pool named `<otherPool>-<buildId>` makes the other pool's VERSIONED name equal this
      // pool's STABLE name; helm emits both documents silently and last-writer-wins, so the
      // HTTPRoute backendRef can resolve to the wrong pool's pods and the cutover patch flips
      // the wrong object's selector.
      const selfCollision = findEmittedNameCollision(releaseName, Object.keys(cfg.pools), [
        buildId,
      ]);
      if (selfCollision !== null) {
        throw new Error(
          `[adapter-k8s] pool names collide within build "${buildId}": the ` +
            `${selfCollision.kind} "${selfCollision.name}" would be emitted TWICE for ` +
            `release "${releaseName}". A pool named "<otherPool>-${buildId}" produces the ` +
            `same K8s name as pool "<otherPool>"'s versioned object — as does a ` +
            `release+pool prefix long enough to truncate the build id away entirely. Rename ` +
            `or shorten the pools.`,
        );
      }

      // Invalidate any prior build-metadata.json / nonce handoff BEFORE mutating output artifacts
      // so an aborted or partial rebuild can never look reusable to `adapter-k8s emit`.
      await invalidateBuildHandoffAsync(path.join(projectDir, OUTPUT_DIR()));

      // Regenerate the Helm chart from a clean slate. Chart files are named per
      // pool/build; without wiping, a removed pool's Deployment/Service or a
      // stale template from a prior build survives and gets re-applied by the
      // next `helm upgrade`. Only the generated chart dir is cleared — staged
      // build contexts and injected previous-build templates live elsewhere and
      // are managed by their own steps.
      const chartDir = path.join(projectDir, OUTPUT_DIR(), "chart");
      if (existsSync(chartDir)) await rm(chartDir, { recursive: true, force: true });

      // In a monorepo the tracing root (repoRoot) sits above the app dir (projectDir).
      // Traced assets under projectDir are re-based correctly (see assetDestPath), and
      // deps hoisted to repoRoot/node_modules resolve via the upward node_modules walk.
      // Assets that live in a *sibling* workspace package (outside projectDir, e.g.
      // repoRoot/packages/*) are staged at their repoRoot-relative path and may not be
      // reachable by Node's resolution from the app entrypoint — warn so it's not silent.
      if (repoRoot !== projectDir) {
        console.warn(
          `[adapter-k8s] Monorepo detected (repoRoot ${repoRoot} != projectDir ${projectDir}). ` +
            `Traced dependencies in sibling workspace packages may not resolve at runtime; ` +
            `ensure such deps are hoisted or bundled into the app's node_modules.`,
        );
      }

      // Dump raw build context for debugging. P1: it is RAW — Next's `routing` carries the
      // build's preview id (matcher and `fallback: false` route conditions) — so, like every other
      // secret-bearing file the adapter writes, it is owner-only (0600), and it is never part of a
      // chart or an emit bundle.
      const debugDir = path.join(projectDir, OUTPUT_DIR(), "debug");
      await mkdir(debugDir, { recursive: true });
      const debugDumpPath = path.join(debugDir, "build-context.json");
      const debugDumpTmp = `${debugDumpPath}.${process.pid}.tmp`;
      await rm(debugDumpTmp, { force: true });
      await writeFile(
        debugDumpTmp,
        JSON.stringify(
          {
            buildId,
            nextVersion,
            targetPlatform: imageTargetPlatform,
            basePath: nextConfig.basePath,
            i18n: nextConfig.i18n,
            routing,
            outputKeys: Object.keys(outputs),
            outputs: Object.fromEntries(
              Object.entries(outputs).map(([k, v]) => {
                if (Array.isArray(v)) {
                  return [
                    k,
                    v.map((item: any) => ({
                      ...item,
                      // Truncate large fields
                      assets: item.assets
                        ? `[${Object.keys(item.assets).length} assets]`
                        : undefined,
                    })),
                  ];
                }
                if (v && typeof v === "object" && "filePath" in v) {
                  return [
                    k,
                    {
                      ...v,
                      assets: v.assets ? `[${Object.keys(v.assets).length} assets]` : undefined,
                    },
                  ];
                }
                return [k, v];
              }),
            ),
          },
          null,
          2,
        ),
        // A FRESH owner-only file renamed over the old one: rewriting an existing 0644 dump in
        // place would put the credential into a world-readable file before any chmod ran.
        { mode: 0o600, flag: "wx" },
      );
      await rename(debugDumpTmp, debugDumpPath);

      // 1. Classify outputs into pools
      const pools = classifyIntoPools(outputs, cfg, staticExport);

      // 2. Build routing manifest
      const routingManifest = buildRoutingManifest({
        routing,
        outputs,
        pools,
        // NEXT'S OWN build id, not the adapter's effective one: the manifest's buildId is
        // what normalizes `/_next/data/<id>/…` URLs (@next/routing + pool dispatch), and
        // clients build those URLs from the id Next INLINED — under deploymentId mode that
        // is the pinned constant, while `buildId` above is the substituted unique id used
        // for resource names. Mixing them 404s every pages data route.
        buildId: ctxBuildId,
        basePath: nextConfig.basePath ?? "",
        i18n: nextConfig.i18n ?? null,
        trailingSlash: nextConfig.trailingSlash ?? false,
        caseSensitive:
          (nextConfig.experimental as { caseSensitiveRoutes?: boolean } | undefined)
            ?.caseSensitiveRoutes ?? false,
        requestLogging: nextConfig.logging !== false,
        ...(cfg.trustForwardedHost !== undefined
          ? { trustForwardedHost: cfg.trustForwardedHost }
          : {}),
        nextVersion,
        projectDir,
        distDir,
        distDirRelative: distDirRel,
        runtimeFilePath,
      });

      // 3. Build static asset manifest
      const staticManifest = buildStaticManifest(
        outputs,
        projectDir,
        nextConfig.basePath ?? "",
        runtimeFilePath,
        staticExport,
      );

      // The platform probe paths must belong to the PLATFORM. The pool server deliberately
      // declines to shadow an app that owns `/healthz` or `/readyz` (server.ts
      // appOwnsProbePath) so such a route is not silently swallowed — but the consequence at
      // runtime is worse than the shadowing it avoids: the kubelet, the Gateway
      // HealthCheckPolicy and the blue/green cutover gate all read those paths as the pod's
      // verdict. A static 200 at `/readyz` promotes a pod whose instrumentation register()
      // threw (exactly the failure /readyz was introduced to catch, invariant 3), and an
      // authenticated or failing app route at the same path keeps a HEALTHY pod permanently
      // unready so the deploy can never cut over. Neither is something an app author would
      // connect to a route they wrote. So refuse it HERE, at build time, with a message that
      // says what to do — the same "loud build failure over silent surprise" posture as the
      // emitted-name collision guard above and assertCacheKeyClassification.
      assertProbePathsUnowned({
        pathnames: routingManifest.pathnames ?? [],
        staticPathnames: staticManifest.map((a) => a.pathname),
        publicPathnames: collectPublicPathnames(projectDir),
        basePath: nextConfig.basePath ?? "",
      });

      // 4. Generate Helm chart
      // releaseName was derived up top (deriveReleaseName — infrastructure.json with a
      // capped basename fallback); infrastructure.json also carries namespace/registry/
      // project values consumed below.
      const infraPath = infrastructurePath(projectDir);
      // N50 (review, Medium): readJsonFile names the file and the remedy — this was a bare
      // JSON.parse whose SyntaxError reached the operator with only a character offset.
      const infra = (
        existsSync(infraPath) ? readJsonFile(infraPath, "infrastructure.json") : {}
      ) as {
        releaseName?: string;
        namespace?: string;
        containerRegistry?: string;
        projectId?: string;
        region?: string;
      };

      // Phase 2 artifacts (Route Extension) — computed before Helm chart so extensionChain is available
      const celExpression = generateCelExpression({
        outputs,
        dynamicRoutes: routing.dynamicRoutes,
        // request.path at the LB includes the basePath — the CEL must too.
        basePath: nextConfig.basePath ?? "",
        // N40: Next never enumerates `public/` as an adapter output, so the CEL's per-file
        // exclusion loop saw NOTHING to exclude — MEASURED on fixtures/main (whose matcher
        // explicitly carves out cdn-probe.txt and header-priority.txt), the emitted
        // expression was `!(request.path.startsWith('/_next/static/'))`, zero per-file
        // exclusions. `collectPublicPathnames` is the same enumeration the static-asset
        // manifest and the pool's pathname set already use, and it is already imported here.
      });

      const failureModeAllow = determineFailureMode(outputs, cfg.routingService?.failureMode);

      const gkeProvider = gkeConfigOf(cfg);

      // infrastructure.json is operator/CI-managed state, but a tampered or hand-edited
      // value here flows into helm --set, resource names, and chart YAML — validate at
      // the point of consumption and fail the build rather than emit an unsafe chart.
      const namespace = infra.namespace ?? K8S_NAMESPACE;
      try {
        assertSafeNamespace(namespace);
      } catch (err) {
        throw new Error(
          `[adapter-k8s] Unsafe namespace in .k8s-adapter/infrastructure.json: ${(err as Error).message}`,
        );
      }
      const configuredRegistry = infra.containerRegistry ?? process.env.IMAGE_REGISTRY;
      if (configuredRegistry !== undefined) {
        try {
          assertSafeImageRegistry(configuredRegistry);
        } catch (err) {
          throw new Error(
            `[adapter-k8s] Unsafe image registry from ` +
              `${infra.containerRegistry ? "infrastructure.json containerRegistry" : "the IMAGE_REGISTRY env var"}: ` +
              `${(err as Error).message}`,
          );
        }
      }
      const imageRegistry = configuredRegistry ?? "REGISTRY";

      // projectId/region flow into the extension-chain JSON, which the route-ext
      // ConfigMap template re-interpolates into quoted YAML scalars (service,
      // authority) — validate at the source so a tampered infrastructure.json
      // fails the build instead of injecting into the chart downstream.
      if (infra.projectId !== undefined) {
        try {
          assertSafeProjectId(infra.projectId);
        } catch (err) {
          throw new Error(
            `[adapter-k8s] Unsafe projectId in .k8s-adapter/infrastructure.json: ${(err as Error).message}`,
          );
        }
      }
      if (infra.region !== undefined) {
        try {
          assertSafeRegion(infra.region);
        } catch (err) {
          throw new Error(
            `[adapter-k8s] Unsafe region in .k8s-adapter/infrastructure.json: ${(err as Error).message}`,
          );
        }
      }

      const defaultPoolCandidate =
        [...pools.entries()].find(([, pool]) => !isGoOnlyPool(pool))?.[0] ?? [...pools.keys()][0]!;
      const configuredDefaultPool = cfg.defaultPool ?? defaultPoolCandidate;
      const resolvedTarget = resolveConfiguredTarget(cfg);
      const compiledTarget =
        resolvedTarget.source === "target"
          ? compileTarget(resolvedTarget.definition, {
              releaseName,
              namespace,
              buildId,
              imageRegistry,
              pools: [...pools.keys()],
              defaultPool: configuredDefaultPool,
              failurePolicy: failureModeAllow ? "open" : "closed",
              cache: !cfg.cache?.enabled
                ? "none"
                : cfg.cache.url || cfg.cache.existingSecret
                  ? "external"
                  : {
                      kind: "managed",
                      ...(cfg.cache.memorystore?.region
                        ? { region: cfg.cache.memorystore.region }
                        : {}),
                      sizeGb: cfg.cache.memorystore?.sizeGb ?? 1,
                      tier: cfg.cache.memorystore?.tier ?? "BASIC",
                      auth: cfg.cache.memorystore?.auth ?? true,
                    },
              infrastructure: {
                ...(infra.projectId ? { projectId: infra.projectId } : {}),
                ...(infra.region ? { region: infra.region } : {}),
              },
            })
          : undefined;

      // The GXLB traffic extension can only be described (and registered) once init has
      // written projectId + region: the chain's `service` field is
      // `projects/<projectId>/global/backendServices/<release>-routing-service`, and the
      // update Job needs the region. N50 (review, Medium): this used to render
      // `projectId: infra.projectId ?? ""` — producing `projects//global/backendServices/…`
      // — while helm.ts silently omitted the registration Job for the same missing values,
      // so the chart installed the ext_proc tier and NOTHING ever attached it to the load
      // balancer (the edge kept the previous build's chain) with a green deploy. Emit the
      // chain only when it can actually be registered, and say so loudly when it cannot.
      const routingRegistration = compiledTarget?.plan.operations.routing.registration;
      const needsGkeRegistration = compiledTarget
        ? routingRegistration?.kind === "gcp-traffic-extension-v1"
        : Boolean(gkeProvider);
      const registrationProjectId =
        routingRegistration?.kind === "gcp-traffic-extension-v1"
          ? routingRegistration.projectId
          : infra.projectId;
      const canRegisterExtension = needsGkeRegistration && !!registrationProjectId;
      const extensionChain = canRegisterExtension
        ? generateExtensionChain({
            celExpression,
            releaseName,
            namespace,
            projectId: registrationProjectId!,
            // Only the defaults reserve transport headroom. Preserve operator-selected
            // callout timeouts and the existing derivation for explicit handler budgets.
            timeout: gkeProvider?.serviceExtensions?.routeExtension?.timeout
              ? `${gkeProvider.serviceExtensions.routeExtension.timeout}s`
              : cfg.routingService?.requestTimeoutMs === undefined
                ? "5s" // Leave transport time beyond the default 4000ms handler budget.
                : `${Math.max(1, Math.ceil(cfg.routingService.requestTimeoutMs / 1000))}s`,
            failureModeAllow,
          })
        : undefined;
      if (needsGkeRegistration && !canRegisterExtension) {
        console.warn(
          `[adapter-k8s] .k8s-adapter/infrastructure.json has no projectId — emitting a chart ` +
            `WITHOUT the ext_proc routing tier and without the GXLB ` +
            `traffic-extension registration. Middleware/rewrites/redirects will run in the ` +
            `pools (the fail-safe path), not at the edge. Run \`npx adapter-k8s init\` to ` +
            `provision infrastructure and regenerate infrastructure.json before deploying.`,
        );
      }

      const hasRoutingService = compiledTarget
        ? compiledTarget.routingTier.enabled
        : resolveProvider(cfg).extProcStrategy === "envoy-gateway"
          ? true
          : Boolean(extensionChain);
      const { goOnlyPools, fallbackNodePool } = resolveGoOnlyPools(pools, {
        goRoutesEnabled,
        sharedImage: cfg.containerStrategy === "shared-image",
        hasRoutingService,
      });
      const nodePoolNames = [...pools.keys()].filter((poolName) => !goOnlyPools.has(poolName));

      const helmFiles = generateHelmChart({
        pools,
        buildId,
        nextVersion,
        targetPlatform: imageTargetPlatform,
        config: cfg,
        imageRegistry,
        routingManifest,
        releaseName,
        ...(extensionChain ? { extensionChainJson: extensionChain } : {}),
        routingFailOpen: failureModeAllow,
        infrastructure: {
          ...(infra.projectId ? { projectId: infra.projectId } : {}),
          ...(infra.region ? { region: infra.region } : {}),
        },
        // Deterministic per build (see deriveInternalSecret) — a re-emit of the same build
        // must produce the same chart, and must not rotate the secret out from under the
        // pods that are currently serving.
        internalSecret: await deriveInternalSecret(projectDir, releaseName, buildId, namespace),
        ...(deploymentId !== undefined ? { deploymentId } : {}),
        ...(compiledTarget ? { compiledTarget } : {}),
        projectDir,
        goOnlyPools,
        // N72: no `imageDigests` here, deliberately. `next build` runs BEFORE `docker
        // build`/`docker push`, so no digest exists at this point; passing an empty/invented
        // map would only look like the pinning is in place. Until the deploy step resolves
        // digests after push (see generateHelmChart's `imageDigests` doc), the emitted
        // Deployments reference the mutable build-id tag with `imagePullPolicy: Always`,
        // which is the mitigation for a retag.
      });

      if (cfg.retention?.enabled) {
        const referencesPath = path.join(distDir, "server/server-reference-manifest.json");
        const references = existsSync(referencesPath)
          ? JSON.parse(readFileSync(referencesPath, "utf8"))
          : {};
        const inventory = {
          buildId,
          deploymentId: deploymentId ?? "",
          defaultPool: configuredDefaultPool,
          pools: [...pools.keys()],
          gracePeriodSeconds: cfg.retention.gracePeriodSeconds ?? 300,
          responseHeadTimeoutMs: Math.max(
            60_000,
            ...Object.values(routingManifest.poolResponseHeadTimeouts ?? {}),
          ),
          assets: staticManifest
            .filter((a) => !a.prerender && a.pathname.includes("/_next/static/immutable/"))
            .map((a) => a.pathname),
          actions: [
            ...new Set([
              ...Object.keys(references.node ?? {}),
              ...Object.keys(references.edge ?? {}),
            ]),
          ],
        };
        helmFiles["templates/retained-build-inventory.yaml"] = renderRetentionInventory(
          releaseName,
          inventory,
          await deriveInternalSecret(projectDir, releaseName, buildId, namespace),
        );
        await writeOutputFile(
          projectDir,
          "retained-build-inventory.json",
          JSON.stringify(inventory),
        );
      }

      if (compiledTarget) {
        await writeOutputFile(
          projectDir,
          "composition-plan.json",
          JSON.stringify(compiledTarget.plan, null, 2),
        );
      }

      for (const [filePath, content] of Object.entries(helmFiles)) {
        // Secret-bearing templates land on disk mode 0600 — they hold the internal
        // dispatch secret / Valkey AUTH and must not be group/world-readable.
        await writeOutputFile(
          projectDir,
          `chart/${filePath}`,
          content,
          OUTPUT_DIR(),
          SECRET_CHART_FILES.has(filePath) ? 0o600 : undefined,
        );
      }

      // 5. Build Stage Area & Dockerfiles
      // Skip staging when running in e2e/emulate mode — the pool server reads
      // directly from the dist dir and staging doubles inode usage needlessly.

      // applyDefaults (config.ts) guarantees this; the local keeps the branch below and the
      // emitted build-metadata in agreement instead of re-defaulting in two places.
      const containerStrategy = cfg.containerStrategy ?? "traced-assets";
      let poolImageLayout: PoolImageLayout | undefined;
      let sharedInstallSharpVersion: string | undefined;
      let poolBaseInstallSharpVersion: string | undefined;
      const poolInstallSharpVersions = new Map<string, string | undefined>();
      let prunedSharpPackages = 0;
      let prunedSharpBytes = 0;
      let prunedNextFiles = 0;
      let prunedNextBytes = 0;
      let prunedServerSourceMapFiles = 0;
      let prunedServerSourceMapBytes = 0;
      const keepRuntimeSourceMaps = process.env.ADAPTER_K8S_KEEP_RUNTIME_SOURCE_MAPS === "1";
      const pruneSharpContext = async (context: string): Promise<void> => {
        const pruned = await pruneForeignSharpPackages(context, imageTargetPlatform);
        prunedSharpPackages += pruned.packages;
        prunedSharpBytes += pruned.bytes;
      };

      // N50 (review #33): every staging site is guarded by `existsSync`, which is correct for
      // the individually-optional subtrees (`server/chunks`, `node_modules`) but turned a
      // WRONG dist path into a silent no-op — the image then contained no handlers at all.
      // Assert the dist dir itself once, where the message can name it.
      if (!skipStaging && !existsSync(distDir)) {
        throw new Error(
          `[adapter-k8s] Build output directory not found: ${distDir}. The adapter stages the ` +
            `pool images from it, so an image built now would contain no route handlers. ` +
            `(distDir comes from ctx.distDir — next.config \`distDir\`.)`,
        );
      }

      // Whether Next is actually configured to use the adapter's Valkey INCREMENTAL cache
      // handler for this build. ctx.config is the loaded next.config WITH modifyConfig
      // applied, so this is the authoritative answer — it accounts for the edge-middleware
      // skip, an app-provided cacheHandler, and the case where modifyConfig never ran.
      // Staging follows it exactly: staging a handler Next does not reference is dead weight,
      // NOT staging one it does reference is a module-not-found crash loop on startup.
      const adapterCacheHandlerPath = path.join(projectDir, ".k8s-adapter", "cache-handler.cjs");
      const incrementalCacheHandler =
        !!nextConfig.cacheHandler &&
        canonicalBuildPath(nextConfig.cacheHandler) === adapterCacheHandlerPath;
      // N50 (review #34): when the shared incremental handler is skipped while the cache is
      // enabled, say so — this used to be entirely silent, so ISR/PPR-shell revalidation
      // quietly became per-replica. build-metadata records it too (incrementalCacheHandler).
      if (cfg.cache?.enabled && !incrementalCacheHandler) {
        const mwRuntime = outputs.middleware?.runtime;
        console.warn(
          `[adapter-k8s] cache.enabled but the shared INCREMENTAL cache handler is NOT ` +
            `registered for this build` +
            (mwRuntime === "edge"
              ? ` (the app has EDGE middleware: a node:net/node:tls client cannot be bundled ` +
                `into the edge runtime)`
              : "") +
            `. ISR and PPR-shell revalidation will be per-replica, not cross-replica. ` +
            `\`use cache\` entries are unaffected (the V2 handler registers at runtime and ` +
            `still shares the Valkey store). Switch middleware to \`export const runtime = ` +
            `"nodejs"\` (or use proxy.ts) for cross-replica ISR.`,
        );
      }
      // N50 (review #34): the pre-build filename heuristic and the build's own answer must
      // agree, or the config we emitted describes a different app than the one that was
      // built. Report a disagreement rather than letting it be invisible.
      if (
        cfg.cache?.enabled &&
        outputs.middleware &&
        outputs.middleware.runtime !== "edge" &&
        !incrementalCacheHandler &&
        !(nextConfig as { cacheHandler?: string }).cacheHandler
      ) {
        console.warn(
          `[adapter-k8s] middleware built for the "${outputs.middleware.runtime}" runtime, but ` +
            `the incremental cache handler was skipped at config time — the middleware source ` +
            `does not declare \`export const runtime = "nodejs"\` where this adapter can see ` +
            `it. Declare it explicitly (or rename to proxy.ts) to get cross-replica ISR.`,
        );
      }

      // NOTE: `.env` / `.env.production` are deliberately NOT staged into any
      // Docker build context. They can hold secrets (DB URLs, non-NEXT_PUBLIC
      // API keys) and would otherwise be baked into pushed image layers. Env is
      // supplied to running containers via Kubernetes (ConfigMap/Secret +
      // envFrom); the runtime reads it from process.env. Each build context
      // also gets a `.dockerignore` (below) so a stray `COPY . .` can't pick
      // one up. Local emulate is unaffected: it runs the servers with
      // cwd=projectDir, so loadEnvConfig reads the real project `.env` directly.

      const poolOwnsGoRoute = (pool: PoolDefinition): boolean =>
        pool.outputs.some((output) => (output as { runtime?: unknown }).runtime === "go");
      // The staging loops below already copy every output's `filePath` and traced assets. For
      // a Go output those are the shared executable and its traced files, so they land in
      // exactly the pools that own a Go route. What a plain file copy does not promise is the mode:
      // the pool can only spawn the binary if it is executable for the image's non-root user,
      // whatever umask or checkout produced the build tree. Fail the build if it is not there:
      // a pool image without it would pass every other check and 503 its Go routes forever.
      const sealGoRoutesExecutable = async (contextDir: string, poolName: string) => {
        if (!goRoutes.executable) return;
        const staged = path.join(projectDir, contextDir, runtimeFilePath(goRoutes.executable));
        try {
          await chmod(staged, 0o755);
        } catch (error) {
          throw new Error(
            `[adapter-k8s] The Go route executable was not staged for pool "${poolName}" ` +
              `(${staged}): ${(error as Error).message}`,
          );
        }
      };

      // ONE pool-manifest shape for all three branches. N50 (review, Medium): the
      // SKIP_STAGING branch built a different one (`o.id ?? o.pathname`, `runtime ?? "nodejs"`,
      // and no `filter(o => !!o.filePath)`), so `path.relative(projectDir, undefined)` threw a
      // bare TypeError for any pool output without a filePath — a case the other two branches
      // defend against — and local emulation validated a manifest shape production never sees.
      const poolManifestJson = (poolName: string, pool: PoolDefinition): string =>
        JSON.stringify(
          {
            buildId,
            poolName,
            // Only for a pool that owns a Go route: the pool server / go-front spawns this path
            // and refuses to boot if its manifest lists Go outputs without it.
            ...(goRoutes.executable && poolOwnsGoRoute(pool)
              ? { goRoutesExecutable: runtimeFilePath(goRoutes.executable) }
              : {}),
            // Go-only distroless pools forward untrusted / non-Go traffic to this sibling Node
            // pool's per-build Service (`${releaseName}-${fallbackPool}-${buildId}:3000`).
            ...(goOnlyPools.has(poolName) && fallbackNodePool
              ? { fallbackPool: fallbackNodePool }
              : {}),
            outputs: Object.fromEntries(
              pool.outputs
                .filter((o) => !!o.filePath)
                .map((o) => {
                  const cacheOwner = appOutputCacheOwner(o);
                  return [
                    o.pathname,
                    {
                      id: o.id,
                      filePath: runtimeFilePath(o.filePath),
                      pathname: o.pathname,
                      type: o.type,
                      runtime:
                        "runtime" in o && typeof o.runtime === "string" ? o.runtime : undefined,
                      ...(cacheOwner ? { cacheOwner } : {}),
                    },
                  ];
                }),
            ),
          },
          null,
          2,
        );

      // Stage an output's traced assets AND its wasmAssets. N50 (review #31): Next emits
      // WASM for edge functions in a SEPARATE field (`output.wasmAssets`, build-complete.ts)
      // and staging only ever read `assets`/`outputs`. Because ext_proc fails CLOSED whenever
      // the app has middleware, an edge middleware bundle that cannot load its WASM is a 500
      // on every request — so the omission is an outage, not a degradation.
      const stageOutputAssets = async (
        output: { assets?: unknown; outputs?: unknown; wasmAssets?: unknown },
        poolName: string,
        isShared: boolean,
      ) => {
        const groups = [
          output.assets ?? (output as { outputs?: unknown }).outputs,
          output.wasmAssets,
        ];
        for (const group of groups) {
          if (!group || typeof group !== "object") continue;
          for (const [relAsset, tracedSource] of Object.entries(group as Record<string, unknown>)) {
            if (typeof tracedSource !== "string" || hasPrivateSegments(relAsset)) continue;
            const absAsset = path.resolve(projectDir, tracedSource);
            if (!allowRuntimeSource(absAsset, repoRoot, projectDir)) continue;
            const relDest = runtimeAssetPath(relAsset, absAsset);
            if (isReservedContextDest(relDest)) continue;
            await stageFile(projectDir, absAsset, relDest, poolName, isShared, undefined, repoRoot);
          }
        }
      };

      // Files EVERY emitted app image needs, whatever the container strategy. N50
      // (review #30): the shared-image branch omitted all of these while writing a
      // static-assets.json into the same context that references every public file by
      // `public/<name>` — so every public asset 404'd from a shared image, and the
      // `@next/routing` / sharp gaps were the same crash-at-runtime shapes the traced-assets
      // branch already guarded against.
      const stageCommonRuntimeFiles = async (poolName: string, isShared: boolean) => {
        // @next/routing (the pool server's local route resolution — the fail-safe path).
        // Resolve adapter-first (it is the adapter's own dependency); a silent skip ships an
        // image that crashes with "Cannot find module '@next/routing'".
        const nextRoutingDir = resolveDepDir("@next/routing", projectDir);
        if (!nextRoutingDir || !existsSync(nextRoutingDir)) {
          throw new Error(
            `[adapter-k8s] Could not resolve @next/routing from ${projectDir}. It is required ` +
              `at runtime by the pool server. Ensure @next/routing is installed and resolvable ` +
              `from your app (it is a dependency of @next-community/adapter-k8s).`,
          );
        }
        await stageFile(
          projectDir,
          nextRoutingDir,
          "node_modules/@next/routing",
          poolName,
          isShared,
          undefined,
          repoRoot,
        );

        // The registered incremental cache handler. Next resolves `next.config.cacheHandler`
        // at runtime relative to the app root, so the image must carry it at the same
        // project-relative path or the pool crashes with module-not-found on startup.
        if (incrementalCacheHandler) {
          if (!existsSync(adapterCacheHandlerPath)) {
            throw new Error(
              `[adapter-k8s] next.config.cacheHandler points at ${adapterCacheHandlerPath}, ` +
                `which does not exist — the emitted image would crash on startup with ` +
                `"Cannot find module". Re-run the build (the adapter writes it in ` +
                `modifyConfig) and do not delete .k8s-adapter/ mid-build.`,
            );
          }
          await stageFile(
            projectDir,
            adapterCacheHandlerPath,
            ".k8s-adapter/cache-handler.cjs",
            poolName,
            isShared,
            undefined,
            repoRoot,
          );
        }

        // next's declared runtime dependencies (see stageNextRuntimeDependencies) — the ones
        // Next resolves rather than bundles. Without them pools CrashLoop on edge middleware
        // and on the Pages Router server runtime.
        await stageNextRuntimeDependencies(projectDir, poolName, isShared, undefined, {
          workspaceRoot: repoRoot,
        });

        // sharp's native target-platform packages (see stageSharpRuntimePackages) — the
        // externalized JS package requires its matching platform binding at runtime.
        return stageSharpRuntimePackages(
          projectDir,
          poolName,
          resolveSharpDepDir,
          isShared,
          imageTargetPlatform,
          repoRoot,
        );
      };

      // Next 16.3.8+ / 16.5 route-cache key helper shared with pool-server/index.ts (absent on
      // earlier releases, where blocking fallback shells live under `server/app/`).
      const buildRouteCacheKey = resolveRouteCacheKey(projectDir);
      const blockingFallbacks = blockingFallbackShellFiles(outputs, distDirRel, {
        basePath: nextConfig.basePath ?? "",
        ...(routingManifest.routeGraph.rsc ? { rscConfig: routingManifest.routeGraph.rsc } : {}),
        ...(buildRouteCacheKey
          ? {
              routeCacheKey: buildRouteCacheKey as (
                pathname: string,
                owner: { kind: string; sourceRoute: string },
              ) => string,
            }
          : {}),
      });

      // Build-emitted static files and prerenders are route-independent content. They must be
      // visible in every pool because a public/static pathname can arrive at any route owner,
      // but copying a large corpus into every pool only to hash it back into the shared OCI base
      // makes staging scale as `static files × pools`. Defer these files until the image-layout
      // decision is known: compatible multi-pool builds stage them directly into the shared
      // content layer once; standalone layouts retain the historical per-pool copies.
      const stageStaticRuntimeFiles = async (
        poolName: string,
        stageDirOverride?: string,
        includeFilePath?: (filePath: string) => boolean,
      ): Promise<void> => {
        for (const asset of staticManifest) {
          // A caller whose context already holds part of the corpus filters those entries out.
          // stageFile does not dedupe against a bulk `cp`: stagedPaths only records its own
          // copies, and its exists-check skips a destination only when the realpaths MATCH, so an
          // already-present copy is overwritten rather than left alone.
          if (includeFilePath && !includeFilePath(asset.filePath)) continue;
          const absPath = sourceFilePath(asset.filePath);
          await stageFile(
            projectDir,
            absPath,
            asset.filePath,
            poolName,
            false,
            stageDirOverride,
            repoRoot,
          );
          // Runtime sibling files the manifest doesn't carry (`.meta`, plus blocking template
          // `.html` + `.meta` — see prerenderSiblingFiles). stageFile skips missing sources, so a
          // prerender without one costs nothing.
          for (const sibling of prerenderSiblingFiles(asset, routingManifest.routeGraph.rsc)) {
            await stageFile(
              projectDir,
              sourceFilePath(sibling),
              sibling,
              poolName,
              false,
              stageDirOverride,
              repoRoot,
            );
          }
        }
        for (const fallbackFile of blockingFallbacks) {
          if (includeFilePath && !includeFilePath(fallbackFile)) continue;
          await stageFile(
            projectDir,
            sourceFilePath(fallbackFile),
            fallbackFile,
            poolName,
            false,
            stageDirOverride,
            repoRoot,
          );
        }
      };

      const requiredFile = REQUIRED_SERVER_FILES;
      let relocatedConfig: string | undefined;
      let localRelocatedConfig: string | undefined;
      const relocatedHandlers = new Map<string, string>();
      const requiredSource = path.join(distDir, requiredFile);
      const hasRequiredServerFiles = existsSync(requiredSource);
      if (hasRequiredServerFiles) {
        const manifest = readJsonFile(requiredSource, requiredFile) as {
          config: {
            distDir: string;
            cacheHandler?: string;
            cacheHandlers?: Record<string, string>;
          };
        };
        const rebaseHandler = (handler: string, local: boolean) => {
          // Next serializes these paths relative to the distDir it was given.
          const candidate = [rawLexicalDist, lexicalDist, distDir]
            .map((directory) => path.resolve(directory, handler))
            .find(existsSync);
          if (candidate === undefined) {
            throw new Error(
              `[adapter-k8s] Cache handler "${handler}" does not exist when resolved from the Next.js dist directory.`,
            );
          }
          const source = canonicalBuildPath(candidate);
          const repoPath = relativeWithin(repoRoot, source);
          if (repoPath === undefined) {
            throw new Error(
              `[adapter-k8s] Cache handler "${handler}" resolves outside the workspace rooted at ${repoRoot}. Move the handler inside that workspace.`,
            );
          }
          if (local) return path.relative(path.join(projectDir, distDirRel), source);
          const destination = runtimeAssetPath(repoPath, source);
          assertStagedWithin(projectDir, path.resolve(projectDir, destination), destination);
          relocatedHandlers.set(destination, source);
          return path.relative(distDirRel, destination);
        };
        const serialize = (local: boolean) =>
          JSON.stringify({
            ...manifest,
            config: {
              ...manifest.config,
              distDir: distDirRel,
              cacheHandler: manifest.config.cacheHandler
                ? rebaseHandler(manifest.config.cacheHandler, local)
                : manifest.config.cacheHandler,
              cacheHandlers: Object.fromEntries(
                Object.entries(manifest.config.cacheHandlers ?? {})
                  .filter(([, handler]) => typeof handler === "string" && handler.length > 0)
                  .map(([key, handler]) => [key, rebaseHandler(handler, local)]),
              ),
            },
          });
        relocatedConfig = serialize(false);
        if (upwardDistDir) localRelocatedConfig = serialize(true);
      }
      const stageRequiredServerFiles = async (context: string) => {
        if (relocatedConfig !== undefined && (context !== "." || upwardDistDir)) {
          if (context !== ".") {
            for (const [destination, source] of relocatedHandlers) {
              await stageFile(
                projectDir,
                source,
                destination,
                "cache-handler",
                false,
                path.join(projectDir, context),
                repoRoot,
              );
            }
          }
          await writeOutputFile(
            projectDir,
            path.join(distDirRel, requiredFile),
            context === "." ? localRelocatedConfig! : relocatedConfig,
            context,
          );
        }
      };

      for (const tree of trees) {
        if (!escapesContext(path.relative(projectDir, tree.source)) || !existsSync(tree.source))
          continue;
        const localDir = path.join(projectDir, tree.dest);
        assertStagedWithin(projectDir, localDir, tree.dest);
        await rm(localDir, { recursive: true, force: true });
        const cacheDir = path.join(tree.source, "cache");
        const fetchCacheDir = path.join(cacheDir, "fetch-cache");
        const externals = path.join(tree.source, "node_modules");
        const include = runtimeCopyFilter(tree.source, repoRoot, projectDir);
        await cp(tree.source, localDir, {
          recursive: true,
          mode: constants.COPYFILE_FICLONE,
          filter: (source) =>
            include(source) &&
            (tree.source !== distDir ||
              (source !== externals &&
                (!source.startsWith(cacheDir + path.sep) ||
                  source === fetchCacheDir ||
                  source.startsWith(fetchCacheDir + path.sep)))),
        });
        if (tree.source === distDir) {
          // Local runs keep externals linked to their original dependency tree.
          await resolveAndCopyExternals(
            externals,
            path.join(localDir, "node_modules"),
            repoRoot,
            projectDir,
            "preserve-links",
          );
        }
      }
      await stageRequiredServerFiles(".");

      if (skipStaging) {
        // Only write pool manifests — skip Docker context staging (saves thousands of inodes)
        for (const [poolName, pool] of pools) {
          await writeOutputFile(
            projectDir,
            `pool-manifest-${poolName}.json`,
            poolManifestJson(poolName, pool),
          );
        }
      } else if (containerStrategy === "shared-image") {
        const sharedStageDir = "shared-context";
        const absSharedStageDir = path.join(OUTPUT_DIR(), sharedStageDir);

        // Wipe the context first — see the N50 note in the traced-assets branch: `cp` MERGES,
        // so without this a file deleted from the source keeps shipping inside the image.
        await rm(path.join(projectDir, absSharedStageDir), { recursive: true, force: true });

        // Stage everything for shared image. `<distDir>/cache` is excluded from the dist
        // copy: the build caches (webpack/turbopack, images) are pure layer bloat. The
        // `cache/fetch-cache` subtree is NOT bloat — it is `next start`'s warm-start
        // content and the FETCH seed layer reads it (build-seed-index.ts fetchCacheSeed);
        // without it a post-revalidateTag FETCH read is a MISS, patch-fetch re-fetches
        // under the prerender's abort signal, and the cache-components background
        // revalidation dies under load (rdc stale-forever, traced 2026-08-04). It is
        // staged separately below at `.k8s-adapter/fetch-cache-seed` because the pod
        // mounts a writable emptyDir over `/app/.next/cache` that would shadow it at its
        // runtime location; the pool server restores it at boot
        // (pool-server/fetch-cache-seed.ts).
        const distCacheDir = path.join(distDir, "cache");
        const includeDistFile = runtimeCopyFilter(distDir, repoRoot, projectDir);
        await cp(distDir, path.join(projectDir, absSharedStageDir, distDirRel), {
          recursive: true,
          dereference: true,
          mode: constants.COPYFILE_FICLONE,
          filter: (src) =>
            includeDistFile(src) &&
            src !== path.join(distDir, "node_modules") &&
            src !== distCacheDir &&
            !src.startsWith(distCacheDir + path.sep),
        });
        const sharedFetchCacheDir = path.join(distCacheDir, "fetch-cache");
        if (existsSync(sharedFetchCacheDir)) {
          await cp(
            sharedFetchCacheDir,
            path.join(projectDir, absSharedStageDir, ".k8s-adapter", "fetch-cache-seed"),
            {
              recursive: true,
              dereference: true,
              mode: constants.COPYFILE_FICLONE,
              filter: runtimeCopyFilter(sharedFetchCacheDir, repoRoot, projectDir),
            },
          );
        }
        const projectModules = path.join(projectDir, "node_modules");
        if (repoRoot === projectDir && existsSync(projectModules)) {
          await resolveAndCopyExternals(
            projectModules,
            path.join(projectDir, absSharedStageDir, "node_modules"),
            repoRoot,
            projectDir,
            "installed-dependencies",
          );
        } else {
          // Workspace node_modules can link back to the app or to other deployable apps.
          // Copy only traced files and resolve Next from the app's actual install.
          for (const pool of pools.values()) {
            for (const output of pool.outputs) await stageOutputAssets(output, "shared", true);
          }
          if (outputs.middleware) await stageOutputAssets(outputs.middleware, "shared", true);
          const nextDir = resolveDepDir("next", projectDir, "app");
          if (!nextDir) throw new Error(`[adapter-k8s] Could not resolve Next from ${projectDir}.`);
          await stageFile(
            projectDir,
            nextDir,
            "node_modules/next",
            "shared",
            true,
            undefined,
            repoRoot,
          );
        }
        const sharedEntrypoints = [...pools.values()].flatMap((pool) => pool.outputs);
        if (outputs.middleware?.filePath) {
          const filePath = outputs.middleware.filePath;
          await stageFile(
            projectDir,
            filePath,
            runtimeFilePath(filePath),
            "shared",
            true,
            undefined,
            repoRoot,
          );
          if (goProxy) {
            await markStagedGoProxyExecutable(
              path.join(projectDir, OUTPUT_DIR(), "shared-context", runtimeFilePath(filePath)),
            );
          }
        }
        for (const output of sharedEntrypoints) {
          if (!output.filePath) continue;
          const destination = runtimeFilePath(output.filePath);
          if (!existsSync(path.join(projectDir, absSharedStageDir, destination))) {
            await stageFile(
              projectDir,
              output.filePath,
              destination,
              "shared",
              true,
              undefined,
              repoRoot,
            );
          }
        }
        if ([...pools.values()].some(poolOwnsGoRoute)) {
          await sealGoRoutesExecutable(absSharedStageDir, "shared");
        }
        const sharedExternals = path.join(distDir, "node_modules");
        await resolveAndCopyExternals(
          sharedExternals,
          path.join(projectDir, absSharedStageDir, distDirRel, "node_modules"),
          repoRoot,
          projectDir,
        );
        await stageExternalsDependencies(
          projectDir,
          sharedExternals,
          "shared",
          true,
          undefined,
          repoRoot,
        );
        await stageRequiredServerFiles(absSharedStageDir);
        // The app's package.json, with `type` forced to commonjs. The image executes only
        // BUILD OUTPUT (`<dist>/server/**/*.js`, which Turbopack emits as CJS) plus
        // pool-server.cjs — under a `"type": "module"` package.json Node would load those
        // `.js` files as ESM and the pool could not require a single handler. The
        // traced-assets context has always pinned `{"type":"commonjs"}` for exactly this
        // reason (N50, review #30: shared-image copied the app's file verbatim instead).
        const appPkgPath = path.join(projectDir, "package.json");
        const appPkg = existsSync(appPkgPath) ? readJsonFile(appPkgPath, "package.json") : {};
        await writeOutputFile(
          projectDir,
          "package.json",
          JSON.stringify({ ...appPkg, type: "commonjs" }, null, 2),
          absSharedStageDir,
        );

        const sharpStaging = await stageCommonRuntimeFiles("shared", true);
        // Only the entries the wholesale distDir `cp` above did NOT place. That copy already put
        // every distDir-resident manifest entry — `static/**`, and each prerender's `.html` /
        // `.segments` / `.meta` — at exactly the destination stageFile computes, and stageFile
        // overwrites a non-identical destination instead of skipping it, so staging them again
        // copies the whole corpus twice. On the 94k-route builds this staging exists to make
        // cheap, that is the hot path. `public/` (never inside distDir) and any out-of-dist entry
        // still need staging; `<distDir>/cache` is excluded from the cp, so anything under it
        // stays eligible here.
        const distDirStagedPrefix = distDirRel + path.sep;
        const distCacheStagedPrefix = path.join(distDirRel, "cache") + path.sep;
        await stageStaticRuntimeFiles(
          "shared",
          path.join(projectDir, absSharedStageDir),
          (filePath) => {
            const normalized = path.normalize(filePath);
            if (!normalized.startsWith(distDirStagedPrefix)) return true;
            return normalized.startsWith(distCacheStagedPrefix);
          },
        );
        await pruneSharpContext(path.join(projectDir, absSharedStageDir));

        // Keep .env secrets out of the shared image (built from this context).
        await writeOutputFile(
          projectDir,
          ".dockerignore",
          generateDockerignore(),
          absSharedStageDir,
        );

        await writeOutputFile(
          projectDir,
          "pool-server.cjs",
          readAdapterBundle("pool-server.cjs"),
          absSharedStageDir,
        );
        if (cfg.retention?.enabled) {
          await writeOutputFile(
            projectDir,
            "retention-cleanup.cjs",
            readAdapterBundle("retention-cleanup.cjs"),
            absSharedStageDir,
          );
        }

        await writeOutputFile(
          projectDir,
          "config/routing-manifest.json",
          JSON.stringify(routingManifest, null, 2),
          absSharedStageDir,
        );
        await writeOutputFile(
          projectDir,
          "config/static-assets.json",
          JSON.stringify(staticManifest, null, 2),
          absSharedStageDir,
        );
        if (cfg.middleCache?.enabled) {
          await writeOutputFile(
            projectDir,
            "config/middle-cache.go",
            readAdapterBundle("middle-cache.go"),
            absSharedStageDir,
          );
        }

        for (const [poolName, pool] of pools) {
          await writeOutputFile(
            projectDir,
            `config/pool-manifest-${poolName}.json`,
            poolManifestJson(poolName, pool),
            absSharedStageDir,
          );
        }

        if (!sharpStaging.staged && sharpStaging.sharpVersion) {
          sharedInstallSharpVersion = sharpStaging.sharpVersion;
        }
      } else {
        const poolSharpStaging: Array<{ staged: boolean; sharpVersion?: string }> = [];
        await assertBuildDirectory(projectDir, path.join(OUTPUT_DIR(), "pools"));
        const poolBaseDir = path.join(OUTPUT_DIR(), "pool-base");
        await rm(path.join(projectDir, poolBaseDir), { recursive: true, force: true });
        for (const [poolName, pool] of pools) {
          const poolDir = path.join(OUTPUT_DIR(), "pools", poolName);
          await assertBuildDirectory(projectDir, poolDir);
          const poolStageDir = path.join(poolDir, "context");

          // N50 (review #32, reproduced): WIPE the build context before staging. Invariant 5
          // wiped only `output/chart`; the pool `context/` dirs persisted across builds and
          // `stageFile` copies with `cp(..., { recursive: true })`, which MERGES. Measured
          // consequences: a chunk deleted from the source stayed in the context (and in the
          // image); the same for `<dist>/server/app/**` of routes that no longer exist,
          // `node_modules/next` across a Next upgrade, and `public/` — a deleted public file
          // kept shipping and stayed reachable by the pool's filesystem path. The
          // routing-service branch below already did this, with a comment about exactly this
          // hazard; the pool branch now mirrors the chart-dir invariant.
          for (const sub of ["context", "dependencies", "content", "fetch-cache"]) {
            await rm(path.join(projectDir, poolDir, sub), { recursive: true, force: true });
          }

          // Copy required files into context
          for (const output of pool.outputs) {
            if (!output.filePath) continue;
            const relPath = runtimeFilePath(output.filePath);
            await stageFile(
              projectDir,
              output.filePath,
              relPath,
              poolName,
              false,
              undefined,
              repoRoot,
            );
            await stageOutputAssets(
              output as Parameters<typeof stageOutputAssets>[0],
              poolName,
              false,
            );
          }
          if (poolOwnsGoRoute(pool)) await sealGoRoutesExecutable(poolStageDir, poolName);

          if (goOnlyPools.has(poolName)) {
            // Zero-Node distroless Go-only pool: only the Go routes binary, traced Go assets,
            // and baked routing/pool manifests enter context/; go-front.go is staged at the
            // pool root (outside context/) so the Go source does not ship into /app/config/.
            await writeOutputFile(projectDir, ".dockerignore", generateDockerignore(), poolDir);
            await writeOutputFile(
              projectDir,
              "go-front.go",
              readAdapterBundle("go-front.go"),
              poolDir,
            );
            await writeOutputFile(
              projectDir,
              "config/routing-manifest.json",
              JSON.stringify(routingManifest, null, 2),
              poolStageDir,
            );
            await writeOutputFile(
              projectDir,
              "config/pool-manifest.json",
              poolManifestJson(poolName, pool),
              poolStageDir,
            );
            continue;
          }

          // The build's fetch-cache (`<distDir>/cache/fetch-cache`) — `next start`'s
          // filesystem cache STARTS with these entries and the FETCH seed layer mirrors
          // them (build-seed-index.ts fetchCacheSeed): without the files in the image, a
          // post-revalidateTag FETCH read is a MISS, upstream patch-fetch re-fetches under
          // the prerender's abort signal, and the cache-components background revalidation
          // dies under load (rdc stale-forever, traced 2026-08-04). Only fetch-cache — the
          // sibling `cache/` dirs (webpack/turbopack, images) are real bloat. Staged OUT of
          // its runtime location because the pod mounts a writable emptyDir over
          // `/app/.next/cache` that shadows image content; the pool server restores it at
          // boot (pool-server/fetch-cache-seed.ts).
          const fetchCacheDir = path.join(distDir, "cache", "fetch-cache");
          if (existsSync(fetchCacheDir)) {
            await stageFile(
              projectDir,
              fetchCacheDir,
              path.join(".k8s-adapter", "fetch-cache-seed"),
              poolName,
              false,
              undefined,
              repoRoot,
            );
          }

          if (outputs.middleware?.filePath) {
            const relPath = runtimeFilePath(outputs.middleware.filePath);
            await stageFile(
              projectDir,
              outputs.middleware.filePath,
              relPath,
              poolName,
              false,
              undefined,
              repoRoot,
            );
            if (goProxy) {
              await markStagedGoProxyExecutable(
                path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context", relPath),
              );
            }
            // Middleware's traced assets AND its wasmAssets (see stageOutputAssets).
            await stageOutputAssets(outputs.middleware, poolName, false);
          }

          // Stage <distDir>/server/chunks/ — required by Turbopack runtime for
          // middleware and handler chunk loading
          const chunksDir = path.join(distDir, "server", "chunks");
          if (existsSync(chunksDir)) {
            await stageFile(
              projectDir,
              chunksDir,
              path.join(distDirRel, "server", "chunks"),
              poolName,
              false,
              undefined,
              repoRoot,
            );
          }

          // Stage <distDir>/node_modules/ — Turbopack's resolved external modules
          // (hashed names like @opentelemetry/api-6ec0324a2d0bd38c)
          // These are symlinks pointing outside the dist dir — Docker COPY can't follow them.
          // Resolve each symlink and copy the real content.
          const nextNodeModules = path.join(distDir, "node_modules");
          if (existsSync(nextNodeModules)) {
            const dest = path.join(projectDir, poolStageDir, distDirRel, "node_modules");
            await resolveAndCopyExternals(nextNodeModules, dest, repoRoot, projectDir);
            // …and each external's OWN dependency tree from the app's node_modules — the
            // copies still resolve bare specifiers at runtime (see stageExternalsDependencies).
            await stageExternalsDependencies(
              projectDir,
              nextNodeModules,
              poolName,
              false,
              undefined,
              repoRoot,
            );
          }

          // Stage next/setup-node-env (required for AsyncLocalStorage initialization).
          // N50 (review, Low): `<projectDir>/node_modules/next` under an existsSync guard
          // silently staged NOTHING in a hoisted workspace (npm/yarn put `next` at the
          // workspace root), which is a "Cannot find module 'next/...'" crash in the pool.
          // Resolve via createRequire like @next/routing — but app-first: `next` is the
          // app's dependency and the app's version is the one its build output needs.
          const nextPkgDir = resolveDepDir("next", projectDir, "app");
          if (!nextPkgDir || !existsSync(nextPkgDir)) {
            throw new Error(
              `[adapter-k8s] Could not resolve the "next" package from ${projectDir}. The pool ` +
                `server requires next/dist/server/setup-node-env at runtime (AsyncLocalStorage ` +
                `initialization). Ensure "next" is installed and resolvable from your app.`,
            );
          }
          await stageFile(
            projectDir,
            nextPkgDir,
            "node_modules/next",
            poolName,
            false,
            undefined,
            repoRoot,
          );
          const prunedNext = await pruneNextRuntimePackage(
            path.join(projectDir, poolStageDir, "node_modules", "next"),
            { keepSourceMaps: keepRuntimeSourceMaps },
          );
          prunedNextFiles += prunedNext.files;
          prunedNextBytes += prunedNext.bytes;

          await stageRequiredServerFiles(poolStageDir);
          const sharpStaging = await stageCommonRuntimeFiles(poolName, false);
          poolSharpStaging.push(sharpStaging);
          await pruneSharpContext(path.join(projectDir, poolStageDir));

          // Keep .env secrets out of the pool image. The Dockerfile's
          // `COPY context/ .` runs from this pool dir (the docker build
          // context), so the .dockerignore lives here alongside the Dockerfile.
          await writeOutputFile(projectDir, ".dockerignore", generateDockerignore(), poolDir);

          // Shared context files
          await writeOutputFile(
            projectDir,
            "package.json",
            JSON.stringify({ type: "commonjs" }),
            poolStageDir,
          );
          await writeOutputFile(
            projectDir,
            "pool-server.cjs",
            readAdapterBundle("pool-server.cjs"),
            poolStageDir,
          );
          if (cfg.retention?.enabled) {
            await writeOutputFile(
              projectDir,
              "retention-cleanup.cjs",
              readAdapterBundle("retention-cleanup.cjs"),
              poolStageDir,
            );
          }

          await writeOutputFile(
            projectDir,
            `config/pool-manifest-${poolName}.json`,
            poolManifestJson(poolName, pool),
            poolStageDir,
          );
          await writeOutputFile(
            projectDir,
            "config/routing-manifest.json",
            JSON.stringify(routingManifest, null, 2),
            poolStageDir,
          );
          await writeOutputFile(
            projectDir,
            "config/static-assets.json",
            JSON.stringify(staticManifest, null, 2),
            poolStageDir,
          );
          if (cfg.middleCache?.enabled) {
            await writeOutputFile(
              projectDir,
              "config/middle-cache.go",
              readAdapterBundle("middle-cache.go"),
              poolStageDir,
            );
          }

          // Build host lacked the target's sharp packages — install in-image instead,
          // pinned to the app's sharp so the native ABI matches its staged JS.
          poolInstallSharpVersions.set(
            poolName,
            !sharpStaging.staged && sharpStaging.sharpVersion
              ? sharpStaging.sharpVersion
              : undefined,
          );
        }

        if (nodePoolNames.length === 1) {
          const poolName = nodePoolNames[0]!;
          await stageStaticRuntimeFiles(poolName);
          const poolRoot = path.join(projectDir, OUTPUT_DIR(), "pools", poolName);
          const poolContext = path.join(poolRoot, "context");
          const partitioned = await partitionPoolContextLayers(poolContext, poolRoot);
          poolImageLayout = LAYERED_POOL_IMAGE_LAYOUT;
          console.log(
            `[adapter-k8s] Layered single-pool image (${poolName}): ` +
              `dependencies=${partitioned.dependencyFiles.toLocaleString()} files ` +
              `(${(partitioned.dependencyBytes / 1024 / 1024).toFixed(1)} MiB), ` +
              `content=${partitioned.contentFiles.toLocaleString()} files ` +
              `(${(partitioned.contentBytes / 1024 / 1024).toFixed(1)} MiB), ` +
              `fetch-cache=${partitioned.fetchCacheFiles.toLocaleString()} files ` +
              `(${(partitioned.fetchCacheBytes / 1024 / 1024).toFixed(1)} MiB).`,
          );
        } else if (nodePoolNames.length > 1) {
          const sharpDecisions = new Set(
            poolSharpStaging.map((staging) =>
              staging.staged
                ? "staged"
                : staging.sharpVersion
                  ? `install:${staging.sharpVersion}`
                  : "unavailable",
            ),
          );
          if (sharpDecisions.size > 1) {
            for (const poolName of nodePoolNames) await stageStaticRuntimeFiles(poolName);
            console.warn(
              `[adapter-k8s] Pool staging produced different sharp requirements ` +
                `(${[...sharpDecisions].join(", ")}); keeping standalone pool images so each ` +
                `pool retains its own native-runtime setup.`,
            );
          } else {
            const sharpDecision = [...sharpDecisions][0]!;
            const installSharpVersion = sharpDecision.startsWith("install:")
              ? sharpDecision.slice("install:".length)
              : undefined;
            poolBaseInstallSharpVersion = installSharpVersion;
            const poolContexts = nodePoolNames.map((poolName) =>
              path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context"),
            );

            const baseContext = path.join(projectDir, poolBaseDir);
            const shared = await factorSharedPoolFiles(poolContexts, baseContext);
            const sharedContentContext = path.join(baseContext, "content");
            await stageStaticRuntimeFiles("pool-base", sharedContentContext);
            await writeOutputFile(projectDir, ".dockerignore", generateDockerignore(), poolBaseDir);
            poolImageLayout = SHARED_POOL_IMAGE_LAYOUT;
            const eliminatedBytes = shared.sharedBytes * (nodePoolNames.length - 1);
            console.log(
              `[adapter-k8s] Shared ${shared.sharedFiles.toLocaleString()} identical files ` +
                `(${(shared.sharedBytes / 1024 / 1024).toFixed(1)} MiB) across ${nodePoolNames.length} ` +
                `pool images; removed ${(eliminatedBytes / 1024 / 1024).toFixed(1)} MiB of ` +
                `repeated build context data.`,
            );
          }
        }
      }

      if (prunedSharpPackages > 0) {
        console.log(
          `[adapter-k8s] Removed ${prunedSharpPackages} target-incompatible Sharp package(s) ` +
            `(${(prunedSharpBytes / 1024 / 1024).toFixed(1)} MiB) from Linux image contexts.`,
        );
      }
      if (prunedNextFiles > 0) {
        console.log(
          `[adapter-k8s] Removed ${prunedNextFiles.toLocaleString()} build-only Next.js file(s) ` +
            `(${(prunedNextBytes / 1024 / 1024).toFixed(1)} MiB) from runtime image contexts.`,
        );
      }

      // 6. Write final artifacts to output root for CLI visibility
      await writeOutputFile(
        projectDir,
        "routing-manifest.json",
        JSON.stringify(routingManifest, null, 2),
      );
      await writeOutputFile(
        projectDir,
        "static-assets.json",
        JSON.stringify(staticManifest, null, 2),
      );
      // Deploy/rollback read this to decide whether to invalidate the outgoing build's CDN tag.
      // Emitted here (not infra state, which lacks cdn config); a missing/false flag = no-op.
      await writeOutputFile(
        projectDir,
        "cdn-invalidation.json",
        JSON.stringify({ invalidateOnDeploy: gkeProvider?.cdn?.invalidateOnDeploy ?? true }),
      );

      // Phase 2 artifacts — write to output (computation moved above Helm chart generation).
      // Only when the chain is registerable: an extension-chains.json rendering
      // `projects//global/backendServices/…` is not a diagnostic, it is a trap.
      if (extensionChain) {
        await writeOutputFile(projectDir, "extension-chains.json", extensionChain);
      }
      await writeOutputFile(projectDir, "cel-expression.txt", celExpression);

      // Routing service Dockerfile + context (skip when staging is disabled)
      if (!skipStaging) {
        const routingServiceDir = path.join(OUTPUT_DIR(), "routing-service");
        // The Dockerfile is written once the native-artifact scan has chosen its OS packages
        // (below, next to the pool Dockerfiles); this only guards the directory it lands in.
        await assertBuildDirectory(projectDir, routingServiceDir);

        const routingServiceContextDir = path.join(routingServiceDir, "context");

        // Same wipe-before-stage rule as the pool contexts (N50, review #32): this dir
        // persists across builds and `cp` merges. The per-item `rm`s below predate this and
        // are now redundant, but harmless — and they document which items are re-staged.
        await rm(path.join(projectDir, routingServiceContextDir), {
          recursive: true,
          force: true,
        });

        // Copy routing-service runtime (from adapter package dist/). esbuild bundles
        // connectrpc/protobuf-es and the generated ext_proc Envoy types into this CJS
        // bundle, so there's no separate .proto file to stage. N50 (review #29): a missing
        // bundle used to be skipped silently, shipping an image whose CMD runs a file that
        // is not there (CrashLoopBackOff, no build-time signal).
        await writeOutputFile(
          projectDir,
          "routing-service.cjs",
          readAdapterBundle("routing-service.cjs"),
          routingServiceContextDir,
        );

        // Routing manifest for the routing service
        await writeOutputFile(
          projectDir,
          "config/routing-manifest.json",
          JSON.stringify(routingManifest, null, 2),
          routingServiceContextDir,
        );

        // Stage runtime dependencies for routing service (externals not bundled by esbuild)
        // connectrpc/protobuf-es and the generated Envoy protos are bundled into
        // routing-service.mjs; only @next/routing is external.
        const routingServiceDeps = ["@next/routing"];
        for (const dep of routingServiceDeps) {
          // Resolve adapter-first (@next/routing is the adapter's own dependency). A silent
          // skip here ships a routing-service image that crashloops with "Cannot find module
          // '@next/routing'" — exactly how it failed undetected. Fail the build loudly.
          const depDir = resolveDepDir(dep, projectDir);
          if (!depDir || !existsSync(depDir)) {
            throw new Error(
              `[adapter-k8s] Could not resolve ${dep} for the routing service from ${projectDir}. ` +
                `It is required at runtime by the routing service (ext_proc). Ensure it is installed ` +
                `and resolvable from your app.`,
            );
          }
          const dest = path.join(
            projectDir,
            routingServiceContextDir,
            "node_modules",
            ...dep.split("/"),
          );
          // Refresh every build (the context dir persists) so a dependency upgrade actually ships
          // rather than being shadowed by a stale copy from an earlier build.
          await rm(dest, { recursive: true, force: true });
          await mkdir(path.dirname(dest), { recursive: true });
          await cp(depDir, dest, {
            recursive: true,
            dereference: true,
            mode: constants.COPYFILE_FICLONE,
          });
        }

        // Keep .env secrets out of the routing-service image. `docker build`
        // uses the routing-service dir as its context, so the .dockerignore lives
        // there alongside the Dockerfile.
        await writeOutputFile(
          projectDir,
          ".dockerignore",
          generateDockerignore(),
          routingServiceDir,
        );

        // Stage middleware module + its chunk dependencies. These MUST be re-copied every build:
        // the routing-service context dir persists across builds, and a prior `if (!existsSync)`
        // guard here froze the ext_proc tier at the first build's middleware (its `middleware.js`
        // pins a specific chunk hash, so a stale copy silently runs old middleware code forever).
        if (outputs.middleware?.filePath) {
          const mwRelPath = runtimeFilePath(outputs.middleware.filePath);
          const mwDest = path.join(projectDir, routingServiceContextDir, mwRelPath);
          assertStagedWithin(path.join(projectDir, routingServiceContextDir), mwDest, mwRelPath);
          await mkdir(path.dirname(mwDest), { recursive: true });
          await stageFile(
            projectDir,
            outputs.middleware.filePath,
            mwRelPath,
            "routing-service",
            false,
            path.join(projectDir, routingServiceContextDir),
            repoRoot,
          );
          if (goProxy) await markStagedGoProxyExecutable(mwDest);
          // Stage middleware's traced assets AND its wasmAssets (files and directories).
          // N50 (review #31): wasmAssets were never staged anywhere, and this tier is the one
          // that runs middleware at the edge — with ext_proc failing CLOSED whenever the app
          // has middleware, a bundle that cannot load its WASM is a 500 on every request.
          const mwAssets: Record<string, unknown> = {
            ...(outputs.middleware as { assets?: Record<string, string> }).assets,
            ...(outputs.middleware as { wasmAssets?: Record<string, string> }).wasmAssets,
          };
          for (const [relAsset, tracedSource] of Object.entries(mwAssets)) {
            if (typeof tracedSource !== "string" || hasPrivateSegments(relAsset)) continue;
            const absAsset = path.resolve(projectDir, tracedSource);
            if (!existsSync(absAsset) || !allowRuntimeSource(absAsset, repoRoot, projectDir))
              continue;
            const relDest = runtimeAssetPath(relAsset, absAsset);
            if (isReservedContextDest(relDest)) continue;
            await stageFile(
              projectDir,
              absAsset,
              relDest,
              "routing-service",
              false,
              path.join(projectDir, routingServiceContextDir),
              repoRoot,
            );
          }
          // next's declared runtime dependencies, same rule as the pool contexts: the routing
          // container executes middleware.js, whose externalized `next` resolves @swc/helpers
          // (and friends) at RUNTIME — invisibly to tracing. Without them a NODE-runtime
          // middleware CrashLooped the routing service on startup ("Cannot find module
          // '@swc/helpers/_/_interop_require_default'"), which timed out EVERY deploy of such
          // an app at the rollout gate — the full run's node-middleware cluster (~10 suites).
          await stageNextRuntimeDependencies(projectDir, "routing-service", false, undefined, {
            stageDir: path.join(projectDir, routingServiceContextDir),
            workspaceRoot: repoRoot,
          });

          // Stage <distDir>/server/chunks/ for Turbopack runtime chunk loading
          const chunksDir = path.join(distDir, "server", "chunks");
          const chunksDest = path.join(
            projectDir,
            routingServiceContextDir,
            distDirRel,
            "server",
            "chunks",
          );

          // Stage <distDir>/node_modules/ — Turbopack's resolved external modules
          const nextNodeModules = path.join(distDir, "node_modules");
          const nextNodeModulesDest = path.join(
            projectDir,
            routingServiceContextDir,
            distDirRel,
            "node_modules",
          );
          if (existsSync(nextNodeModules)) {
            await resolveAndCopyExternals(
              nextNodeModules,
              nextNodeModulesDest,
              repoRoot,
              projectDir,
            );
            // Same externals-dependency rule as the pool contexts (node middleware may pull
            // in instrumentation-adjacent externals through its bundle).
            await stageExternalsDependencies(
              projectDir,
              nextNodeModules,
              "routing-service",
              false,
              path.join(projectDir, routingServiceContextDir),
              repoRoot,
            );
          }
          if (existsSync(chunksDir)) {
            // Replace the whole chunk set (not merge) so a stale prior build's chunks can't linger
            // and shadow the current middleware's referenced chunk.
            await rm(chunksDest, { recursive: true, force: true });
            await mkdir(path.dirname(chunksDest), { recursive: true });
            await cp(chunksDir, chunksDest, {
              filter: runtimeCopyFilter(chunksDir, repoRoot, projectDir),
              recursive: true,
              dereference: true,
              mode: constants.COPYFILE_FICLONE,
            });
          }
        }
        await stageRequiredServerFiles(routingServiceContextDir);
      } // end if (!skipStaging)

      // Report failed copies before verifying or publishing the resulting contexts.
      assertNoStagingFailures();
      if (!skipStaging) {
        const runtimeContexts =
          containerStrategy === "shared-image"
            ? [path.join(projectDir, OUTPUT_DIR(), "shared-context")]
            : [
                ...(poolImageLayout === SHARED_POOL_IMAGE_LAYOUT
                  ? [path.join(projectDir, OUTPUT_DIR(), "pool-base")]
                  : []),
                ...nodePoolNames.map((poolName) =>
                  poolImageLayout === LAYERED_POOL_IMAGE_LAYOUT
                    ? path.join(projectDir, OUTPUT_DIR(), "pools", poolName)
                    : path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context"),
                ),
                ...[...goOnlyPools].map((poolName) =>
                  path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context"),
                ),
              ];
        const routingContext = path.join(projectDir, OUTPUT_DIR(), "routing-service", "context");
        if (existsSync(routingContext)) runtimeContexts.push(routingContext);
        if (!keepRuntimeSourceMaps) {
          for (const context of runtimeContexts) {
            // pool-base is a layered Docker context whose content/ directory is copied to /app;
            // the other layouts stage the runtime tree directly at their context root.
            const serverDirectories = [
              path.join(context, distDirRel, "server"),
              path.join(context, "content", distDirRel, "server"),
            ];
            for (const serverDirectory of serverDirectories) {
              if (!existsSync(serverDirectory)) continue;
              const pruned = await pruneRuntimeSourceMaps(serverDirectory);
              prunedServerSourceMapFiles += pruned.files;
              prunedServerSourceMapBytes += pruned.bytes;
            }
          }
        }
        if (prunedServerSourceMapFiles > 0) {
          console.log(
            `[adapter-k8s] Removed ${prunedServerSourceMapFiles.toLocaleString()} server source ` +
              `map file(s) (${(prunedServerSourceMapBytes / 1024 / 1024).toFixed(1)} MiB) from ` +
              `runtime image contexts. Set ADAPTER_K8S_KEEP_RUNTIME_SOURCE_MAPS=1 to retain them.`,
          );
        }
        const verify = (context: string, poolNames: string[], baseLayers?: string[]) =>
          verifyStagedContext({
            context,
            poolNames,
            distDir: distDirRel,
            ...(baseLayers ? { baseLayers } : {}),
          });
        verify(routingContext, []);
        if (containerStrategy === "shared-image") {
          verify(path.join(projectDir, OUTPUT_DIR(), "shared-context"), [...pools.keys()]);
        } else if (poolImageLayout === LAYERED_POOL_IMAGE_LAYOUT) {
          for (const poolName of nodePoolNames) {
            const poolRoot = path.join(projectDir, OUTPUT_DIR(), "pools", poolName);
            verify(
              path.join(poolRoot, "content"),
              [poolName],
              [path.join(poolRoot, "fetch-cache"), path.join(poolRoot, "dependencies")],
            );
          }
        } else {
          const baseLayers =
            poolImageLayout === SHARED_POOL_IMAGE_LAYOUT
              ? ["fetch-cache", "content", "dependencies"].map((layer) =>
                  path.join(projectDir, OUTPUT_DIR(), "pool-base", layer),
                )
              : undefined;
          for (const poolName of nodePoolNames) {
            verify(
              path.join(projectDir, OUTPUT_DIR(), "pools", poolName, "context"),
              [poolName],
              baseLayers,
            );
          }
        }
        for (const poolName of goOnlyPools) {
          const goPoolDir = path.join(projectDir, OUTPUT_DIR(), "pools", poolName);
          const goCtx = path.join(goPoolDir, "context");
          const requiredContextFiles = [
            "config/routing-manifest.json",
            "config/pool-manifest.json",
            ...(goRoutes.executable ? [runtimeFilePath(goRoutes.executable)] : []),
          ];
          const missing = [
            ...(!existsSync(path.join(goPoolDir, "go-front.go")) ? ["go-front.go"] : []),
            ...requiredContextFiles.filter((rel) => !existsSync(path.join(goCtx, rel))),
          ];
          if (missing.length > 0) {
            throw new Error(
              `[adapter-k8s] Staged Go-only pool context (${poolName}) is missing required files: ` +
                missing.join(", "),
            );
          }
        }
        // next build traces bytes produced for the BUILD host. Docker's --platform flag does
        // not rewrite a Prisma engine or arbitrary .node addon already copied into the context,
        // so reject detectable foreign binaries before an image can reach the cluster.
        await assertStagedNativeArtifactsTargetPlatform(runtimeContexts, imageTargetPlatform);

        // Emit Dockerfiles with any user-configured base image and OS packages.
        const configuredPackages = [...new Set(cfg.image?.systemPackages ?? [])].sort();
        const baseImageOpt =
          cfg.image?.baseImage !== undefined ? { baseImage: cfg.image.baseImage } : {};
        const systemPackagesOpt =
          configuredPackages.length > 0 ? { systemPackages: configuredPackages } : {};

        if (containerStrategy === "shared-image") {
          const sharedStageRel = path.join(OUTPUT_DIR(), "shared-context");
          await writeOutputFile(
            projectDir,
            "Dockerfile",
            // Base image version comes from DEFAULT_EMITTED_NODE_VERSION (dockerfiles.ts). Node 24
            // is required by the manifest's scoped regexp compatibility modifiers.
            generateDockerfile({
              middleCache: cfg.middleCache?.enabled === true,
              containerStrategy: "shared-image",
              buildId,
              targetPlatform: imageTargetPlatform,
              ...(sharedInstallSharpVersion
                ? { installSharpVersion: sharedInstallSharpVersion }
                : {}),
              ...baseImageOpt,
              ...systemPackagesOpt,
            }),
            sharedStageRel,
          );
        } else {
          if (poolImageLayout === SHARED_POOL_IMAGE_LAYOUT) {
            const poolBaseRel = path.join(OUTPUT_DIR(), "pool-base");
            await writeOutputFile(
              projectDir,
              "Dockerfile",
              generatePoolBaseDockerfile({
                middleCache: cfg.middleCache?.enabled === true,
                buildId,
                targetPlatform: imageTargetPlatform,
                ...(poolBaseInstallSharpVersion
                  ? { installSharpVersion: poolBaseInstallSharpVersion }
                  : {}),
                ...baseImageOpt,
                ...systemPackagesOpt,
              }),
              poolBaseRel,
            );
          }
          const layered = poolImageLayout === LAYERED_POOL_IMAGE_LAYOUT;
          for (const poolName of pools.keys()) {
            const poolDirRel = path.join(OUTPUT_DIR(), "pools", poolName);
            if (goOnlyPools.has(poolName)) {
              await writeOutputFile(
                projectDir,
                "Dockerfile",
                renderGoOnlyPoolDockerfile({
                  poolName,
                  buildId,
                }),
                poolDirRel,
              );
              continue;
            }
            if (poolImageLayout === SHARED_POOL_IMAGE_LAYOUT) {
              await writeOutputFile(
                projectDir,
                "Dockerfile",
                generateLayeredPoolDockerfile({ poolName, buildId }),
                poolDirRel,
              );
              continue;
            }
            const sharpVer = poolInstallSharpVersions.get(poolName);
            await writeOutputFile(
              projectDir,
              "Dockerfile",
              generatePoolDockerfile({
                middleCache: cfg.middleCache?.enabled === true,
                layered,
                poolName,
                buildId,
                targetPlatform: imageTargetPlatform,
                ...(sharpVer ? { installSharpVersion: sharpVer } : {}),
                ...baseImageOpt,
                ...systemPackagesOpt,
              }),
              poolDirRel,
            );
          }
        }

        const routingServiceDirRel = path.join(OUTPUT_DIR(), "routing-service");
        await writeOutputFile(
          projectDir,
          "Dockerfile",
          generateRoutingServiceDockerfile({
            buildId,
            ...baseImageOpt,
            ...systemPackagesOpt,
          }),
          routingServiceDirRel,
        );
      }

      // Fail BEFORE publishing build-metadata.json if any staging step failed, so an incomplete
      // build can never look valid to `adapter-k8s emit` or `deploy`.
      assertNoStagingFailures();

      // Publish build-metadata.json LAST, after every output and staging check has succeeded.
      await writeOutputFile(
        projectDir,
        "build-metadata.json",
        generateBuildMetadata({
          buildId,
          nextBuildId: ctxBuildId,
          nextVersion,
          adapterVersion: ownAdapterVersion(),
          targetPlatform: imageTargetPlatform,
          // The CLI cannot otherwise tell a generic build from a GKE one, and it makes
          // provider-specific decisions (kube context, digest resolution, NetworkPolicy
          // discovery) on that basis.
          provider: compiledTarget
            ? compiledTarget.plan.target.identity.kind === "gke-resource"
              ? "gke"
              : "generic"
            : resolveProvider(cfg).name,
          namespace,
          // The chart bakes this registry into image references; deploy refuses a chart whose
          // registry does not match the infrastructure it is deploying with.
          containerRegistry: imageRegistry,
          ...(() => {
            // networkPolicy.nodeCidrs (GitOps PR1) wins; static CIDRs declared on the cluster
            // component (`kubernetesCluster({ network: { nodeCidrs: { kind: "static", ... } } })`)
            // and legacy provider.generic.nodeCidrs map in when the top-level key is absent.
            const compiledNodeCidrs =
              compiledTarget?.plan.operations.network.nodeCidrs.kind === "static"
                ? compiledTarget.plan.operations.network.nodeCidrs.cidrs
                : undefined;
            const n =
              cfg.networkPolicy?.nodeCidrs ?? compiledNodeCidrs ?? genericConfigOf(cfg)?.nodeCidrs;
            return n !== undefined ? { nodeCidrs: n } : {};
          })(),
          ...(() => {
            const compiledPodCidrs =
              compiledTarget?.plan.operations.network.podCidrs.kind === "static"
                ? compiledTarget.plan.operations.network.podCidrs.cidrs
                : undefined;
            const p = cfg.networkPolicy?.podCidrs ?? compiledPodCidrs;
            return p !== undefined ? { podCidrs: p } : {};
          })(),
          // Registry pull auth: emit's bundle README surfaces these names as an operator
          // prerequisite (the Secrets must exist in the target namespace before a sync).
          ...(cfg.imagePullSecrets !== undefined ? { imagePullSecrets: cfg.imagePullSecrets } : {}),
          imageRepositories: deriveImageRepositories({
            releaseName,
            pools: [...pools.keys()],
            containerStrategy,
            repositoryPrefix: cfg.image?.repositoryPrefix,
            routingServiceRepository: cfg.image?.routingServiceRepository,
          }),
          poolNames: [...pools.keys()],
          ...(goOnlyPools.size > 0 ? { goOnlyPools: [...goOnlyPools] } : {}),
          defaultPool: configuredDefaultPool,
          ...(compiledTarget
            ? {
                compositionPlan: {
                  digest: fingerprintCompositionPlan(compiledTarget.plan),
                  targetFingerprint: compiledTarget.plan.target.fingerprint,
                },
              }
            : {}),
          // S20-validated project-relative dist dir — deploy re-stages the fetch-cache from
          // it before docker build (refreshFetchCacheStaging).
          distDir: distDirRel,
          ...(upwardDistDir
            ? {
                fetchCacheSource: {
                  workspace: path.relative(projectDir, repoRoot),
                  dist: path.relative(repoRoot, distDir),
                },
              }
            : {}),
          // N50 (review #20): NOT `new Date()`. A wall-clock stamp made every regeneration of
          // the same build produce a different build-metadata.json, which defeats the only
          // audit for invariant 5 (diff a regenerated artifact against what was applied).
          // routingManifest.builtAt is the build's stable timestamp (SOURCE_DATE_EPOCH, else
          // the <distDir>/BUILD_ID mtime — see manifest.ts stableBuiltAt).
          generatedAt: routingManifest.builtAt,
          containerStrategy,
          ...(poolImageLayout ? { poolImageLayout } : {}),
          hasMiddleware: !!outputs.middleware,
          failureModeAllow,
          cacheEnabled: cfg.cache?.enabled ?? false,
          compressionEnabled: cfg.compression?.enabled !== false,
          cacheManaged: compiledTarget
            ? compiledTarget.plan.operations.cache.kind === "gcp-memorystore"
            : !!cfg.cache?.enabled && !cfg.cache.url && !cfg.cache.existingSecret,
          ...(cfg.cache?.enabled && cfg.cache.existingSecret
            ? { cacheExistingSecret: cfg.cache.existingSecret }
            : {}),
          // Deliberately NOT folded into cacheEnabled: the review suggested reporting
          // cacheEnabled:false when this handler is skipped, but deploy.ts:383/:442 use
          // cacheEnabled/cacheManaged to PROVISION and TEAR DOWN the managed Memorystore, and
          // the V2 `use cache` handler (registered at runtime via the global symbol) does use
          // that instance regardless of this flag. Reporting false would delete a cache that
          // is in use. This field records the actual gap instead, and the build logs it.
          incrementalCacheHandler,
          ...(compiledTarget?.plan.operations.cache.kind === "gcp-memorystore"
            ? {
                cacheMemorystore: {
                  region: compiledTarget.plan.operations.cache.region,
                  sizeGb: compiledTarget.plan.operations.cache.sizeGb,
                  tier: compiledTarget.plan.operations.cache.tier,
                  auth: compiledTarget.plan.operations.cache.security.kind === "auth-tls-required",
                },
              }
            : cfg.cache?.memorystore
              ? { cacheMemorystore: cfg.cache.memorystore }
              : {}),
        }),
        OUTPUT_DIR(),
        0o600,
      );
      // When invoked by `adapter-k8s emit`'s fallback `next build`, publish the invocation nonce
      // marker AFTER build-metadata.json so emit can prove the adapter actually ran.
      await writeEmitBuildNonceIfRequested(path.join(projectDir, OUTPUT_DIR()));
    },
  };

  // Expose config for ensureConfig to find when it imports an existing adapter instance
  Object.defineProperty(adapter, "config", {
    get: () => config,
    enumerable: false,
  });

  return adapter;
}
