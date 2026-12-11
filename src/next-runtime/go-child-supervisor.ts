// src/next-runtime/go-child-supervisor.ts
//
// Shared child-process supervision primitives for Next 16.5 `experimental.goRoutes`
// executables (`route.go` via `src/pool-server/go-runtime.ts` and `proxy.go` via
// `src/next-runtime/go-proxy.ts`). Keeping environment filtering, symlink-safe
// executable resolution, loopback port allocation, readiness probing, bounded
// restart backoff, and graceful SIGTERM->SIGKILL shutdown in one place guarantees
// both supervisors enforce the same security and lifecycle invariants.
import type { ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import { connect, createServer } from "node:net";
import path from "node:path";

export const DEFAULT_READINESS_POLL_MS = 25;
export const DEFAULT_READINESS_CONNECT_TIMEOUT_MS = 1_000;
/**
 * Time between a loopback port accepting TCP and the child being declared ready.
 *
 * The ephemeral port is released before `spawn`, so another pod-local listener can
 * claim it first; Next's generated Go binaries panic when `Listen` fails. Waiting a
 * brief settle window after `connect` succeeds ensures the child did not immediately
 * exit on bind failure while a sibling listener answered the probe.
 */
export const DEFAULT_READINESS_SETTLE_MS = 50;

/**
 * Adapter-private environment variables withheld from supervised Go children
 * (`route.go` and `proxy.go`).
 *
 * Application Go code receives the container's runtime environment (`env` / `envFrom`),
 * minus credentials that belong strictly to the adapter's internal dataplane protocols:
 *   - dispatch signing secrets (`INTERNAL_HEADER_SECRET`, `INTERNAL_SECRET`,
 *     `ADAPTER_K8S_INTERNAL_SECRET_KEY`),
 *   - shared Valkey cache credentials (`VALKEY_URL`, `VALKEY_AUTH`, `VALKEY_CA_CERT`),
 *   - preview-mode / on-demand revalidation keys (`__NEXT_PREVIEW_MODE_*`),
 *   - `next start`'s Go worker token (`__NEXT_GO_TOKEN`).
 */
export const GO_CHILD_WITHHELD_ENV: ReadonlySet<string> = new Set([
  "INTERNAL_HEADER_SECRET",
  "INTERNAL_SECRET",
  "ADAPTER_K8S_INTERNAL_SECRET_KEY",
  "VALKEY_URL",
  "VALKEY_AUTH",
  "VALKEY_CA_CERT",
  "__NEXT_PREVIEW_MODE_ID",
  "__NEXT_PREVIEW_MODE_SIGNING_KEY",
  "__NEXT_PREVIEW_MODE_ENCRYPTION_KEY",
  "__NEXT_GO_TOKEN",
]);

/** Build a supervised Go child's environment: strip adapter-private credentials and bind `PORT`. */
export function buildGoChildEnv(base: NodeJS.ProcessEnv, port: number): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || GO_CHILD_WITHHELD_ENV.has(name)) continue;
    env[name] = value;
  }
  // Never pass the parent tier's own PORT (3000/8443) to the child.
  env.PORT = String(port);
  return env as NodeJS.ProcessEnv;
}

/**
 * Resolve a manifest-supplied relative executable path inside `appDir`, verifying:
 *   1. non-empty relative path without NUL bytes,
 *   2. lexical containment within `appDir`,
 *   3. realpath containment within `realpathSync(appDir)` (blocks symlink escapes),
 *   4. regular file with execute permission (`X_OK`).
 */
export function resolveGoChildExecutable(
  appDir: string,
  executablePath: unknown,
  options: {
    label: string;
    manifestLabel: string;
    wrapError?: (message: string, cause?: unknown) => Error;
  },
): string {
  const makeError = (message: string, cause?: unknown): Error =>
    options.wrapError ? options.wrapError(message, cause) : new Error(message, { cause });
  if (
    typeof executablePath !== "string" ||
    executablePath === "" ||
    executablePath.includes("\0")
  ) {
    throw makeError(
      `${options.label} executable path is missing from the ${options.manifestLabel}.`,
    );
  }
  const relPath = executablePath;
  if (path.isAbsolute(relPath)) {
    throw makeError(
      `${options.label} executable path must be relative to the app directory: ${relPath}`,
    );
  }
  const within = (root: string, candidate: string): boolean => {
    const rel = path.relative(root, candidate);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  const root = path.resolve(appDir);
  const lexical = path.resolve(root, relPath);
  if (!within(root, lexical)) {
    throw makeError(`${options.label} executable path escapes the app directory: ${relPath}`);
  }
  let real: string;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
    real = realpathSync(lexical);
  } catch (err) {
    throw makeError(`${options.label} executable not found at ${lexical}.`, err);
  }
  if (!within(realRoot, real)) {
    throw makeError(`${options.label} executable resolves outside the app directory: ${lexical}`);
  }
  if (!statSync(real).isFile()) {
    throw makeError(`${options.label} executable is not a regular file: ${real}`);
  }
  try {
    accessSync(real, fsConstants.X_OK);
  } catch (err) {
    throw makeError(`${options.label} executable is not executable: ${real}`, err);
  }
  return real;
}

/** An OS-assigned free loopback port outside `reserved`. */
export async function allocateLoopbackPort(
  reserved: ReadonlySet<number>,
  options?: { errorMessage?: string; wrapError?: (message: string) => Error },
): Promise<number> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.unref();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        const chosen = typeof address === "object" && address ? address.port : 0;
        probe.close(() => resolve(chosen));
      });
    });
    if (port > 0 && !reserved.has(port)) return port;
  }
  const message = options?.errorMessage ?? "could not allocate a loopback port for the Go child";
  throw options?.wrapError ? options.wrapError(message) : new Error(message);
}

/** Attempt one bounded TCP connection to `127.0.0.1:<port>`. */
export function canConnectLoopback(
  port: number,
  connectTimeoutMs = DEFAULT_READINESS_CONNECT_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (ok: boolean) => {
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(connectTimeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** Unref'd timer sleep so supervisor waits never pin the Node event loop. */
export function delayUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

/**
 * Poll `127.0.0.1:<port>` until it accepts TCP and stays alive through `settleMs`.
 * Returns early on child exit (`"exited"`) or caller cancellation (`"cancelled"`).
 */
export async function waitForLoopbackListener(options: {
  child: ChildProcess;
  port: number;
  timeoutMs: number;
  hasExited: () => boolean;
  isCancelled: () => boolean;
  pollIntervalMs?: number;
  settleMs?: number;
  connectTimeoutMs?: number;
}): Promise<"ready" | "exited" | "cancelled" | "timeout"> {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_READINESS_POLL_MS;
  const settleMs = options.settleMs ?? DEFAULT_READINESS_SETTLE_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_READINESS_CONNECT_TIMEOUT_MS;
  const deadline = Date.now() + options.timeoutMs;

  const sleepOrExit = (ms: number): Promise<void> => {
    if (ms <= 0 || options.hasExited() || options.isCancelled()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        options.child.off("exit", done);
        options.child.off("error", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      options.child.once("exit", done);
      options.child.once("error", done);
    });
  };

  while (!options.hasExited() && !options.isCancelled() && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const connected = await canConnectLoopback(options.port, Math.min(connectTimeoutMs, remaining));
    if (options.hasExited()) return "exited";
    if (options.isCancelled()) return "cancelled";
    if (connected) {
      if (settleMs > 0) await sleepOrExit(settleMs);
      if (options.hasExited()) return "exited";
      if (options.isCancelled()) return "cancelled";
      return "ready";
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleepOrExit(Math.min(pollIntervalMs, left));
  }

  if (options.hasExited()) return "exited";
  if (options.isCancelled()) return "cancelled";
  return "timeout";
}

/**
 * Compute bounded exponential restart backoff and give-up status after a child exit.
 *
 * A child that ran stably for at least `stableAfterMs` resets `rapidCrashes` to 0 and
 * restarts after `initialBackoffMs`. Otherwise `rapidCrashes` increments; once it exceeds
 * `maxRapidCrashes`, `giveUp` is true so the caller can withdraw readiness / exit cleanly.
 */
export function computeRestartBackoff(options: {
  readyAtMs: number | undefined;
  nowMs?: number;
  stableAfterMs: number;
  rapidCrashes: number;
  maxRapidCrashes: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
}): {
  ranStable: boolean;
  rapidCrashes: number;
  giveUp: boolean;
  backoffMs: number;
} {
  const now = options.nowMs ?? Date.now();
  const ranStable =
    options.readyAtMs !== undefined && now - options.readyAtMs >= options.stableAfterMs;
  const rapidCrashes = ranStable ? 0 : options.rapidCrashes + 1;
  const giveUp = rapidCrashes > options.maxRapidCrashes;
  const backoffMs = ranStable
    ? options.initialBackoffMs
    : Math.min(
        options.maxBackoffMs,
        options.initialBackoffMs * 2 ** Math.min(Math.max(0, rapidCrashes - 1), 16),
      );
  return { ranStable, rapidCrashes, giveUp, backoffMs };
}

/**
 * Gracefully terminate a supervised child: send `SIGTERM`, escalate to `SIGKILL` after
 * `killGraceMs`, and bound the wait so shutdown always settles.
 */
export async function terminateGoChild(
  child: ChildProcess,
  options: {
    killGraceMs: number;
    isExited?: () => boolean;
    onForceKill?: () => void;
  },
): Promise<void> {
  const alreadyExited = () =>
    options.isExited?.() === true || child.exitCode !== null || child.signalCode !== null;
  if (alreadyExited()) return;

  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  if (!child.kill("SIGTERM")) return;

  const killTimer = setTimeout(() => {
    if (alreadyExited()) return;
    options.onForceKill?.();
    child.kill("SIGKILL");
  }, options.killGraceMs);
  killTimer.unref?.();

  // SIGKILL cannot be ignored; the extra ceiling only covers a kernel that never reports it.
  await Promise.race([exited, delayUnref(options.killGraceMs + 2_000)]);
  clearTimeout(killTimer);
}
