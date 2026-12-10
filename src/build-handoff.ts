// src/build-handoff.ts
//
// Fail-closed build handoff verification between `adapter-k8s emit`'s fallback `next build`
// and the adapter's `onBuildComplete` hook (`src/adapter.ts`).
//
// Prevents stale `.k8s-adapter/output/build-metadata.json` from surviving a fallback
// `npx next build` that exits 0 without running the adapter (for example when `next.config`
// conditionally enables `adapterPath` via `USE_ADAPTER_K8S=1`).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { chmod, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Env var set ONLY on fallback `next build` subprocesses launched by `adapter-k8s emit`.
 * Standalone `next build` runs leave it unset, keeping standalone outputs deterministic.
 */
export const EMIT_BUILD_NONCE_ENV = "ADAPTER_K8S_EMIT_BUILD_NONCE";

/** Marker file written by `onBuildComplete` right after `build-metadata.json` when the env nonce is set. */
export const EMIT_BUILD_NONCE_FILE = ".emit-build-nonce";

/** Generate a fresh 128-bit hex nonce for a single fallback `next build` invocation. */
export function generateEmitBuildNonce(): string {
  return randomBytes(16).toString("hex");
}

/**
 * Synchronously remove any prior build handoff files (`build-metadata.json` and
 * `.emit-build-nonce`) before invoking a fallback `next build`, so a build that skips the
 * adapter can never leave stale metadata behind for this run or any subsequent retry.
 */
export function invalidateBuildHandoffSync(outputDir: string): void {
  rmSync(path.join(outputDir, "build-metadata.json"), { force: true });
  rmSync(path.join(outputDir, EMIT_BUILD_NONCE_FILE), { force: true });
}

/** Async equivalent used at the start of `onBuildComplete` before mutating output artifacts. */
export async function invalidateBuildHandoffAsync(outputDir: string): Promise<void> {
  await rm(path.join(outputDir, "build-metadata.json"), { force: true });
  await rm(path.join(outputDir, EMIT_BUILD_NONCE_FILE), { force: true });
}

/**
 * Write the invocation nonce marker inside `outputDir` right after `build-metadata.json` has
 * been published by `onBuildComplete`. No-op unless `ADAPTER_K8S_EMIT_BUILD_NONCE` is set.
 */
export async function writeEmitBuildNonceIfRequested(
  outputDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const nonce = env[EMIT_BUILD_NONCE_ENV]?.trim();
  if (!nonce) return;
  const noncePath = path.join(outputDir, EMIT_BUILD_NONCE_FILE);
  await writeFile(noncePath, `${nonce}\n`, { mode: 0o600 });
  await chmod(noncePath, 0o600);
}

/**
 * Verify that `next build` launched by `adapter-k8s emit`, `deploy`, or `emulate` actually
 * invoked `@next-community/adapter-k8s` (`onBuildComplete`) and published a fresh handoff
 * matching both this invocation's nonce and `<distDir>/BUILD_ID`. Always cleans up the nonce
 * marker; on ANY mismatch, also invalidates `build-metadata.json` so a retry cannot pick up
 * stale state.
 */
export function verifyEmitBuildHandoff(opts: {
  projectDir: string;
  outputDir: string;
  expectedNonce: string;
  command?: "emit" | "deploy" | "emulate";
}): void {
  const { projectDir, outputDir, expectedNonce, command = "emit" } = opts;
  const metadataPath = path.join(outputDir, "build-metadata.json");
  const noncePath = path.join(outputDir, EMIT_BUILD_NONCE_FILE);

  function failClosed(detail: string): never {
    invalidateBuildHandoffSync(outputDir);
    const buildLabel = command === "emit" ? "Fallback `next build`" : "`next build`";
    const actionHint =
      command === "emulate"
        ? "Refusing to emulate stale or unverified adapter output."
        : command === "deploy"
          ? "Refusing to deploy stale or unverified adapter output."
          : "Refusing to package stale or unverified adapter output.";
    throw new Error(
      `${buildLabel} exited 0, but @next-community/adapter-k8s did not publish a ` +
        `fresh build handoff (${detail}). ${actionHint} ` +
        `Ensure \`adapterPath\` is enabled in next.config — if it is gated behind an env var ` +
        `such as USE_ADAPTER_K8S=1, either export it before running \`adapter-k8s ${command}\` or run ` +
        `\`USE_ADAPTER_K8S=1 pnpm build && npx adapter-k8s ${command} --skip-build ...\`.`,
    );
  }

  if (!existsSync(metadataPath)) {
    failClosed(`build-metadata.json was not written at ${metadataPath}`);
  }
  if (!existsSync(noncePath)) {
    failClosed(`handoff nonce marker ${EMIT_BUILD_NONCE_FILE} was not written by onBuildComplete`);
  }

  let observedNonce = "";
  try {
    observedNonce = readFileSync(noncePath, "utf-8").trim();
  } catch {
    failClosed(`handoff nonce marker ${EMIT_BUILD_NONCE_FILE} could not be read`);
  } finally {
    rmSync(noncePath, { force: true });
  }

  if (observedNonce !== expectedNonce) {
    failClosed("handoff nonce mismatch (output was not produced by this next build invocation)");
  }

  let metadata: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(metadataPath, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      failClosed("build-metadata.json is not a JSON object");
    }
    metadata = parsed as Record<string, unknown>;
  } catch {
    failClosed("build-metadata.json is not valid JSON");
  }

  const buildId = typeof metadata.buildId === "string" ? metadata.buildId : "";
  if (!buildId) {
    failClosed("build-metadata.json is missing buildId");
  }

  const distDirRel = typeof metadata.distDir === "string" ? metadata.distDir : ".next";
  if (!distDirRel || path.isAbsolute(distDirRel) || path.normalize(distDirRel).startsWith("..")) {
    failClosed(`invalid distDir ${JSON.stringify(distDirRel)} in build-metadata.json`);
  }

  const buildIdFile = path.join(projectDir, distDirRel, "BUILD_ID");
  if (!existsSync(buildIdFile)) {
    failClosed(`${distDirRel}/BUILD_ID was not found after next build`);
  }
  const diskBuildId = readFileSync(buildIdFile, "utf-8").trim();
  const expectedNextBuildId =
    typeof metadata.nextBuildId === "string" && metadata.nextBuildId.length > 0
      ? metadata.nextBuildId
      : buildId;
  if (!diskBuildId || diskBuildId !== expectedNextBuildId) {
    failClosed(
      `${distDirRel}/BUILD_ID (${diskBuildId || "empty"}) does not match adapter metadata (${expectedNextBuildId})`,
    );
  }
}
