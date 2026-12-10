// src/next-runtime/go-proxy.ts
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { PassThrough, Readable, pipeline } from "node:stream";
import zlib from "node:zlib";
import { EDGE_STRIPPED_REQUEST_HEADERS_SET } from "../routing-common.js";

/**
 * Runner for a Next 16.5 `proxy.go` (`experimental.goRoutes`) built for an adapter.
 *
 * The adapter build of `proxy.go` is ONE native executable, emitted as `outputs.middleware` with
 * `runtime: "go"`. Its generated entrypoint (Next's adapter `main` plus the proxy handler
 * template, both compiled into the binary) defines the whole contract this module speaks:
 *
 *  - It reads `PORT`, panics unless it is a valid port, and serves plain HTTP/1.1 on it. There is
 *    no readiness message and no shutdown channel, so readiness is "the port accepts a TCP
 *    connection" and shutdown is a signal.
 *  - It listens on `0.0.0.0`, not loopback, and authenticates nobody (unlike the `next start`
 *    worker, which binds loopback and checks a per-process token). Anything that can reach the
 *    pod IP on that port can have a request evaluated. The answer is only ever the proxy's own
 *    verdict for that request, so this is unmetered compute, not a bypass — but the port must
 *    stay closed to everything except the pod itself (the release NetworkPolicy admits only the
 *    tier's serving port).
 *  - It deletes every `x-next-internal-*` request header itself, because in an adapter build
 *    those can only have come from the client.
 *  - It normalizes the request URL ONCE, itself, and that normalization is not idempotent
 *    (`/a.rsc.rsc`). So it must be handed the ORIGINAL request target, never a URL this adapter
 *    already normalized.
 *  - Relative `Location` / `x-middleware-rewrite` values are resolved against `Host` and the
 *    first `X-Forwarded-Proto` entry (default `http`), so both must describe the client-facing
 *    origin for a same-origin rewrite to be recognized as one.
 *  - The verdict comes back as an ordinary HTTP response carrying the same control headers
 *    `NextResponse` uses: `x-middleware-next`, `x-middleware-rewrite`,
 *    `x-middleware-override-headers` + `x-middleware-request-*`, `x-middleware-set-cookie`.
 *    ONLY a response with `x-middleware-next` or `x-middleware-rewrite` continues routing; every
 *    other response — an empty 200 included, and the handler's own 400/404/414 rejections — is
 *    the final answer.
 *
 * Fail-closed is the only failure mode. A dead child, a refused connection, a timeout or a
 * malformed response all THROW; no path here ever fabricates a `next()` verdict.
 */

/** A proxy invocation that produced no verdict. Callers answer 500; they never continue routing. */
export class GoProxyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GoProxyError";
  }
}

export interface GoProxyInvokeInput {
  method: string;
  /**
   * The request target exactly as the client sent it (origin-form path plus raw query), as a
   * latin1-decoded string so non-ASCII octets reach the child unchanged.
   */
  rawRequestTarget: string;
  /** Sanitized request headers. `Host` and `X-Forwarded-Proto` are set from the fields below. */
  headers: Headers;
  /** Client-facing authority; the child resolves relative destinations against it. */
  host: string;
  /** Client-facing scheme. */
  proto: string;
  body?: ReadableStream<Uint8Array> | null | undefined;
  /** Caller cancellation. Its abort reason is rethrown unchanged. */
  signal?: AbortSignal | null | undefined;
  /** Budget for the response HEAD; overrides the process default. */
  timeoutMs?: number | undefined;
}

/** The part of {@link GoProxyProcess} the request path depends on. */
export interface GoProxyInvoker {
  invoke(input: GoProxyInvokeInput): Promise<Response>;
}

export interface GoProxyProcessOptions {
  /** Absolute path of the executable; see {@link resolveGoProxyExecutable}. */
  executablePath: string;
  /** Working directory for the child: the app's project directory. */
  cwd: string;
  /** Log prefix naming the owning tier. */
  label?: string;
  /** Ports the child must never be given (the tier's own listeners). */
  reservedPorts?: readonly number[];
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** How long SIGTERM is given before SIGKILL on shutdown. */
  shutdownGraceMs?: number;
  restartBackoffMs?: { initial: number; max: number };
  /** Environment the child's is derived from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Where the child's stdout/stderr go. */
  stdio?: "inherit" | "ignore";
}

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const DEFAULT_RESTART_BACKOFF_MS = { initial: 100, max: 5_000 } as const;
/** A child that stayed up this long is healthy again; the next crash restarts promptly. */
const RESTART_BACKOFF_RESET_AFTER_MS = 30_000;
const READINESS_PROBE_INTERVAL_MS = 25;
const MAX_UPSTREAM_SOCKETS = 512;
const MAX_CONTENT_ENCODINGS = 5;

/**
 * Credentials that belong to the adapter's own dataplane. In-process JS middleware can read them
 * off `process.env`, but that is an accident of sharing a process, not a contract: a separate
 * executable gets the app's environment without the keys that authenticate dispatch between
 * tiers or open the adapter's cache store.
 */
const ADAPTER_PRIVATE_ENV = [
  "INTERNAL_HEADER_SECRET",
  "ADAPTER_K8S_INTERNAL_SECRET_KEY",
  "VALKEY_AUTH",
  "VALKEY_URL",
  "__NEXT_PREVIEW_MODE_ENCRYPTION_KEY",
  "__NEXT_PREVIEW_MODE_SIGNING_KEY",
] as const;

// Headers that describe one hop. The child would otherwise read this adapter's own framing as
// the client's (and `proxy.WithRequestHeaders(r.Header.Clone())` would forward it downstream).
const HOP_BY_HOP_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

// Framing this module re-derives for its own hop, plus the two origin headers it sets itself.
// `next start` drops `content-length` the same way before it calls the proxy, so a proxy that
// echoes its request headers downstream omits it there too.
const REFRAMED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "expect",
  "x-forwarded-proto",
]);

// The response is re-framed (and decoded) before anything downstream sees it.
const DROPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "transfer-encoding",
  "keep-alive",
  "content-length",
  "content-encoding",
]);

/**
 * Resolve the manifest's `middleware.executablePath` inside the app directory and prove it can
 * be executed. Throws on anything else: the value arrives through a manifest, and the result is
 * handed to `spawn`.
 */
export function resolveGoProxyExecutable(appDir: string, executablePath: unknown): string {
  if (typeof executablePath !== "string" || executablePath === "" || executablePath.includes("\0"))
    throw new GoProxyError("Go proxy executable path is missing from the routing manifest.");
  if (path.isAbsolute(executablePath)) {
    throw new GoProxyError(
      `Go proxy executable path must be relative to the app directory: ${executablePath}`,
    );
  }
  const within = (root: string, candidate: string): boolean => {
    const rel = path.relative(root, candidate);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  const root = path.resolve(appDir);
  const lexical = path.resolve(root, executablePath);
  if (!within(root, lexical)) {
    throw new GoProxyError(`Go proxy executable path escapes the app directory: ${executablePath}`);
  }
  let real: string;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
    real = realpathSync(lexical);
  } catch (err) {
    throw new GoProxyError(`Go proxy executable not found at ${lexical}.`, { cause: err });
  }
  // A symlink inside the app directory must not name an executable outside it.
  if (!within(realRoot, real)) {
    throw new GoProxyError(`Go proxy executable resolves outside the app directory: ${lexical}`);
  }
  if (!statSync(real).isFile()) {
    throw new GoProxyError(`Go proxy executable is not a regular file: ${real}`);
  }
  try {
    accessSync(real, fsConstants.X_OK);
  } catch (err) {
    throw new GoProxyError(`Go proxy executable is not executable: ${real}`, { cause: err });
  }
  return real;
}

/** Does this response end the request? Everything but an explicit continue/rewrite does. */
export function isTerminalGoProxyResponse(response: Response): boolean {
  return (
    !response.headers.has("x-middleware-next") && !response.headers.has("x-middleware-rewrite")
  );
}

/**
 * Hold `responseToMiddlewareResult` to the Go contract. That function treats a `Location` on a
 * non-redirect status as neither a redirect nor a finished response and lets routing continue,
 * which for `proxy.go` would serve the route behind a response the proxy meant as final (a
 * `401` or `201` that happens to carry `Location`).
 */
export function enforceGoProxyTerminalResult<T extends { bodySent?: boolean; redirect?: unknown }>(
  response: Response,
  result: T,
): T {
  if (isTerminalGoProxyResponse(response) && !result.redirect) result.bodySent = true;
  return result;
}

/** Request headers as the child must see them. Exported for tests. */
export function prepareGoProxyRequestHeaders(headers: Headers): Record<string, string | string[]> {
  const connectionNominated = new Set(
    (headers.get("connection") ?? "")
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
  const out: Record<string, string | string[]> = Object.create(null);
  for (const [name, value] of headers.entries()) {
    const lower = name.toLowerCase();
    if (lower.startsWith(":")) continue;
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower) || connectionNominated.has(lower)) continue;
    if (REFRAMED_REQUEST_HEADERS.has(lower)) continue;
    // The child drops `x-next-internal-*` too; never depend on that for the adapter's own
    // dispatch vocabulary and credentials, which mean nothing to it and must not reach app code.
    if (lower.startsWith("x-next-internal-") || EDGE_STRIPPED_REQUEST_HEADERS_SET.has(lower))
      continue;
    // A request does not carry Set-Cookie; `Headers` would also hand it back one entry at a time.
    if (lower === "set-cookie") continue;
    out[lower] = value;
  }
  return out;
}

function decodeBody(response: http.IncomingMessage): Readable {
  const contentEncoding = response.headers["content-encoding"];
  if (!contentEncoding) return response;
  const encodings = contentEncoding.split(",");
  if (encodings.length > MAX_CONTENT_ENCODINGS) {
    throw new GoProxyError("Go proxy response has too many Content-Encodings");
  }
  const decoders: (() => NodeJS.ReadWriteStream)[] = [];
  for (let i = encodings.length - 1; i >= 0; i--) {
    const encoding = encodings[i]!.trim().toLowerCase();
    switch (encoding) {
      case "":
      case "identity":
        break;
      case "gzip":
      case "x-gzip":
      case "deflate":
      case "x-deflate":
        decoders.push(() => zlib.createUnzip());
        break;
      case "br":
        decoders.push(() => zlib.createBrotliDecompress());
        break;
      default:
        throw new GoProxyError(`Unsupported Go proxy Content-Encoding: ${encoding}`);
    }
  }
  if (decoders.length === 0) return response;
  const decoded = new PassThrough();
  // A failure anywhere in the chain destroys `decoded`, which is what the consumer reads.
  pipeline([response, ...decoders.map((create) => create()), decoded], () => {});
  return decoded;
}

function allocateLoopbackPort(reserved: ReadonlySet<number>, attempt = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => {
        if (port > 0 && !reserved.has(port)) return resolve(port);
        if (attempt >= 8) return reject(new GoProxyError("Could not allocate a Go proxy port"));
        allocateLoopbackPort(reserved, attempt + 1).then(resolve, reject);
      });
    });
  });
}

type Lifecycle = "idle" | "starting" | "ready" | "restarting" | "stopped";

export class GoProxyProcess implements GoProxyInvoker {
  private readonly executablePath: string;
  private readonly cwd: string;
  private readonly label: string;
  private readonly reservedPorts: ReadonlySet<number>;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly restartBackoffMs: { initial: number; max: number };
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly stdio: "inherit" | "ignore";

  private lifecycle: Lifecycle = "idle";
  private child: ChildProcess | undefined;
  private agent: http.Agent | undefined;
  private port = 0;
  private readySince = 0;
  private restartAttempt = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly killOnParentExit = () => {
    this.child?.kill("SIGKILL");
  };

  constructor(options: GoProxyProcessOptions) {
    this.executablePath = options.executablePath;
    this.cwd = options.cwd;
    this.label = options.label ?? "go-proxy";
    this.reservedPorts = new Set(options.reservedPorts ?? []);
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.restartBackoffMs = options.restartBackoffMs ?? DEFAULT_RESTART_BACKOFF_MS;
    this.baseEnv = options.env ?? process.env;
    this.stdio = options.stdio ?? "inherit";
  }

  /** True only while a child that passed its readiness probe is still running. */
  isReady(): boolean {
    return this.lifecycle === "ready";
  }

  /**
   * Launch the child and wait until it accepts connections. Rejects — without retrying — if the
   * first launch fails: a tier whose proxy cannot start must not start either.
   */
  async start(): Promise<void> {
    if (this.lifecycle !== "idle") throw new GoProxyError("Go proxy was already started");
    this.lifecycle = "starting";
    process.once("exit", this.killOnParentExit);
    try {
      await this.launch();
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  /** SIGTERM, then SIGKILL after the grace period. Idempotent; never rejects. */
  async stop(): Promise<void> {
    this.lifecycle = "stopped";
    process.removeListener("exit", this.killOnParentExit);
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.agent?.destroy();
    this.agent = undefined;
    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill("SIGKILL"), this.shutdownGraceMs);
      child.once("exit", () => {
        clearTimeout(kill);
        resolve();
      });
      if (!child.kill("SIGTERM")) {
        clearTimeout(kill);
        resolve();
      }
    });
  }

  // stop() can run during any await; a method read keeps the compiler from narrowing it away.
  private stopped(): boolean {
    return this.lifecycle === "stopped";
  }

  private childEnv(port: number): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.baseEnv };
    for (const name of ADAPTER_PRIVATE_ENV) delete env[name];
    env.PORT = String(port);
    return env;
  }

  private async launch(): Promise<void> {
    const port = await allocateLoopbackPort(this.reservedPorts);
    if (this.stopped()) return;
    const child = spawn(this.executablePath, [], {
      cwd: this.cwd,
      env: this.childEnv(port),
      stdio: ["ignore", this.stdio, this.stdio],
      windowsHide: true,
    });
    this.child = child;
    this.port = port;

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let probeTimer: ReturnType<typeof setTimeout> | undefined;
        let probeSocket: net.Socket | undefined;
        const settle = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          if (probeTimer !== undefined) clearTimeout(probeTimer);
          probeSocket?.destroy();
          child.off("error", onError);
          child.off("exit", onExit);
          if (error) reject(error);
          else resolve();
        };
        const onError = (error: Error) =>
          settle(
            new GoProxyError(`Go proxy could not be started: ${error.message}`, { cause: error }),
          );
        const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
          settle(
            new GoProxyError(
              `Go proxy exited before it was ready (code ${code}, signal ${signal}).`,
            ),
          );
        const deadline = setTimeout(
          () =>
            settle(
              new GoProxyError(`Go proxy did not become ready within ${this.startupTimeoutMs}ms.`),
            ),
          this.startupTimeoutMs,
        );
        child.once("error", onError);
        child.once("exit", onExit);
        const probe = () => {
          if (settled) return;
          const socket = net.connect({ host: "127.0.0.1", port });
          probeSocket = socket;
          socket.once("connect", () => {
            socket.destroy();
            settle();
          });
          socket.once("error", () => {
            socket.destroy();
            if (!settled) probeTimer = setTimeout(probe, READINESS_PROBE_INTERVAL_MS);
          });
        };
        probe();
      });
    } catch (err) {
      child.kill("SIGKILL");
      if (this.child === child) this.child = undefined;
      throw err;
    }

    // Stopped while the probe was in flight: the child was never adopted, so end it here.
    if (this.stopped()) {
      child.kill("SIGKILL");
      return;
    }
    this.agent = new http.Agent({
      keepAlive: true,
      maxSockets: MAX_UPSTREAM_SOCKETS,
      maxFreeSockets: 32,
    });
    this.readySince = performance.now();
    this.lifecycle = "ready";
    child.on("error", (error) => console.error(`[${this.label}] Go proxy process error:`, error));
    child.once("exit", (code, signal) => this.onUnexpectedExit(child, code, signal));
  }

  private onUnexpectedExit(
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.child !== child || this.lifecycle === "stopped") return;
    // Withdraw readiness before anything else: from here every invoke() throws until a NEW
    // child has passed its probe.
    this.lifecycle = "restarting";
    this.child = undefined;
    this.agent?.destroy();
    this.agent = undefined;
    if (performance.now() - this.readySince >= RESTART_BACKOFF_RESET_AFTER_MS) {
      this.restartAttempt = 0;
    }
    console.error(
      `[${this.label}] Go proxy exited unexpectedly (code ${code}, signal ${signal}); ` +
        `requests fail closed until it is serving again`,
    );
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (this.lifecycle !== "restarting") return;
    const delay = Math.min(
      this.restartBackoffMs.max,
      this.restartBackoffMs.initial * 2 ** Math.min(this.restartAttempt, 16),
    );
    this.restartAttempt++;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.lifecycle !== "restarting") return;
      this.launch().then(
        () => {
          if (this.lifecycle === "ready") console.log(`[${this.label}] Go proxy restarted`);
        },
        (err) => {
          console.error(`[${this.label}] Go proxy restart failed:`, err);
          this.scheduleRestart();
        },
      );
    }, delay);
    this.restartTimer.unref?.();
  }

  /**
   * Run the proxy for one request and return its verdict as a `Response` in the shape
   * `responseToMiddlewareResult` consumes. Throws when no verdict was obtained.
   */
  async invoke(input: GoProxyInvokeInput): Promise<Response> {
    const signal = input.signal ?? undefined;
    signal?.throwIfAborted();
    const agent = this.agent;
    if (this.lifecycle !== "ready" || !agent) {
      throw new GoProxyError(`Go proxy is not running (${this.lifecycle}).`);
    }
    if (!input.rawRequestTarget.startsWith("/")) {
      throw new GoProxyError("Go proxy requires an origin-form request target.");
    }
    if (input.proto !== "http" && input.proto !== "https") {
      throw new GoProxyError(`Go proxy requires an http(s) scheme, got ${input.proto}.`);
    }
    const method = input.method.toUpperCase();
    const body = method === "GET" || method === "HEAD" ? undefined : (input.body ?? undefined);
    const headers = prepareGoProxyRequestHeaders(input.headers);
    headers.host = input.host;
    // The child's only witness of the client-facing scheme. A proxy that echoes its request
    // headers downstream echoes this too; the pool reinstates the wire value when it applies the
    // override (dispatch.ts applyMiddlewareRequestHeaders), so the synthesis never reaches a
    // handler.
    headers["x-forwarded-proto"] = input.proto;
    // The body arrives as a stream of unknown length, and Node does not default to chunked
    // framing for every method (DELETE, OPTIONS).
    if (body) headers["transfer-encoding"] = "chunked";
    const timeoutMs = input.timeoutMs ?? this.requestTimeoutMs;

    return new Promise<Response>((resolve, reject) => {
      let upstream: http.ClientRequest | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const abort = () => upstream?.destroy(signal?.reason);
      const release = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        signal?.removeEventListener("abort", abort);
      };
      const fail = (error: unknown) => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", abort);
        // A caller abort keeps its own reason so the caller can tell a shed from a crash.
        if (signal?.aborted) return reject(signal.reason);
        reject(
          error instanceof GoProxyError
            ? error
            : new GoProxyError(
                `Go proxy request failed: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
              ),
        );
      };
      try {
        const request = http.request({
          hostname: "127.0.0.1",
          port: this.port,
          agent,
          method,
          path: input.rawRequestTarget,
          headers,
        });
        upstream = request;
        signal?.addEventListener("abort", abort, { once: true });
        if (timeoutMs > 0) {
          timer = setTimeout(
            () =>
              request.destroy(new GoProxyError(`Go proxy did not answer within ${timeoutMs}ms.`)),
            timeoutMs,
          );
        }
        request.once("error", fail);
        request.once("response", (response) => {
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
          try {
            const responseHeaders = new Headers();
            for (let i = 0; i < response.rawHeaders.length; i += 2) {
              const name = response.rawHeaders[i]!;
              if (DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
              responseHeaders.append(name, response.rawHeaders[i + 1]!);
            }
            const status = response.statusCode ?? 502;
            const noBody =
              method === "HEAD" ||
              status === 204 ||
              status === 205 ||
              status === 304 ||
              responseHeaders.has("x-middleware-next") ||
              responseHeaders.has("x-middleware-rewrite") ||
              (status >= 300 && status < 400 && responseHeaders.has("location"));
            let responseBody: ReadableStream<Uint8Array> | null = null;
            if (noBody) {
              response.resume();
            } else {
              responseBody = Readable.toWeb(decodeBody(response)) as ReadableStream<Uint8Array>;
            }
            response.once("close", release);
            settled = true;
            resolve(new Response(responseBody, { status, headers: responseHeaders }));
          } catch (error) {
            response.destroy();
            fail(error);
          }
        });
        if (signal?.aborted) abort();
        if (body) {
          const source = Readable.fromWeb(body as import("node:stream/web").ReadableStream);
          source.once("error", (error) => request.destroy(error));
          request.once("error", () => source.destroy());
          source.pipe(request);
        } else {
          request.end();
        }
      } catch (error) {
        upstream?.destroy();
        fail(error);
      }
    });
  }
}

/**
 * Start the Go proxy a routing manifest declares, for a tier's entrypoint. Rejects when the
 * executable is missing, outside the app directory, not executable, or does not come up: the
 * caller is still booting and must not finish.
 */
export async function startGoProxyForManifest(options: {
  appDir: string;
  middleware: { executablePath?: string | undefined };
  label: string;
  reservedPorts: readonly number[];
}): Promise<GoProxyProcess> {
  const executablePath = resolveGoProxyExecutable(
    options.appDir,
    options.middleware.executablePath,
  );
  const proxy = new GoProxyProcess({
    executablePath,
    cwd: options.appDir,
    label: options.label,
    reservedPorts: options.reservedPorts,
  });
  await proxy.start();
  return proxy;
}
