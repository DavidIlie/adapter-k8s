// src/state-gitignore.ts
//
// M4b, enforced at both build time (src/adapter.ts) and init time (src/cli/init.ts):
// `.k8s-adapter/` holds generated secrets (internal-secret.key, rendered
// `internal-secret.yaml` / `valkey-secret.yaml`), build output (`build-metadata.json`), and
// deploy state, while `.k8s-adapter/gitops/` (and variant `gitops.<variant>/`) holds the
// committable GitOps bundle. Ignore everything inside `.k8s-adapter/` except the bundle dirs,
// and verify the effective rules with `git check-ignore` inside git work trees so a later
// negation (e.g. `!*.key`) or nested `.k8s-adapter/.gitignore` cannot silently expose secrets.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const STATE_DIR_GITIGNORE_RULES = [
  ".k8s-adapter/*",
  "!.k8s-adapter/gitops/",
  "!.k8s-adapter/gitops.*/",
] as const;

const STATE_DIR_ALREADY_IGNORED = new Set([
  ".k8s-adapter",
  ".k8s-adapter/",
  ".k8s-adapter/*",
  "/.k8s-adapter",
  "/.k8s-adapter/",
  "/.k8s-adapter/*",
]);

const SECRET_STATE_PATHS = [
  ".k8s-adapter/internal-secret.key",
  ".k8s-adapter/infrastructure.json",
  ".k8s-adapter/state.json",
  ".k8s-adapter/output/build-metadata.json",
  ".k8s-adapter/output/chart/templates/internal-secret.yaml",
  ".k8s-adapter/output/chart/templates/valkey-secret.yaml",
] as const;

const DEFAULT_BUNDLE_PROBE_PATH = ".k8s-adapter/gitops/emit-metadata.json";

export function hasStateDirGitignoreRule(content: string): boolean {
  return content.split("\n").some((line) => STATE_DIR_ALREADY_IGNORED.has(line.trim()));
}

function isInsideGitWorkTree(projectDir: string): boolean {
  const probe = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: projectDir,
    encoding: "utf-8",
    timeout: 5000,
    shell: false,
  });
  return !probe.error && probe.status === 0 && probe.stdout.trim() === "true";
}

/**
 * Ask git which of `relPaths` are effectively ignored under `projectDir` (evaluating all
 * `.gitignore` files, nested `.k8s-adapter/.gitignore`, later negations, and excludes).
 * Returns `null` when `git` is unavailable or `projectDir` is not inside a git work tree.
 */
export function gitIgnoredPaths(
  projectDir: string,
  relPaths: readonly string[],
): Set<string> | null {
  if (relPaths.length === 0 || !isInsideGitWorkTree(projectDir)) return null;
  const result = spawnSync("git", ["check-ignore", "--no-index", "--stdin", "-z"], {
    cwd: projectDir,
    input: `${relPaths.join("\0")}\0`,
    encoding: "utf-8",
    timeout: 5000,
    shell: false,
  });
  if (result.error) return null;
  // git check-ignore exits 0 when >= 1 path is ignored, 1 when none are ignored.
  if (result.status !== 0 && result.status !== 1) return null;
  if (result.status === 1) return new Set();
  return new Set(result.stdout.split("\0").filter(Boolean));
}

/**
 * If `relPath` is ignored by git under `projectDir`, return the matching ignore rule
 * description (`<source>:<line>:<pattern>`), or `""` if verbose lookup did not produce one.
 * Returns `null` when `relPath` is NOT ignored, `git` is unavailable, or `projectDir` is not
 * in a git work tree.
 */
export function findGitIgnoreRule(projectDir: string, relPath: string): string | null {
  const ignored = gitIgnoredPaths(projectDir, [relPath]);
  if (!ignored || !ignored.has(relPath)) return null;
  const verbose = spawnSync("git", ["check-ignore", "--no-index", "-v", "--", relPath], {
    cwd: projectDir,
    encoding: "utf-8",
    timeout: 5000,
    shell: false,
  });
  if (!verbose.error && verbose.status === 0) {
    const firstLine = verbose.stdout.split("\n")[0] ?? "";
    const tab = firstLine.indexOf("\t");
    if (tab > 0) return firstLine.slice(0, tab);
  }
  return "";
}

export function ensureStateDirGitignored(
  projectDir: string,
  options?: { quiet?: boolean },
): boolean {
  const gitignorePath = path.join(projectDir, ".gitignore");
  const rulesBlock = `${STATE_DIR_GITIGNORE_RULES.join("\n")}\n`;
  let modified = false;
  try {
    const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf-8") : null;
    if (existing === null || !hasStateDirGitignoreRule(existing)) {
      if (existing === null) {
        writeFileSync(gitignorePath, rulesBlock);
      } else {
        const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
        appendFileSync(gitignorePath, `${prefix}${rulesBlock}`);
      }
      modified = true;
      if (!options?.quiet) {
        console.warn(
          `[adapter-k8s] Added ".k8s-adapter/*" (allowing ".k8s-adapter/gitops/") to .gitignore — ` +
            `state, build output, and generated secrets must never be committed.`,
        );
      }
    }
  } catch (err) {
    // Fail before deriveInternalSecret or chart emission writes anything under the state
    // directory. A warning is not enough here: a writable state directory beside an
    // unwritable .gitignore is exactly the partial-permission state that lets `git add -A`
    // commit both the operator key and the rendered Secret manifest.
    throw new Error(
      `[adapter-k8s] Could not add ".k8s-adapter/*" to .gitignore ` +
        `(${err instanceof Error ? err.message : String(err)}). Refusing to generate secret ` +
        `material until the directory is ignored.`,
    );
  }

  // Ask git directly when inside a git work tree: line matching alone cannot detect a later
  // negation (`!*.key`, `!.k8s-adapter/*`) or a nested `.k8s-adapter/.gitignore` (`!*`) that
  // re-includes secret material.
  const ignored = gitIgnoredPaths(projectDir, [...SECRET_STATE_PATHS, DEFAULT_BUNDLE_PROBE_PATH]);
  if (ignored !== null) {
    const unignoredSecrets = SECRET_STATE_PATHS.filter((p) => !ignored.has(p));
    if (unignoredSecrets.length > 0) {
      throw new Error(
        `[adapter-k8s] Git is NOT ignoring secret-bearing path(s) under .k8s-adapter/: ` +
          `${unignoredSecrets.join(", ")}. A later negation rule (such as "!*.key" or ` +
          `"!.k8s-adapter/*") or a nested .k8s-adapter/.gitignore may be overriding ` +
          `".k8s-adapter/*". Fix your .gitignore so these paths are ignored — refusing to ` +
          `generate secret material until git ignores them.`,
      );
    }
    if (modified && ignored.has(DEFAULT_BUNDLE_PROBE_PATH) && !options?.quiet) {
      const rule = findGitIgnoreRule(projectDir, DEFAULT_BUNDLE_PROBE_PATH);
      console.warn(
        `[adapter-k8s] Note: git is still ignoring ".k8s-adapter/gitops/"` +
          (rule ? ` (matched by ${rule})` : "") +
          `. If you commit GitOps bundles in this repo, replace ".k8s-adapter/" with ` +
          `".k8s-adapter/*", "!.k8s-adapter/gitops/", and "!.k8s-adapter/gitops.*/".`,
      );
    }
  }

  return modified;
}
