// tests/pool-server/dispatch-proxy.test.ts
// Real-socket regression tests for proxy boundaries (external rewrite + cross-pool + loopback + edge):
// framing-header honesty, bounded timeouts, disconnect abort, hop-by-hop stripping, and trust boundaries.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createDispatcher } from "../../src/pool-server/dispatch.js";
import { applyIncomingRequestTrustBoundary } from "../../src/pool-server/server.js";
import { INTERNAL_FORWARDED_HOST_HEADER, verifyDispatchProof } from "../../src/routing-common.js";
import type { DispatcherOptions } from "../../src/pool-server/dispatch.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createConnection } from "node:net";
import dns from "node:dns";
import type { ResolveResult } from "../../src/pool-server/resolve.js";

const NEXT_REQUEST_META = Symbol.for("NextInternalRequestMeta");

const noopHandlerLoader = (has: (p: string) => boolean = () => false) =>
  ({
    load: vi.fn().mockResolvedValue(vi.fn()),
    has: vi.fn(has),
    get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
  }) as any;

const poolRoute = (
  matchedPathname: string,
  over: Partial<Extract<ResolveResult, { kind: "route" }>> = {},
): ResolveResult => ({
  kind: "route",
  pool: "api",
  matchedPathname,
  routeMatches: null,
  resolvedHeaders: undefined,
  ...over,
});

function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  return new Promise<{ server: Server; port: number }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") return reject(new Error("no address"));
      resolve({ server, port: addr.port });
    });
  });
}

async function startFront(
  resolution: ResolveResult | ((req: IncomingMessage) => ResolveResult),
  options: Partial<DispatcherOptions> = {},
) {
  const dispatcher = createDispatcher({
    handlerLoader: noopHandlerLoader(),
    poolName: "ssr",
    buildId: "test123",
    staticAssets: [],
    ...options,
  });
  return startServer((req, res) => {
    void dispatcher
      .dispatch(req, res, typeof resolution === "function" ? resolution(req) : resolution)
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(500);
          res.end();
        }
      });
  });
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => {
      s.closeAllConnections?.();
      return new Promise<void>((resolve) => s.close(() => resolve()));
    }),
  );
  vi.restoreAllMocks();
});

async function track<T extends { server: Server }>(s: Promise<T>): Promise<T> {
  const started = await s;
  servers.push(started.server);
  return started;
}

function rawRequest(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: Buffer } = {},
) {
  return new Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }>(
    (resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("request hung")), 5000);
      const req = httpRequest(
        { hostname: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: opts.headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            clearTimeout(timer);
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString(),
            });
          });
        },
      );
      req.on("error", reject);
      req.end(opts.body);
    },
  );
}

async function openAndDrop(port: number, reqPath: string, check: () => boolean): Promise<boolean> {
  const socket = createConnection({ host: "127.0.0.1", port });
  await new Promise<void>((resolve) => socket.on("connect", resolve));
  socket.write(`GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  await new Promise((r) => setTimeout(r, 70));
  socket.destroy();
  for (let i = 0; i < 40 && !check(); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

describe("external-rewrite proxy hardening", () => {
  it("drops forged GET content-length, Next revalidation credentials, and request/response hop-by-hop headers", async () => {
    let seen: IncomingMessage["headers"] = {};
    const upstream = await track(
      startServer((req, res) => {
        seen = { ...req.headers };
        res.writeHead(200, {
          "content-type": "text/plain",
          "keep-alive": "timeout=99",
          te: "trailers",
          trailer: "x-checksum",
          upgrade: "websocket",
          "x-should-survive": "yes",
        });
        res.end("upstream-ok");
      }),
    );
    const front = await track(
      startFront({
        kind: "external-rewrite",
        url: new URL(`http://127.0.0.1:${upstream.port}/api`),
      }),
    );

    const res = await rawRequest(front.port, "/api", {
      headers: {
        "content-length": "100",
        "x-prerender-revalidate": "0123456789abcdef0123456789abcdef",
        "x-prerender-revalidate-if-generated": "1",
        te: "trailers",
        connection: "keep-alive, x-hop-nominated",
        "x-hop-nominated": "secret",
        "x-kept": "yes",
      },
    });

    expect(res.status).toBe(200);
    expect(res.body).toBe("upstream-ok");
    expect(seen["content-length"]).toBeUndefined();
    expect(seen["x-prerender-revalidate"]).toBeUndefined();
    expect(seen["x-prerender-revalidate-if-generated"]).toBeUndefined();
    expect(seen["te"]).toBeUndefined();
    expect(seen["x-hop-nominated"]).toBeUndefined();
    expect(seen["connection"]).not.toContain("x-hop-nominated");
    expect(seen["x-kept"]).toBe("yes");
    expect(res.headers["keep-alive"]).not.toBe("timeout=99");
    expect(res.headers["te"]).toBeUndefined();
    expect(res.headers["trailer"]).toBeUndefined();
    expect(res.headers["upgrade"]).toBeUndefined();
    expect(res.headers["x-should-survive"]).toBe("yes");
  });

  it("restates content-length from the actual buffered body and drops transfer-encoding", async () => {
    const seen: { contentLength?: string; transferEncoding?: string; body: string } = { body: "" };
    const upstream = await track(
      startServer((req, res) => {
        seen.contentLength = req.headers["content-length"];
        seen.transferEncoding = req.headers["transfer-encoding"];
        req.on("data", (c) => (seen.body += c));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("ok");
        });
      }),
    );
    const payload = Buffer.from("buffered-payload");
    const front = await track(
      startServer((req, res) => {
        (req as unknown as Record<PropertyKey, unknown>)[NEXT_REQUEST_META] = {
          actionBody: payload,
        };
        const dispatcher = createDispatcher({
          handlerLoader: noopHandlerLoader(),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
        });
        void dispatcher
          .dispatch(req, res, {
            kind: "external-rewrite",
            url: new URL(`http://127.0.0.1:${upstream.port}/api`),
          })
          .catch(() => undefined);
      }),
    );

    const res = await rawRequest(front.port, "/api", {
      method: "POST",
      headers: { "transfer-encoding": "chunked" },
      body: payload,
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual({
      contentLength: String(payload.length),
      transferEncoding: undefined,
      body: "buffered-payload",
    });
  });

  it("504s promptly on response-head timeout and aborts the upstream request when the client disconnects", async () => {
    let upstreamSawAbort = false;
    const upstream = await track(
      startServer((req, res) => {
        const mark = () => {
          if (!req.readableEnded || !res.writableEnded) upstreamSawAbort = true;
        };
        req.on("close", mark);
        res.on("close", mark);
      }),
    );
    const ext = {
      kind: "external-rewrite" as const,
      url: new URL(`http://127.0.0.1:${upstream.port}/api`),
    };

    const timeoutFront = await track(startFront(ext, { proxyTimeoutMs: 80 }));
    const res = await fetch(`http://127.0.0.1:${timeoutFront.port}/api`);
    expect(res.status).toBe(504);
    expect(await res.text()).toBe("Gateway Timeout");

    upstreamSawAbort = false;
    const abortFront = await track(startFront(ext, { proxyTimeoutMs: 30_000 }));
    expect(await openAndDrop(abortFront.port, "/api", () => upstreamSawAbort)).toBe(true);
  });
});

describe("cross-pool proxy hardening", () => {
  function pinPoolDns() {
    const lookedUp: string[] = [];
    vi.spyOn(dns, "lookup").mockImplementation(((
      hostname: string,
      options: unknown,
      cb?: unknown,
    ) => {
      lookedUp.push(hostname);
      const opts = typeof options === "function" ? {} : (options as { all?: boolean } | undefined);
      const done = (typeof options === "function" ? options : cb) as (
        err: NodeJS.ErrnoException | null,
        address: unknown,
        family?: number,
      ) => void;
      queueMicrotask(() =>
        opts?.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4),
      );
    }) as typeof dns.lookup);
    return lookedUp;
  }

  async function startTargetPool(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
    ctx?: { skip: () => void },
  ): Promise<{ port: number }> {
    try {
      return await new Promise<{ server: Server; port: number }>((resolve, reject) => {
        const server = createServer(handler);
        server.once("error", reject);
        server.listen(3000, "127.0.0.1", () => {
          servers.push(server);
          resolve({ server, port: 3000 });
        });
      });
    } catch {
      ctx?.skip();
      throw new Error("unreachable");
    }
  }

  it("does not let a local dynamic template steal a route assigned to another pool", async (ctx) => {
    pinPoolDns();
    let targetRequests = 0;
    await startTargetPool((_req, res) => {
      targetRequests += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("from-legacy-pool");
    }, ctx);

    const localHandler = vi.fn();
    const front = await track(
      startFront(poolRoute("/legacy", { pool: "legacy" }), {
        releaseName: "rel",
        handlerLoader: {
          load: vi.fn().mockResolvedValue(localHandler),
          has: vi.fn((p: string) => p === "/[locale]"),
          get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE" }),
        } as any,
        outputIds: ["/[locale]"],
        localHandlerInvoker: vi.fn(async ({ res }) => {
          res.writeHead(500);
          res.end("wrong-local-template");
        }),
      }),
    );

    const response = await fetch(`http://127.0.0.1:${front.port}/legacy`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("from-legacy-pool");
    expect(targetRequests).toBe(1);
    expect(localHandler).not.toHaveBeenCalled();
  });

  it("applies resolvedHeaders once (front wrapper only), forwards invoke-path/query, and sanitizes over-long pool DNS hostnames", async (ctx) => {
    const lookedUp = pinPoolDns();
    let seenHeaders: IncomingMessage["headers"] = {};
    let seenUrl: string | undefined;
    await startTargetPool((req, res) => {
      seenHeaders = { ...req.headers };
      seenUrl = req.url;
      res.writeHead(200, { "content-type": "text/plain", "set-cookie": "app=2; Path=/" });
      res.end("from-target-pool");
    }, ctx);

    const front = await track(
      startFront(
        poolRoute("/api/thing", {
          resolvedHeaders: new Headers({
            "x-from-next-config": "present",
            "cache-control": "public, max-age=60",
            "set-cookie": "mw=1; Path=/",
          }),
          invokePath: "/api/thing?item=one&item=two",
          invocationQuery: { item: ["one", "two"] },
        }),
        { releaseName: "rel", internalSecret: "shared-secret" },
      ),
    );

    const res = await fetch(`http://127.0.0.1:${front.port}/rewrite-source`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("from-target-pool");
    expect(seenHeaders["x-resolved-headers"]).toBeUndefined();
    expect(res.headers.get("x-from-next-config")).toBe("present");
    expect(res.headers.getSetCookie()).toEqual(
      expect.arrayContaining(["mw=1; Path=/", "app=2; Path=/"]),
    );
    expect(res.headers.getSetCookie()).toHaveLength(2);
    expect(seenUrl).toBe("/rewrite-source");
    expect(seenHeaders["x-invoke-path"]).toBe("/api/thing?item=one&item=two");
    expect(JSON.parse(String(seenHeaders["x-invoke-query"] ?? "null"))).toEqual({
      item: ["one", "two"],
    });
    expect(lookedUp).toContain("rel-api-test123");

    const longPiece = "p".repeat(50);
    const longFront = await track(
      startFront(poolRoute("/x", { pool: longPiece }), {
        releaseName: `rel-${longPiece}`,
        buildId: "b".repeat(30),
      }),
    );
    expect((await fetch(`http://127.0.0.1:${longFront.port}/x`)).status).toBe(200);
    const longHost = lookedUp.find((h) => h.startsWith("rel-p"));
    expect(longHost).toBeDefined();
    expect(longHost!.length).toBeLessThanOrEqual(63);
    expect(longHost!.endsWith("-")).toBe(false);
  });

  it("carries a differing trusted public host across a cross-pool hop via x-adapter-k8s-forwarded-host and never promotes spoofed values", async (ctx) => {
    pinPoolDns();
    const secret = "cross-pool-forwarded-host-secret";
    const observed: Array<Record<string, unknown>> = [];
    await startTargetPool((req, res) => {
      const rawOverride = req.headers[INTERNAL_FORWARDED_HOST_HEADER];
      const trusted = applyIncomingRequestTrustBoundary(req, { internalSecret: secret });
      observed.push({
        rawOverride,
        trusted,
        finalForwardedHost: req.headers["x-forwarded-host"],
        finalOverride: req.headers[INTERNAL_FORWARDED_HOST_HEADER],
      });
      res.writeHead(200);
      res.end("ok");
    }, ctx);

    const optInFront = await track(
      startFront(poolRoute("/api/thing"), {
        releaseName: "rel",
        internalSecret: secret,
        trustForwardedHost: true,
      }),
    );
    expect(
      (
        await fetch(`http://127.0.0.1:${optInFront.port}/api/thing`, {
          headers: { "x-forwarded-host": "public.example.com:8443, proxy.internal" },
        })
      ).status,
    ).toBe(200);
    expect(observed[0]).toEqual({
      rawOverride: "public.example.com:8443",
      trusted: true,
      finalForwardedHost: "public.example.com:8443",
      finalOverride: undefined,
    });

    const defaultFront = await track(
      startFront(poolRoute("/api/thing"), { releaseName: "rel", internalSecret: secret }),
    );
    expect(
      (
        await fetch(`http://127.0.0.1:${defaultFront.port}/api/thing`, {
          headers: { "x-forwarded-host": "spoofed.example" },
        })
      ).status,
    ).toBe(200);
    expect(observed[1]).toEqual({
      rawOverride: undefined,
      trusted: true,
      finalForwardedHost: `127.0.0.1:${defaultFront.port}`,
      finalOverride: undefined,
    });
  });

  it("S15: forwards only the dispatch headers this hop asserts, authenticated by HMAC proof (never raw secret)", async (ctx) => {
    pinPoolDns();
    let seen: Record<string, string | string[] | undefined> = {};
    await startTargetPool((req, res) => {
      seen = { ...req.headers };
      res.writeHead(200);
      res.end("ok");
    }, ctx);

    const front = await track(
      startFront(
        poolRoute("/api/thing", {
          middlewareRequestHeaders: new Headers({
            "x-resolved-headers": '{"set-cookie":"admin=1"}',
            "x-upstream-pool": "someone-else",
            "x-nextjs-ppr": "1",
            "x-mw-request-headers": '{"cookie":"stolen"}',
          }),
        }),
        { releaseName: "rel", internalSecret: "shared-secret" },
      ),
    );

    expect((await fetch(`http://127.0.0.1:${front.port}/api/thing`)).status).toBe(200);
    for (const forbidden of [
      "x-resolved-headers",
      "x-upstream-pool",
      "x-nextjs-ppr",
      "x-mw-request-headers",
      "x-route-matches",
      "x-internal-secret",
    ]) {
      expect(seen[forbidden]).toBeUndefined();
    }
    expect(seen["x-output-id"]).toBe("/api/thing");
    expect(seen["x-mw-evaluated"]).toBe("ran");

    const proof = seen["x-internal-dispatch-proof"] as string;
    expect(typeof proof).toBe("string");
    expect(
      verifyDispatchProof(
        "shared-secret",
        { method: "GET", target: "/api/thing", headers: seen },
        proof,
      ).trusted,
    ).toBe(true);
    expect(
      verifyDispatchProof(
        "shared-secret",
        { method: "GET", target: "/api/thing", headers: { ...seen, host: "tenant-b.example.com" } },
        proof,
      ).trusted,
    ).toBe(false);
  });

  it("drops forged GET content-length and strips hop-by-hop headers while keeping dispatch headers", async (ctx) => {
    pinPoolDns();
    let seen: IncomingMessage["headers"] = {};
    await startTargetPool((req, res) => {
      seen = { ...req.headers };
      res.writeHead(200);
      res.end("ok");
    }, ctx);

    const front = await track(startFront(poolRoute("/api/thing")));
    const res = await rawRequest(front.port, "/api/thing", {
      headers: {
        "content-length": "100",
        te: "trailers",
        connection: "keep-alive, x-hop-nominated",
        "x-hop-nominated": "secret",
        "x-normal": "keep",
      },
    });
    expect(res.status).toBe(200);
    expect(seen["content-length"]).toBeUndefined();
    expect(seen["te"]).toBeUndefined();
    expect(seen["x-hop-nominated"]).toBeUndefined();
    expect(seen["connection"]).not.toContain("x-hop-nominated");
    expect(seen["x-normal"]).toBe("keep");
    expect(seen["x-output-id"]).toBe("/api/thing");
  });

  it("enforces response-head deadlines (route > pool > default, immune to 100 Continue) while allowing mid-stream stalls", async (ctx) => {
    pinPoolDns();
    await startTargetPool((req, res) => {
      if (req.url === "/api/stream") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("first-");
        setTimeout(() => res.end("second"), 220);
        return;
      }
      if (req.url === "/api/informational") {
        const timer = setInterval(() => res.writeContinue(), 20);
        res.on("close", () => clearInterval(timer));
        return;
      }
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end("late");
        }
      }, 250);
    }, ctx);

    const defaultFront = await track(
      startFront((req) => poolRoute(req.url ?? "/api/never"), { handlerTimeoutMs: 80 }),
    );
    const [timeoutRes, infoRes, streamRes] = await Promise.all([
      fetch(`http://127.0.0.1:${defaultFront.port}/api/never`),
      fetch(`http://127.0.0.1:${defaultFront.port}/api/informational`),
      fetch(`http://127.0.0.1:${defaultFront.port}/api/stream`),
    ]);
    expect(timeoutRes.status).toBe(504);
    expect(await timeoutRes.text()).toBe("Gateway Timeout");
    expect(infoRes.status).toBe(504);
    expect(streamRes.status).toBe(200);
    expect(await streamRes.text()).toBe("first-second");

    const routeFront = await track(
      startFront(poolRoute("/api/route-budget"), {
        handlerTimeoutMs: 2_000,
        poolResponseHeadTimeouts: { api: 1_000 },
        routeExecutionTimeouts: { "/api/route-budget": 80 },
      }),
    );
    expect((await fetch(`http://127.0.0.1:${routeFront.port}/api/route-budget`)).status).toBe(504);

    const poolFront = await track(
      startFront(poolRoute("/api/pool-budget"), {
        handlerTimeoutMs: 2_000,
        poolResponseHeadTimeouts: { api: 80 },
      }),
    );
    expect((await fetch(`http://127.0.0.1:${poolFront.port}/api/pool-budget`)).status).toBe(504);
  });

  it("preserves an existing trusted execution deadline and clamps it to the target route maxDuration", async (ctx) => {
    pinPoolDns();
    const seenDeadlines: string[] = [];
    await startTargetPool((req, res) => {
      seenDeadlines.push(String(req.headers["x-adapter-k8s-execution-deadline"] ?? ""));
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end("late");
        }
      }, 250);
    }, ctx);

    const deadlineAt = Date.now() + 80;
    const sharedFront = await track(
      startFront(poolRoute("/api/shared-budget", { executionDeadlineAt: deadlineAt }), {
        handlerTimeoutMs: 2_000,
      }),
    );
    expect((await fetch(`http://127.0.0.1:${sharedFront.port}/api/shared-budget`)).status).toBe(
      504,
    );
    expect(seenDeadlines[0]).toBe(String(deadlineAt));

    const farFuture = Date.now() + 60_000;
    const started = Date.now();
    const clampedFront = await track(
      startFront(poolRoute("/api/clamped", { executionDeadlineAt: farFuture }), {
        handlerTimeoutMs: 2_000,
        routeExecutionTimeouts: { "/api/clamped": 80 },
      }),
    );
    expect((await fetch(`http://127.0.0.1:${clampedFront.port}/api/clamped`)).status).toBe(504);
    expect(Number(seenDeadlines[1])).toBeLessThanOrEqual(started + 250);
    expect(Number(seenDeadlines[1])).toBeLessThan(farFuture);
  });

  it("tears down cross-pool proxy cleanly on client abort without logging a pool error", async (ctx) => {
    pinPoolDns();
    let targetSawAbort = false;
    await startTargetPool((req, res) => {
      const mark = () => {
        if (!res.writableEnded) targetSawAbort = true;
      };
      req.on("close", mark);
      res.on("close", mark);
    }, ctx);

    const front = await track(startFront(poolRoute("/api/slow"), { proxyTimeoutMs: 30_000 }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(await openAndDrop(front.port, "/api/slow", () => targetSawAbort)).toBe(true);
    expect(errorSpy.mock.calls.some((call) => String(call[0]).includes("cross-pool proxy"))).toBe(
      false,
    );
  });
});

describe("loopback & edge handler hardening", () => {
  it("cancels the loopback request when the client disconnects mid-invocation", async () => {
    let handlerSawAbort = false;
    const handler = vi.fn((innerReq: IncomingMessage, innerRes: ServerResponse) => {
      const mark = () => {
        if (!innerRes.writableEnded) handlerSawAbort = true;
      };
      innerReq.on("close", mark);
      innerRes.on("close", mark);
    });
    const front = await track(
      startFront(poolRoute("/slow", { pool: "ssr" }), {
        handlerLoader: {
          load: vi.fn().mockResolvedValue(handler),
          has: vi.fn().mockReturnValue(true),
          get: vi.fn().mockReturnValue({ runtime: "nodejs" }),
        } as any,
      }),
    );
    expect(await openAndDrop(front.port, "/slow", () => handlerSawAbort)).toBe(true);
  });

  it("504s silent edge runners, enforces maxDuration mid-stream, and terminates cleanly when edge body stream throws", async () => {
    let edgeMode: "never" | "stream" | "error" = "never";
    const edgeRouteRunner = vi.fn(async () => {
      if (edgeMode === "never") return new Promise<never>(() => undefined);
      if (edgeMode === "stream") {
        return {
          waitUntil: Promise.resolve(),
          response: new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("first"));
                setTimeout(() => controller.close(), 400);
              },
            }),
          ),
        };
      }
      return {
        waitUntil: Promise.resolve(),
        response: new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("first-chunk"));
              controller.error(new Error("edge stream exploded"));
            },
          }),
          { status: 200, headers: { "content-type": "text/plain" } },
        ),
      };
    });

    const front = await track(
      startFront((req) => poolRoute(req.url ?? "/edge-never", { pool: "ssr" }), {
        handlerLoader: {
          load: vi.fn().mockResolvedValue(vi.fn()),
          has: vi.fn().mockReturnValue(true),
          get: vi.fn().mockReturnValue({ runtime: "edge", type: "APP_ROUTE", filePath: "edge.js" }),
        } as any,
        handlerTimeoutMs: 80,
        routeExecutionTimeouts: { "/edge-stream": 80 },
        edgeRouteRunner: edgeRouteRunner as any,
      }),
    );

    edgeMode = "never";
    const silentRes = await fetch(`http://127.0.0.1:${front.port}/edge-never`);
    expect(silentRes.status).toBe(504);
    expect(await silentRes.text()).toBe("Gateway Timeout");

    edgeMode = "stream";
    const streamOutcome = await fetch(`http://127.0.0.1:${front.port}/edge-stream`)
      .then((r) => r.text())
      .then(() => "completed" as const)
      .catch(() => "reset" as const);
    expect(streamOutcome).toBe("reset");

    edgeMode = "error";
    const errOutcome = await Promise.race([
      fetch(`http://127.0.0.1:${front.port}/edge-error`)
        .then(async (r) => {
          await r.text();
          return "completed" as const;
        })
        .catch(() => "reset" as const),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 3000)),
    ]);
    expect(errOutcome).toBe("reset");
  });
});
