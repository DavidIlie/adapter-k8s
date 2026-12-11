// src/pool-server/go-runtime.ts
import { spawn, type ChildProcess } from "node:child_process";
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import {
  allocateLoopbackPort,
  buildGoChildEnv,
  computeRestartBackoff,
  delayUnref,
  terminateGoChild,
  waitForLoopbackListener,
} from "../next-runtime/go-child-supervisor.js";
import { EDGE_STRIPPED_REQUEST_HEADERS } from "../routing-common.js";

/**
 * Runtime for Next.js `route.go` handlers (`experimental.goRoutes`, Next >= 16.5.1).
 *
 * An adapter build compiles every `route.go` into ONE executable. Started with `PORT=<n>` it
 * serves plain HTTP and picks the handler for each request from the `x-matched-path` request
 * header, never from the URL: "the platform selects and authorizes an output before invoking
 * the server" (Next's generated `go_routes_adapter_main.go`). The executable therefore trusts
 * whoever can reach its port to have already run routing and middleware. In this adapter that
 * is the pool: it supervises the executable as a child process and forwards a request to it only
 * from the route dispatch branch, after resolution, proof verification, middleware and pool
 * ownership have all been decided — exactly where a Node handler would be invoked.
 *
 * The generated program binds `0.0.0.0:PORT`; the adapter cannot narrow that to loopback. Two
 * things keep the port from becoming a way around the pool: the pool always speaks to it over
 * `127.0.0.1`, and the chart's pool NetworkPolicy admits ingress on the pool port only. A cluster
 * deployed without NetworkPolicy enforcement does not have the second guarantee.
 */

/** What the dispatcher needs from the Go runtime; the seam tests replace. */
export interface GoRouteInvoker {
  isReady(): boolean;
  invoke(req: IncomingMessage, res: ServerResponse, options: GoInvokeOptions): Promise<void>;
}

export interface GoInvokeOptions {
  /**
   * The Next output id the pool's own routing decision selected. Sent as `x-matched-path`; it
   * must never be derived from a request header.
   */
  outputId: string;
  /**
   * Path and query the handler observes: the rewrite destination when routing rewrote the
   * request, otherwise the request URL. Dynamic Go routes read their params from this path.
   */
  destinationUrl: string;
  /** Next `maxDuration` budget for the whole response, including a streamed body. */
  maxDurationMs?: number | undefined;
  /** Bound on time to the response head. */
  responseHeadTimeoutMs?: number | undefined;
  /** Aborts the invocation (client disconnect, pool shutdown). */
  signal?: AbortSignal | undefined;
  /** Request body the pool already consumed while routing; replayed instead of `req`. */
  bufferedBody?: Buffer | undefined;
}

export interface GoProcessManagerOptions {
  /** Absolute path of the staged Go executable. */
  executablePath: string;
  /** Working directory for the child: the staged project directory. */
  cwd: string;
  /** Environment the child's is derived from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Ports the child must not be given (the pool's own listener). */
  reservedPorts?: readonly number[];
  /** Bound on spawn-to-accepting-connections. */
  startupTimeoutMs?: number;
  /** First restart delay; doubles per consecutive rapid crash up to `maxRestartBackoffMs`. */
  restartBackoffMs?: number;
  maxRestartBackoffMs?: number;
  /** A child that stays up this long after becoming ready resets the rapid-crash count. */
  stableAfterMs?: number;
  /** Consecutive rapid crashes tolerated before supervision gives up. */
  maxRapidCrashes?: number;
  /** Called once when supervision gives up; the Go routes stay unavailable afterwards. */
  onGiveUp?: (reason: string) => void;
  log?: Pick<Console, "log" | "warn" | "error">;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_RESTART_BACKOFF_MS = 250;
const DEFAULT_MAX_RESTART_BACKOFF_MS = 10_000;
const DEFAULT_STABLE_AFTER_MS = 30_000;
const DEFAULT_MAX_RAPID_CRASHES = 5;
const DEFAULT_CLOSE_DRAIN_MS = 10_000;
const DEFAULT_CLOSE_KILL_GRACE_MS = 2_000;

export const goChildEnv = buildGoChildEnv;

const REQUEST_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  // The pool's HTTP server has already answered `Expect: 100-continue` to the client.
  "expect",
]);

const RESPONSE_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const STRIPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  // The adapter's dispatch vocabulary, both dispatch credentials, Next's private request
  // controls (including `x-matched-path`) and the revalidation credential.
  ...EDGE_STRIPPED_REQUEST_HEADERS,
  "x-matched-path",
]);

/**
 * Request headers for the Go child.
 *
 * `x-matched-path` is the child's ENTIRE handler selection and it treats the value as already
 * authorized, so the header is rebuilt from nothing: every inbound spelling is dropped and one
 * value, the output id the pool resolved, is set. The adapter's dispatch headers and credentials
 * are dropped for the same reason they never reach a Node handler. Next's own `next start` Go
 * worker protocol removes client `x-next-internal-*` headers; the generated adapter program
 * does too, but relying on the far side of a trust boundary to clean up is the wrong default.
 */
export function buildGoRequestHeaders(
  headers: IncomingMessage["headers"],
  outputId: string,
): OutgoingHttpHeaders {
  const nominated = new Set<string>();
  const connection = headers.connection;
  for (const value of Array.isArray(connection) ? connection : connection ? [connection] : []) {
    for (const token of value.split(",")) {
      const name = token.trim().toLowerCase();
      if (name) nominated.add(name);
    }
  }
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (
      REQUEST_HOP_BY_HOP.has(lower) ||
      nominated.has(lower) ||
      STRIPPED_REQUEST_HEADERS.has(lower) ||
      lower.startsWith("x-next-internal-")
    ) {
      continue;
    }
    out[lower] = value;
  }
  out["x-matched-path"] = outputId;
  return out;
}

/** Response headers relayed from the Go child, with that hop's connection fields removed. */
export function buildGoResponseHeaders(
  headers: IncomingMessage["headers"],
): Record<string, string | string[]> {
  const nominated = new Set<string>();
  for (const token of String(headers.connection ?? "").split(",")) {
    const name = token.trim().toLowerCase();
    if (name) nominated.add(name);
  }
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (RESPONSE_HOP_BY_HOP.has(lower) || nominated.has(lower)) continue;
    // Node keeps `set-cookie` as an array; every other repeated field arrives joined.
    out[lower] = value;
  }
  return out;
}

type State = "idle" | "starting" | "ready" | "backoff" | "failed" | "closed";

interface Generation {
  child: ChildProcess;
  port: number;
  exited: boolean;
  readyAt: number | undefined;
}

export class GoProcessManager implements GoRouteInvoker {
  private readonly options: Required<
    Pick<
      GoProcessManagerOptions,
      | "startupTimeoutMs"
      | "restartBackoffMs"
      | "maxRestartBackoffMs"
      | "stableAfterMs"
      | "maxRapidCrashes"
    >
  > &
    GoProcessManagerOptions;
  private readonly log: Pick<Console, "log" | "warn" | "error">;
  private readonly reservedPorts: ReadonlySet<number>;
  private state: State = "idle";
  private reason = "Go route process not started";
  private current: Generation | undefined;
  private rapidCrashes = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly waiters = new Set<() => void>();
  private readonly killOnExit = () => {
    // A pool that exits without running close() must not leave the child behind: outside a
    // container's PID namespace (local emulation) nothing else would reap it.
    this.current?.child.kill("SIGKILL");
  };

  constructor(options: GoProcessManagerOptions) {
    this.options = {
      startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
      restartBackoffMs: DEFAULT_RESTART_BACKOFF_MS,
      maxRestartBackoffMs: DEFAULT_MAX_RESTART_BACKOFF_MS,
      stableAfterMs: DEFAULT_STABLE_AFTER_MS,
      maxRapidCrashes: DEFAULT_MAX_RAPID_CRASHES,
      ...options,
    };
    this.log = options.log ?? console;
    this.reservedPorts = new Set(options.reservedPorts ?? []);
  }

  /** True only while the CURRENT child is accepting connections. */
  isReady(): boolean {
    return this.state === "ready";
  }

  /** Human-readable state for the pod log; never sent to clients. */
  status(): string {
    return this.reason;
  }

  /** Loopback port of the current child, for diagnostics and tests. */
  port(): number | undefined {
    return this.current && !this.current.exited ? this.current.port : undefined;
  }

  /** Operating-system pid of the current child, for diagnostics and tests. */
  pid(): number | undefined {
    return this.current && !this.current.exited ? this.current.child.pid : undefined;
  }

  /**
   * Begin supervision. Returns immediately; readiness is observed through `isReady()` so the
   * pool can answer liveness while the child starts.
   */
  start(): void {
    if (this.state !== "idle") return;
    process.once("exit", this.killOnExit);
    void this.launch();
  }

  /** Resolves true once ready, false when the wait elapses or supervision stops first. */
  async waitUntilReady(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.state !== "ready") {
      if (this.state === "failed" || this.state === "closed") return false;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(remaining, 250));
        timer.unref?.();
        const waiters = this.waiters;
        function done() {
          clearTimeout(timer);
          waiters.delete(done);
          resolve();
        }
        waiters.add(done);
      });
    }
    return true;
  }

  private transition(state: State, reason: string): void {
    this.state = state;
    this.reason = reason;
    // Each waiter removes itself; deleting from a Set while iterating it is well defined.
    for (const wake of this.waiters) wake();
  }

  private async launch(): Promise<void> {
    if (this.state === "closed" || this.state === "failed") return;
    this.transition("starting", "Go route process starting");
    let port: number;
    let child: ChildProcess;
    try {
      port = await allocateLoopbackPort(this.reservedPorts, {
        errorMessage: "could not allocate a loopback port for the Go route process",
      });
      // The await above yields: close() may have run.
      if ((this.state as State) === "closed") return;
      child = spawn(this.options.executablePath, [], {
        cwd: this.options.cwd,
        env: buildGoChildEnv(this.options.env ?? process.env, port),
        // The child's output is the application's log: write it straight to the pod log.
        // Nothing is piped, so a chatty handler can never block on a full pipe buffer.
        stdio: ["ignore", "inherit", "inherit"],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      this.afterExit(undefined, `could not be started: ${(error as Error).message}`);
      return;
    }
    const generation: Generation = { child, port, exited: false, readyAt: undefined };
    this.current = generation;
    child.once("error", (error) => {
      // Emitted instead of `exit` when the executable cannot be spawned at all (ENOENT,
      // EACCES, wrong binary format).
      if (generation.exited) return;
      generation.exited = true;
      this.afterExit(generation, `could not be started: ${error.message}`);
    });
    child.once("exit", (code, signal) => {
      if (generation.exited) return;
      generation.exited = true;
      this.afterExit(generation, signal ? `was killed by ${signal}` : `exited with code ${code}`);
    });

    const probe = await waitForLoopbackListener({
      child,
      port: generation.port,
      timeoutMs: this.options.startupTimeoutMs,
      hasExited: () => generation.exited,
      isCancelled: () => this.state !== "starting" || this.current !== generation,
    });
    if (generation.exited || this.current !== generation) return;
    if ((this.state as State) === "closed") return;
    if (probe !== "ready") {
      this.log.error(
        `[pool-server] Go route process did not accept connections on 127.0.0.1:${port} ` +
          `within ${this.options.startupTimeoutMs}ms — killing it`,
      );
      // The exit handler takes it from here, exactly as for a crash.
      child.kill("SIGKILL");
      return;
    }
    generation.readyAt = Date.now();
    this.transition("ready", `Go route process ready (pid ${child.pid}, port ${port})`);
    this.log.log(`[pool-server] ${this.reason}`);
  }

  private afterExit(generation: Generation | undefined, what: string): void {
    if (generation && this.current !== generation) return;
    this.current = undefined;
    if (this.state === "closed") return;

    // A child that served for a while and then died is an ordinary crash: restart promptly and
    // forget earlier failures. One that dies during startup, or right after it, is a crash
    // loop in the making and must back off.
    const next = computeRestartBackoff({
      readyAtMs: generation?.readyAt,
      stableAfterMs: this.options.stableAfterMs,
      rapidCrashes: this.rapidCrashes,
      maxRapidCrashes: this.options.maxRapidCrashes,
      initialBackoffMs: this.options.restartBackoffMs,
      maxBackoffMs: this.options.maxRestartBackoffMs,
    });
    this.rapidCrashes = next.rapidCrashes;

    if (next.giveUp) {
      const reason =
        `Go route process ${what}; giving up after ${this.rapidCrashes} consecutive failed ` +
        `starts`;
      this.transition("failed", reason);
      this.log.error(`[pool-server] ${reason} — Go routes are unavailable and /readyz reports 503`);
      process.removeListener("exit", this.killOnExit);
      this.options.onGiveUp?.(reason);
      return;
    }

    this.transition("backoff", `Go route process ${what}; restarting in ${next.backoffMs}ms`);
    this.log.error(`[pool-server] ${this.reason}`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.launch();
    }, next.backoffMs);
    this.restartTimer.unref?.();
  }

  /**
   * Proxy one request to the Go child and stream its response back.
   *
   * Settles when the exchange is over, whichever way it ended; it never rejects, because every
   * failure has a defined response (or, once the head is out, a destroyed connection).
   */
  invoke(req: IncomingMessage, res: ServerResponse, options: GoInvokeOptions): Promise<void> {
    const generation = this.current;
    if (this.state !== "ready" || !generation || generation.exited) {
      // The child is restarting (or supervision gave up). Readiness already reports 503; a
      // request that raced it gets a retryable answer rather than a connection error.
      if (!res.headersSent) {
        res.writeHead(503, {
          "content-type": "text/plain; charset=utf-8",
          "retry-after": "1",
          "cache-control": "no-store",
        });
      }
      if (!res.writableEnded) res.end("Service Unavailable");
      return Promise.resolve();
    }
    const exchange = this.exchange(generation.port, req, res, options);
    this.inFlight.add(exchange);
    void exchange.finally(() => this.inFlight.delete(exchange));
    return exchange;
  }

  private exchange(
    port: number,
    req: IncomingMessage,
    res: ServerResponse,
    options: GoInvokeOptions,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      let upstreamRes: IncomingMessage | undefined;
      let headTimer: ReturnType<typeof setTimeout> | undefined;
      let durationTimer: ReturnType<typeof setTimeout> | undefined;

      const method = (req.method ?? "GET").toUpperCase();
      const headers = buildGoRequestHeaders(req.headers, options.outputId);
      const body = options.bufferedBody;
      if (body) {
        headers["content-length"] = String(body.length);
      } else if (method === "GET" || method === "HEAD") {
        // No body is sent upstream on GET/HEAD; drop any client content-length so the
        // child never stalls waiting for bytes that will not arrive.
        delete headers["content-length"];
      } else if (headers["content-length"] === undefined) {
        // Hop-by-hop stripping removes transfer-encoding, and Node does not default to
        // chunked framing for every method (e.g. DELETE, OPTIONS).
        headers["transfer-encoding"] = "chunked";
      }

      let upstreamReq: ClientRequest;
      try {
        upstreamReq = httpRequest({
          host: "127.0.0.1",
          port,
          method,
          path: options.destinationUrl,
          headers,
          // One connection per request. A pooled socket to a child that has since restarted
          // fails on first write, and a request with a body cannot be replayed.
          agent: false,
        });
      } catch (error) {
        // `http.request` throws synchronously on a path or header value it refuses to
        // serialize. That is a malformed request, not an upstream failure.
        this.log.error("[pool-server] Go route request could not be built:", error);
        if (!res.headersSent) {
          res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        }
        if (!res.writableEnded) res.end("Bad Request");
        resolve();
        return;
      }

      const cleanup = () => {
        clearTimeout(headTimer);
        clearTimeout(durationTimer);
        options.signal?.removeEventListener("abort", onAbort);
        res.removeListener("close", onClientClose);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      // End the exchange with `status` if nothing has been sent, otherwise by cutting the
      // connection: a truncated body must not look like a complete response.
      const fail = (status: number, message: string) => {
        if (settled) return;
        upstreamReq.destroy();
        upstreamRes?.destroy();
        if (!res.headersSent) {
          res.writeHead(status, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(message);
        } else if (!res.writableEnded) {
          res.destroy();
        }
        finish();
      };
      const onAbort = () => {
        if (settled) return;
        upstreamReq.destroy();
        upstreamRes?.destroy();
        if (!res.writableEnded) res.destroy();
        finish();
      };
      const onClientClose = () => {
        // The client went away before the response completed. Dropping the upstream
        // connection is what cancels the handler's request context in Go.
        if (res.writableFinished) return;
        onAbort();
      };

      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      res.once("close", onClientClose);

      if (options.responseHeadTimeoutMs !== undefined) {
        headTimer = setTimeout(() => {
          this.log.error(
            `[pool-server] Go route ${options.outputId} sent no response head within ` +
              `${options.responseHeadTimeoutMs}ms — aborting the invocation`,
          );
          fail(504, "Gateway Timeout");
        }, options.responseHeadTimeoutMs);
        headTimer.unref?.();
      }
      if (options.maxDurationMs !== undefined) {
        durationTimer = setTimeout(() => {
          this.log.error(
            `[pool-server] Go route ${options.outputId} exceeded maxDuration after ` +
              `${options.maxDurationMs}ms — aborting the invocation`,
          );
          fail(504, "Gateway Timeout");
        }, options.maxDurationMs);
        durationTimer.unref?.();
      }

      upstreamReq.once("response", (upstream) => {
        upstreamRes = upstream;
        clearTimeout(headTimer);
        if (settled) {
          upstream.destroy();
          return;
        }
        // writeHead, not setHeader: the pool's response wrappers (routing/middleware headers,
        // CDN cache policy) hook writeHead and must see the complete header set.
        res.writeHead(upstream.statusCode ?? 502, buildGoResponseHeaders(upstream.headers));
        // Send the head now. A streaming handler may write its first body byte much later,
        // and the client is waiting on the status line.
        res.flushHeaders();
        upstream.on("data", (chunk: Buffer) => {
          if (!res.write(chunk)) {
            upstream.pause();
            res.once("drain", () => upstream.resume());
          }
        });
        upstream.once("end", () => {
          if (settled) return;
          res.end();
          finish();
        });
        upstream.once("error", () => fail(502, "Bad Gateway"));
        // A child that dies mid-response closes the socket without an `error`.
        upstream.once("close", () => {
          if (!upstream.complete) fail(502, "Bad Gateway");
        });
      });
      upstreamReq.once("error", (error) => {
        if (settled) return;
        this.log.error(
          `[pool-server] Go route ${options.outputId} invocation failed: ${error.message}`,
        );
        fail(502, "Bad Gateway");
      });

      if (body) {
        upstreamReq.end(body);
      } else if (method === "GET" || method === "HEAD") {
        // No body to wait for: finish the upstream request now so the handler does not sit
        // on an open request stream until the client's (already complete) request "ends".
        upstreamReq.end();
        req.resume();
      } else {
        req.pipe(upstreamReq);
        req.once("error", () => fail(400, "Bad Request"));
      }
    });
  }

  /**
   * Stop the child. In-flight invocations get `drainMs` to finish first, because the generated
   * program does not handle SIGTERM: Go's default action ends the process at once, cutting
   * every open response. After that the child gets SIGTERM, then SIGKILL after `killGraceMs`.
   * Always settles within `drainMs + killGraceMs` plus scheduling slack.
   */
  async close(options: { drainMs?: number; killGraceMs?: number } = {}): Promise<void> {
    if (this.state === "closed") return;
    const drainMs = options.drainMs ?? DEFAULT_CLOSE_DRAIN_MS;
    const killGraceMs = options.killGraceMs ?? DEFAULT_CLOSE_KILL_GRACE_MS;
    this.transition("closed", "Go route process stopped");
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;

    if (this.inFlight.size > 0 && drainMs > 0) {
      await Promise.race([Promise.allSettled(this.inFlight), delayUnref(drainMs)]);
    }

    const generation = this.current;
    if (generation && !generation.exited) {
      await terminateGoChild(generation.child, {
        killGraceMs,
        isExited: () => generation.exited,
        onForceKill: () => {
          this.log.warn(
            `[pool-server] Go route process ignored SIGTERM for ${killGraceMs}ms — sending SIGKILL`,
          );
        },
      });
    }
    this.current = undefined;
    process.removeListener("exit", this.killOnExit);
  }
}
