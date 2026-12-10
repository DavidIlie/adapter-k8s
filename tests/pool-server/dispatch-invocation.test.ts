// tests/pool-server/dispatch-invocation.test.ts
// Regression tests for the handler-invocation boundary (loopback invocation +
// response relay), covering the live-deploy regressions:
//  1. requestMeta.initURL must carry the real public scheme (x-forwarded-proto) —
//     a hardcoded http:// made every absolute App Route redirect escape to http.
//  2. A rewrite's invocation target must NOT become the loopback request URL. Generated
//     entrypoints derive `req.url` / `request.nextUrl` / `resolvedAsPath` from
//     `new URL(innerReq.url, initURL)`, and `next start` hands them the PUBLIC url
//     (BaseServer: `request.url = initURL.pathname + initURL.search`), carrying the
//     rewrite target only through requestMeta. Passing the destination made req.url,
//     router.asPath and usePathname all report the rewrite destination. The single
//     exception is an App ROUTE handler, whose search params have no requestMeta
//     channel at all — the rewrite query folds onto the PUBLIC pathname there.
//  3. The same HTTP field must not be forwarded twice: on a shared-cache miss the
//     generated app-page template appends captured entry headers onto a response
//     whose streaming render already set them (duplicate identical `link` doubled
//     React's reactMaxHeadersLength budget at the client).
//  4. `x-nextjs-prerender`-marked responses must get the adapter's CDN cache policy —
//     an s-maxage=31536000 leak was stored untagged by Cloud CDN for a year and
//     tag-based cutover invalidation could never purge it (M13, stamping side).
//  5. PPR ownership must distinguish injected shells, runtime capture, unresolved root
//     params, and requests that cannot be resumed at the adapter boundary.
import { describe, it, expect, vi, afterEach } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import {
  createDispatcher,
  extractRouteParams,
  invokeLocalHandlerOverHttp,
} from "../../src/pool-server/dispatch.js";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ResolveResult } from "../../src/pool-server/resolve.js";

type NodeHandler = (req: IncomingMessage, res: ServerResponse, ctx: any) => unknown;

function mockReq(
  url: string,
  headers: Record<string, string> = {},
  method: string = "GET",
): IncomingMessage {
  return {
    url,
    method,
    headers: { host: "app.example.com", ...headers },
    pipe: vi.fn(),
  } as unknown as IncomingMessage;
}

function mockRes(): ServerResponse & {
  _status: number;
  _headers: Record<string, string | string[]>;
  _body: string;
  _ended: boolean;
} {
  const res = {
    _status: 200,
    _headers: {} as Record<string, string | string[]>,
    _body: "",
    _ended: false,
    writeHead(status: number, headers?: Record<string, string | string[]>) {
      res._status = status;
      if (headers) Object.assign(res._headers, headers);
      return res;
    },
    setHeader(key: string, value: string) {
      res._headers[key] = value;
      return res;
    },
    write(chunk: Buffer | string) {
      res._body += chunk.toString();
      return true;
    },
    end(body?: Buffer | string) {
      if (body) res._body += body.toString();
      res._ended = true;
    },
    headersSent: false,
    writableEnded: false,
    destroyed: false,
  };
  return res as unknown as ServerResponse & typeof res;
}

function handlerLoaderFor(pathname: string, handler: NodeHandler, type = "APP_ROUTE") {
  return {
    load: vi.fn().mockResolvedValue(handler),
    has: vi.fn((p: string) => p === pathname),
    get: vi.fn().mockReturnValue({ runtime: "nodejs", type, filePath: "x.js" }),
  } as any;
}

function routeResolution(overrides: Partial<Extract<ResolveResult, { kind: "route" }>> = {}) {
  return {
    kind: "route",
    pool: "ssr",
    matchedPathname: "/api/echo",
    routeMatches: null,
    resolvedHeaders: undefined,
    ...overrides,
  } as ResolveResult;
}

function makeDispatcher(handler: NodeHandler, options: Record<string, unknown> = {}) {
  return createDispatcher({
    handlerLoader: handlerLoaderFor("/api/echo", handler),
    poolName: "ssr",
    buildId: "test123",
    staticAssets: [],
    ...options,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("local handler loopback listener", () => {
  it("reuses one process-level listener while isolating sockets per invocation", async () => {
    const listenerPorts: number[] = [];
    const peerPorts: number[] = [];
    const handler: NodeHandler = (req, res) => {
      listenerPorts.push(req.socket.localPort!);
      peerPorts.push(req.socket.remotePort!);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    };

    for (let invocation = 0; invocation < 3; invocation++) {
      await invokeLocalHandlerOverHttp({
        handler: handler as never,
        req: mockReq(`/reuse-${invocation}`),
        res: mockRes(),
        matchedPathname: "/[slug]",
        routeMatches: { slug: `reuse-${invocation}` },
        bufferedBody: undefined,
      });
    }

    expect(listenerPorts).toHaveLength(3);
    expect(new Set(listenerPorts)).toHaveLength(1);
    expect(new Set(peerPorts)).toHaveLength(3);
  });

  it("strips client Connection: close from the internal loopback hop", async () => {
    const seenConnection: (string | undefined)[] = [];
    const handler: NodeHandler = (req, res) => {
      seenConnection.push(req.headers.connection);
      res.end("ok");
    };
    for (let invocation = 0; invocation < 3; invocation++) {
      const req = mockReq(`/close-${invocation}`);
      req.headers.connection = "close";
      await invokeLocalHandlerOverHttp({
        handler: handler as never,
        req,
        res: mockRes(),
        matchedPathname: "/[slug]",
        routeMatches: { slug: `close-${invocation}` },
        bufferedBody: undefined,
      });
    }
    expect(seenConnection).not.toContain("close");
  });

  it("answers a client's Connection: close with close, never the loopback hop's keep-alive", async () => {
    // The other half of the test above: the loopback response now says keep-alive, and relaying
    // that field told a client that asked for `close` its socket stayed open. Node honors a
    // relayed `Connection: keep-alive`, so the socket stayed open, and llhttp rejects the client's
    // next request on it ("data after Connection: close") with a bare 400 — every second
    // router-act request in the Next e2e suites (which force `connection: close`) failed so.
    const handler: NodeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    };
    const outer = createServer((req, res) => {
      void invokeLocalHandlerOverHttp({
        handler: handler as never,
        req,
        res,
        matchedPathname: "/[slug]",
        routeMatches: { slug: "hop" },
        bufferedBody: undefined,
      });
    });
    await new Promise<void>((resolve) => outer.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = outer.address() as AddressInfo;
      const response = await new Promise<{ headers: IncomingMessage["headers"]; body: string }>(
        (resolve, reject) => {
          const clientReq = httpRequest(
            {
              host: "127.0.0.1",
              port,
              path: "/hop",
              headers: { connection: "close" },
              agent: false,
            },
            (clientRes) => {
              let body = "";
              clientRes.setEncoding("utf8");
              clientRes.on("data", (chunk: string) => (body += chunk));
              clientRes.on("end", () => resolve({ headers: clientRes.headers, body }));
            },
          );
          clientReq.on("error", reject);
          clientReq.end();
        },
      );
      expect(response.body).toBe("ok");
      expect(response.headers.connection).toBe("close");
      expect(response.headers["keep-alive"]).toBeUndefined();
    } finally {
      outer.closeAllConnections();
      await new Promise<void>((resolve) => outer.close(() => resolve()));
    }
  });

  async function relayOnce(
    handler: NodeHandler,
    clientHeaders: Record<string, string> = {},
  ): Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }> {
    const outer = createServer((req, res) => {
      void invokeLocalHandlerOverHttp({
        handler: handler as never,
        req,
        res,
        matchedPathname: "/[slug]",
        routeMatches: { slug: "hop" },
        bufferedBody: undefined,
      });
    });
    await new Promise<void>((resolve) => outer.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = outer.address() as AddressInfo;
      return await new Promise((resolve, reject) => {
        const clientReq = httpRequest(
          { host: "127.0.0.1", port, path: "/hop", headers: clientHeaders, agent: false },
          (clientRes) => {
            let body = "";
            clientRes.setEncoding("utf8");
            clientRes.on("data", (chunk: string) => (body += chunk));
            clientRes.on("end", () =>
              resolve({ status: clientRes.statusCode ?? 0, headers: clientRes.headers, body }),
            );
          },
        );
        clientReq.on("error", reject);
        clientReq.end();
      });
    } finally {
      outer.closeAllConnections();
      await new Promise<void>((resolve) => outer.close(() => resolve()));
    }
  }

  it("keeps Upgrade on a 426 (RFC 9110 §15.5.22) while stripping other hop-by-hop fields", async () => {
    const response = await relayOnce((_req, res) => {
      res.writeHead(426, { upgrade: "websocket", "content-type": "text/plain" });
      res.end("Upgrade Required");
    });
    expect(response.status).toBe(426);
    expect(response.headers.upgrade).toBe("websocket");
    expect(response.body).toBe("Upgrade Required");
  });

  it("drops Upgrade on non-426 responses", async () => {
    const response = await relayOnce((_req, res) => {
      res.writeHead(200, { upgrade: "websocket", "content-type": "text/plain" });
      res.end("ok");
    });
    expect(response.headers.upgrade).toBeUndefined();
  });

  it("honours an app's own Connection: close, like next start", async () => {
    const response = await relayOnce(
      (_req, res) => {
        res.writeHead(200, { connection: "close", "content-type": "text/plain" });
        res.end("ok");
      },
      { connection: "keep-alive" },
    );
    expect(response.body).toBe("ok");
    expect(response.headers.connection).toBe("close");
  });

  it.each([
    ["next-action header", { "next-action": "action-id-1", "content-type": "text/plain" }],
    ["multipart/form-data", { "content-type": "multipart/form-data; boundary=----abc" }],
    [
      "application/x-www-form-urlencoded",
      { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    ],
  ])(
    "keeps possible Server Action connections (%s) invocation-scoped",
    async (_label, actionHeaders) => {
      const peerPorts: number[] = [];
      const handler: NodeHandler = (req, res) => {
        peerPorts.push(req.socket.remotePort!);
        res.end("ok");
      };

      for (let invocation = 0; invocation < 3; invocation++) {
        await invokeLocalHandlerOverHttp({
          handler: handler as never,
          req: mockReq(`/action-${invocation}`, actionHeaders, "POST"),
          res: mockRes(),
          matchedPathname: "/action",
          routeMatches: null,
          bufferedBody: Buffer.from("payload"),
        });
      }

      // Generated action entrypoints attach request-body state to their socket. Never let a later
      // action inherit it; this is the boundary the app-action-size-limit fixture regressed.
      expect(new Set(peerPorts)).toHaveLength(3);
    },
  );

  it("delivers non-action JSON/API mutations cleanly on isolated loopback sockets", async () => {
    const peerPorts: number[] = [];
    const seenBodies: string[] = [];
    const handler: NodeHandler = async (req, res) => {
      peerPorts.push(req.socket.remotePort!);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      seenBodies.push(`${req.method}:${Buffer.concat(chunks).toString("utf8")}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    };

    for (const [method, body] of [
      ["POST", '{"step":1}'],
      ["PUT", '{"step":2}'],
      ["PATCH", '{"step":3}'],
      ["DELETE", ""],
    ] as const) {
      const res = mockRes();
      await invokeLocalHandlerOverHttp({
        handler: handler as never,
        req: mockReq("/api/items", { "content-type": "application/json" }, method),
        res,
        matchedPathname: "/api/items",
        routeMatches: null,
        bufferedBody: Buffer.from(body),
      });
      expect(res._body).toBe('{"ok":true}');
    }

    expect(seenBodies).toEqual([
      'POST:{"step":1}',
      'PUT:{"step":2}',
      'PATCH:{"step":3}',
      "DELETE:",
    ]);
    expect(new Set(peerPorts)).toHaveLength(4);
  });

  it("preserves hop-by-hop, Connection: close, and 426 Upgrade semantics on POST requests", async () => {
    let reqCount = 0;
    const outer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const idx = reqCount++;
        void invokeLocalHandlerOverHttp({
          handler: (async (innerReq: IncomingMessage, innerRes: ServerResponse) => {
            for await (const _ of innerReq) {
              // drain
            }
            if (idx === 0) {
              innerRes.writeHead(200, { upgrade: "websocket", "content-type": "text/plain" });
              innerRes.end("first");
            } else if (idx === 1) {
              innerRes.writeHead(426, { upgrade: "websocket", "content-type": "text/plain" });
              innerRes.end("upgrade");
            } else {
              innerRes.writeHead(200, { connection: "close", "content-type": "text/plain" });
              innerRes.end("closing");
            }
          }) as never,
          req,
          res,
          matchedPathname: "/api/hop",
          routeMatches: null,
          bufferedBody: Buffer.concat(chunks),
        });
      });
    });
    await new Promise<void>((resolve) => outer.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = outer.address() as AddressInfo;
      const sendPost = (headers: Record<string, string>, body: string) =>
        new Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }>(
          (resolve, reject) => {
            const clientReq = httpRequest(
              {
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/api/hop",
                headers: {
                  "content-type": "application/json",
                  "content-length": String(Buffer.byteLength(body)),
                  ...headers,
                },
                agent: false,
              },
              (clientRes) => {
                let text = "";
                clientRes.setEncoding("utf8");
                clientRes.on("data", (c: string) => (text += c));
                clientRes.on("end", () =>
                  resolve({
                    status: clientRes.statusCode ?? 0,
                    headers: clientRes.headers,
                    body: text,
                  }),
                );
              },
            );
            clientReq.on("error", reject);
            clientReq.end(body);
          },
        );

      const r0 = await sendPost({ connection: "close" }, '{"n":0}');
      expect(r0.status).toBe(200);
      expect(r0.headers.connection).toBe("close");
      expect(r0.headers["keep-alive"]).toBeUndefined();
      expect(r0.headers.upgrade).toBeUndefined();

      const r1 = await sendPost({ connection: "keep-alive" }, '{"n":1}');
      expect(r1.status).toBe(426);
      expect(r1.headers.upgrade).toBe("websocket");

      const r2 = await sendPost({ connection: "keep-alive" }, '{"n":2}');
      expect(r2.status).toBe(200);
      expect(r2.headers.connection).toBe("close");
    } finally {
      outer.closeAllConnections();
      await new Promise<void>((resolve) => outer.close(() => resolve()));
    }
  });

  it("drops a mutation socket when the handler pauses mid-body or aborts early, without poisoning the next POST", async () => {
    const peerPorts: number[] = [];
    const earlyRes = mockRes();
    await invokeLocalHandlerOverHttp({
      handler: ((req: IncomingMessage, innerRes: ServerResponse) => {
        peerPorts.push(req.socket.remotePort!);
        req.once("data", () => {
          req.pause();
          innerRes.writeHead(413);
          innerRes.end("too large");
        });
      }) as never,
      req: mockReq("/api/upload", { "content-type": "application/octet-stream" }, "POST"),
      res: earlyRes,
      matchedPathname: "/api/upload",
      routeMatches: null,
      bufferedBody: Buffer.alloc(512 * 1024, "a"),
      handlerTimeoutMs: 1_000,
    });
    expect(earlyRes._status).toBe(413);

    let nextBody = "";
    const nextRes = mockRes();
    await invokeLocalHandlerOverHttp({
      handler: (async (req: IncomingMessage, innerRes: ServerResponse) => {
        peerPorts.push(req.socket.remotePort!);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        nextBody = Buffer.concat(chunks).toString("utf8");
        innerRes.end("clean");
      }) as never,
      req: mockReq("/api/next", { "content-type": "application/json" }, "POST"),
      res: nextRes,
      matchedPathname: "/api/next",
      routeMatches: null,
      bufferedBody: Buffer.from('{"clean":true}'),
      handlerTimeoutMs: 1_000,
    });

    expect(nextRes._body).toBe("clean");
    expect(nextBody).toBe('{"clean":true}');
    expect(peerPorts[1]).not.toBe(peerPorts[0]);
  });

  it("handles outer-client disconnect mid-POST and response backpressure without poisoning reuse", async () => {
    const peerPorts: number[] = [];
    // 1. Aborted POST: outer res emits close before handler responds.
    const { EventEmitter } = await import("node:events");
    const abortingRes = Object.assign(new EventEmitter(), mockRes());
    let releaseStuckHandler!: () => void;
    const stuckDone = new Promise<void>((resolve) => {
      releaseStuckHandler = resolve;
    });
    const abortedInvocation = invokeLocalHandlerOverHttp({
      handler: ((req: IncomingMessage, innerRes: ServerResponse) => {
        peerPorts.push(req.socket.remotePort!);
        void stuckDone.then(() => {
          if (!innerRes.writableEnded && !innerRes.destroyed) innerRes.end("late");
        });
      }) as never,
      req: mockReq("/api/slow", { "content-type": "application/json" }, "POST"),
      res: abortingRes as unknown as ServerResponse,
      matchedPathname: "/api/slow",
      routeMatches: null,
      bufferedBody: Buffer.from('{"slow":true}'),
      handlerTimeoutMs: 1_000,
    });
    await new Promise((r) => setTimeout(r, 15));
    abortingRes.emit("close");
    await abortedInvocation.catch(() => {});
    releaseStuckHandler();

    // 2. Next POST with backpressure (outer write returns false and drains asynchronously).
    const backpressureBase = mockRes();
    const backpressureRes = Object.assign(new EventEmitter(), backpressureBase);
    let drainWaits = 0;
    backpressureRes.write = (chunk: Buffer | string) => {
      backpressureBase.write(chunk);
      if (drainWaits === 0) {
        drainWaits++;
        setTimeout(() => backpressureRes.emit("drain"), 5);
        return false;
      }
      return true;
    };
    await invokeLocalHandlerOverHttp({
      handler: (async (req: IncomingMessage, innerRes: ServerResponse) => {
        peerPorts.push(req.socket.remotePort!);
        for await (const _ of req) {
          // drain
        }
        innerRes.writeHead(200, { "content-type": "text/plain" });
        innerRes.write("chunk-1-");
        await new Promise((r) => setTimeout(r, 10));
        innerRes.end("chunk-2");
      }) as never,
      req: mockReq("/api/stream", { "content-type": "application/json" }, "POST"),
      res: backpressureRes as unknown as ServerResponse,
      matchedPathname: "/api/stream",
      routeMatches: null,
      bufferedBody: Buffer.from('{"stream":true}'),
      handlerTimeoutMs: 1_000,
    });
    expect(drainWaits).toBe(1);
    expect(backpressureBase._body).toBe("chunk-1-chunk-2");
    expect(peerPorts[1]).not.toBe(peerPorts[0]);

    // 3. Follow-up POST reuses the healthy socket from request 2.
    const followUpRes = mockRes();
    await invokeLocalHandlerOverHttp({
      handler: (async (req: IncomingMessage, innerRes: ServerResponse) => {
        peerPorts.push(req.socket.remotePort!);
        for await (const _ of req) {
          // drain
        }
        innerRes.end("reused");
      }) as never,
      req: mockReq("/api/after", { "content-type": "application/json" }, "POST"),
      res: followUpRes,
      matchedPathname: "/api/after",
      routeMatches: null,
      bufferedBody: Buffer.from('{"ok":1}'),
      handlerTimeoutMs: 1_000,
    });
    expect(followUpRes._body).toBe("reused");
    expect(new Set(peerPorts)).toHaveLength(3);
  });

  for (const method of ["POST", "GET"] as const) {
    it(`isolates subsequent requests after an over-long response body (${method})`, async () => {
      // A handler declaring Content-Length: 5 and writing extra bytes leaves a tail on the
      // loopback socket after the client considers the response complete. Bidirectional byte
      // accounting in CheckedLoopbackAgent must discard that socket on BOTH read and mutation
      // pools so subsequent requests neither receive injected bytes nor hit ECONNRESET.
      const smuggled =
        "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\nset-cookie: sid=attacker\r\ncontent-length: 6\r\n\r\nPWNED!";
      const pad = "\r\n".repeat(4 * 1024 * 1024);
      const ports: number[] = [];
      const body = method === "POST" ? Buffer.from('{"a":1}') : undefined;
      const headers: Record<string, string> =
        method === "POST" ? { "content-type": "application/json" } : {};

      const drainReq = async (req: IncomingMessage): Promise<void> => {
        for await (const _ of req) {
          // drain
        }
      };

      const victimRes = mockRes();
      let victimPromise: Promise<void> | undefined;
      const attackerBase = mockRes();
      const origEnd = attackerBase.end;
      attackerBase.end = ((chunk?: Buffer | string) => {
        origEnd(chunk);
        // Launch the victim right as the attacker's declared response finishes while the 8 MB
        // over-long tail is still in flight on the loopback socket.
        setImmediate(() => {
          victimPromise = invokeLocalHandlerOverHttp({
            handler: (async (innerReq: IncomingMessage, innerRes: ServerResponse) => {
              ports.push(innerReq.socket.remotePort!);
              await drainReq(innerReq);
              innerRes.writeHead(200, { "content-type": "text/plain" });
              innerRes.end("private-for-victim");
            }) as never,
            req: mockReq("/api/victim", headers, method),
            res: victimRes,
            matchedPathname: "/api/victim",
            routeMatches: null,
            bufferedBody: body,
            handlerTimeoutMs: 3_000,
          });
        });
      }) as typeof attackerBase.end;

      await invokeLocalHandlerOverHttp({
        handler: (async (innerReq: IncomingMessage, innerRes: ServerResponse) => {
          ports.push(innerReq.socket.remotePort!);
          await drainReq(innerReq);
          innerRes.writeHead(200, { "content-length": "5", "content-type": "text/plain" });
          innerRes.end(`AAAAA${pad}${smuggled}`);
        }) as never,
        req: mockReq("/api/attacker", headers, method),
        res: attackerBase,
        matchedPathname: "/api/attacker",
        routeMatches: null,
        bufferedBody: body,
        handlerTimeoutMs: 3_000,
      });

      await new Promise((r) => setTimeout(r, 20));
      await victimPromise!;

      const thirdRes = mockRes();
      await invokeLocalHandlerOverHttp({
        handler: (async (innerReq: IncomingMessage, innerRes: ServerResponse) => {
          ports.push(innerReq.socket.remotePort!);
          await drainReq(innerReq);
          innerRes.writeHead(200, { "content-type": "text/plain" });
          innerRes.end("private-for-third");
        }) as never,
        req: mockReq("/api/third", headers, method),
        res: thirdRes,
        matchedPathname: "/api/third",
        routeMatches: null,
        bufferedBody: body,
        handlerTimeoutMs: 3_000,
      });

      expect(attackerBase._body).toBe("AAAAA");
      expect(victimRes._body).toBe("private-for-victim");
      expect(victimRes._headers["set-cookie"]).toBeUndefined();
      expect(thirdRes._body).toBe("private-for-third");
      expect(new Set(ports)).toHaveLength(3);
    });

    it.each(["end", "pause"] as const)(
      `isolates subsequent ${method} requests when a handler %s()s its socket after responding`,
      async (mutation) => {
        const body = method === "POST" ? Buffer.from("{}") : undefined;
        const headers: Record<string, string> =
          method === "POST" ? { "content-type": "application/json" } : {};
        await invokeLocalHandlerOverHttp({
          handler: (async (innerReq: IncomingMessage, innerRes: ServerResponse) => {
            for await (const _ of innerReq) {
              // drain
            }
            innerRes.end("a");
            if (mutation === "end") innerReq.socket.end();
            else innerReq.socket.pause();
          }) as never,
          req: mockReq(`/api/${mutation}-a`, headers, method),
          res: mockRes(),
          matchedPathname: `/api/${mutation}-a`,
          routeMatches: null,
          bufferedBody: body,
          handlerTimeoutMs: 3_000,
        });
        const nextRes = mockRes();
        await invokeLocalHandlerOverHttp({
          handler: (async (innerReq: IncomingMessage, innerRes: ServerResponse) => {
            for await (const _ of innerReq) {
              // drain
            }
            innerRes.end("b-ok");
          }) as never,
          req: mockReq(`/api/${mutation}-b`, headers, method),
          res: nextRes,
          matchedPathname: `/api/${mutation}-b`,
          routeMatches: null,
          bufferedBody: body,
          handlerTimeoutMs: 1_500,
        });
        expect(nextRes._status).toBe(200);
        expect(nextRes._body).toBe("b-ok");
      },
    );

    it(`does not let req.setTimeout() or socket listeners leak across ${method} requests (M1)`, async () => {
      const ports: number[] = [];
      const body = method === "POST" ? Buffer.from("{}") : undefined;
      const headers: Record<string, string> =
        method === "POST" ? { "content-type": "application/json" } : {};

      // 1. Timeout mutation: handler A sets a 60ms socket timeout; handler B sleeps 200ms.
      await invokeLocalHandlerOverHttp({
        handler: (async (innerReq: IncomingMessage, innerRes: ServerResponse) => {
          ports.push(innerReq.socket.remotePort!);
          for await (const _ of innerReq) {
            // drain
          }
          innerReq.setTimeout(60);
          innerRes.end("a");
        }) as never,
        req: mockReq("/api/timeout-a", headers, method),
        res: mockRes(),
        matchedPathname: "/api/timeout-a",
        routeMatches: null,
        bufferedBody: body,
        handlerTimeoutMs: 3_000,
      });

      const slowRes = mockRes();
      await invokeLocalHandlerOverHttp({
        handler: (async (innerReq: IncomingMessage, innerRes: ServerResponse) => {
          ports.push(innerReq.socket.remotePort!);
          for await (const _ of innerReq) {
            // drain
          }
          await new Promise((r) => setTimeout(r, 200));
          innerRes.end("b-slow-ok");
        }) as never,
        req: mockReq("/api/timeout-b", headers, method),
        res: slowRes,
        matchedPathname: "/api/timeout-b",
        routeMatches: null,
        bufferedBody: body,
        handlerTimeoutMs: 3_000,
      });
      expect(slowRes._status).toBe(200);
      expect(slowRes._body).toBe("b-slow-ok");
      expect(ports[1]).not.toBe(ports[0]);

      // 2. Listener leak: handlers adding req.socket.on("close", ...) must not accumulate.
      let maxCloseListeners = 0;
      const listenerPorts: number[] = [];
      for (let i = 0; i < 15; i++) {
        await invokeLocalHandlerOverHttp({
          handler: (async (innerReq: IncomingMessage, innerRes: ServerResponse) => {
            listenerPorts.push(innerReq.socket.remotePort!);
            for await (const _ of innerReq) {
              // drain
            }
            innerReq.socket.on("close", () => {});
            maxCloseListeners = Math.max(maxCloseListeners, innerReq.socket.listenerCount("close"));
            innerRes.end("ok");
          }) as never,
          req: mockReq("/api/listener", headers, method),
          res: mockRes(),
          matchedPathname: "/api/listener",
          routeMatches: null,
          bufferedBody: body,
          handlerTimeoutMs: 3_000,
        });
      }
      expect(maxCloseListeners).toBeLessThanOrEqual(4);
      expect(new Set(listenerPorts).size).toBe(15);
    });
  }

  it.each([
    {
      label: "multipart/form-datax prefix (matches Next startsWith)",
      headers: { "content-type": "multipart/form-datax; boundary=x" },
      invocationHeaders: undefined,
    },
    {
      label: "parameterized application/x-www-form-urlencoded",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8" },
      invocationHeaders: undefined,
    },
    {
      label: "next-action supplied via invocationHeaders",
      headers: { "content-type": "text/plain" },
      invocationHeaders: { "next-action": "abc" },
    },
  ])(
    "isolates possible Server Action variants on invocation-scoped sockets: $label (L1)",
    async ({ headers, invocationHeaders }) => {
      const peerPorts: number[] = [];
      for (let i = 0; i < 2; i++) {
        const res = mockRes();
        await invokeLocalHandlerOverHttp({
          handler: (async (req: IncomingMessage, innerRes: ServerResponse) => {
            peerPorts.push(req.socket.remotePort!);
            for await (const _ of req) {
              // drain
            }
            innerRes.end("ok");
          }) as never,
          req: mockReq("/action", headers, "POST"),
          res,
          matchedPathname: "/action",
          routeMatches: null,
          bufferedBody: Buffer.from("payload"),
          ...(invocationHeaders ? { invocationHeaders } : {}),
        });
        expect(res._body).toBe("ok");
      }
      expect(new Set(peerPorts)).toHaveLength(2);
    },
  );

  it("does not let a mutation poison the reusable read connection", async () => {
    const peerPorts: number[] = [];
    const invoke = (method: "GET" | "POST") =>
      invokeLocalHandlerOverHttp({
        handler: ((req: IncomingMessage, innerRes: ServerResponse) => {
          peerPorts.push(req.socket.remotePort!);
          innerRes.end("ok");
        }) as never,
        req: mockReq(`/${method.toLowerCase()}`, {}, method),
        res: mockRes(),
        matchedPathname: "/boundary",
        routeMatches: null,
        bufferedBody: method === "POST" ? Buffer.from("action") : undefined,
      });

    await invoke("GET");
    await invoke("POST");
    await invoke("GET");

    expect(new Set(peerPorts)).toHaveLength(3);
  });

  it("keeps concurrent invocation closures isolated and hides its selector header", async () => {
    const responseA = mockRes();
    const responseB = mockRes();
    const invoke = (name: string, delay: number, res: ServerResponse) =>
      invokeLocalHandlerOverHttp({
        handler: (async (req: IncomingMessage, innerRes: ServerResponse) => {
          expect(req.headers["x-adapter-k8s-local-invocation"]).toBeUndefined();
          await new Promise((resolve) => setTimeout(resolve, delay));
          innerRes.end(name);
        }) as never,
        req: mockReq(`/${name}`),
        res,
        matchedPathname: "/[slug]",
        routeMatches: { slug: name },
        bufferedBody: undefined,
      });

    await Promise.all([invoke("alpha", 20, responseA), invoke("beta", 0, responseB)]);

    expect(responseA._body).toBe("alpha");
    expect(responseB._body).toBe("beta");
  });

  it("restores each invocation's async context on the shared listener", async () => {
    const storage = new AsyncLocalStorage<string>();
    const seen: string[] = [];

    const invoke = (context: string) =>
      storage.run(context, () =>
        invokeLocalHandlerOverHttp({
          handler: ((_req: IncomingMessage, innerRes: ServerResponse) => {
            seen.push(storage.getStore() ?? "missing");
            innerRes.end("ok");
          }) as never,
          req: mockReq(`/${context}`),
          res: mockRes(),
          matchedPathname: "/[slug]",
          routeMatches: { slug: context },
          bufferedBody: undefined,
        }),
      );

    await invoke("first");
    await invoke("second");

    expect(seen).toEqual(["first", "second"]);
  });

  it("does not reuse a connection whose handler answered before consuming the request body", async () => {
    const peerPorts: number[] = [];
    const earlyResponse = invokeLocalHandlerOverHttp({
      handler: ((req: IncomingMessage, innerRes: ServerResponse) => {
        peerPorts.push(req.socket.remotePort!);
        innerRes.writeHead(413);
        innerRes.end("too large");
      }) as never,
      req: mockReq("/too-large", { "content-type": "application/octet-stream" }, "POST"),
      res: mockRes(),
      matchedPathname: "/too-large",
      routeMatches: null,
      bufferedBody: Buffer.alloc(3 * 1024 * 1024),
      handlerTimeoutMs: 1_000,
    });
    await earlyResponse;

    const nextResponse = mockRes();
    await invokeLocalHandlerOverHttp({
      handler: ((req: IncomingMessage, innerRes: ServerResponse) => {
        peerPorts.push(req.socket.remotePort!);
        innerRes.end("healthy");
      }) as never,
      req: mockReq("/healthy"),
      res: nextResponse,
      matchedPathname: "/healthy",
      routeMatches: null,
      bufferedBody: undefined,
      handlerTimeoutMs: 1_000,
    });

    expect(nextResponse._body).toBe("healthy");
    expect(new Set(peerPorts)).toHaveLength(2);
  });
});

describe("RSC cache-busting query param (_rsc)", () => {
  it("strips _rsc from the invocation URL for RSC requests, keeping other params", async () => {
    // base-server deletes NEXT_RSC_UNION_QUERY ('_rsc') from the render query
    // (base-server.ts:2719-2722) — the param exists only to partition browser/CDN caches.
    // Our loopback kept it, so the generated entrypoint saw an unexpected query param,
    // ssgCacheKey went null, and the stale-entry BACKGROUND REVALIDATION gate disarmed:
    // resume-data-cache's post-revalidateTag flow served stale forever under the suite's
    // cache-busted fetches while the identical param-less curl sequence passed.
    let innerUrl: string | undefined;
    const handler: NodeHandler = (req, res) => {
      innerUrl = req.url;
      res.writeHead(200, { "content-type": "text/x-component" });
      res.end("flight");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(
      mockReq("/api/echo?_rsc=abc123&keep=1", { rsc: "1" }),
      mockRes(),
      routeResolution(),
    );
    expect(innerUrl).toBe("/api/echo?keep=1");
  });

  it("leaves non-RSC requests untouched", async () => {
    let innerUrl: string | undefined;
    const handler: NodeHandler = (req, res) => {
      innerUrl = req.url;
      res.writeHead(200, {});
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(mockReq("/api/echo?_rsc=abc123"), mockRes(), routeResolution());
    expect(innerUrl).toBe("/api/echo?_rsc=abc123");
  });
});

it("passes the deployed dist directory to the route entrypoint", async () => {
  const distDir = path.resolve(".k8s-adapter/relocated-next-dist");
  const dispatcher = makeDispatcher((_req, res, ctx) => res.end(ctx.requestMeta.distDir), {
    distDir,
  });
  const res = mockRes();

  await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());

  expect(res._body).toBe(distDir);
});

describe("requestMeta.initURL public scheme", () => {
  it("derives the initURL scheme from a validated x-forwarded-proto", async () => {
    let initURL: string | undefined;
    const handler: NodeHandler = (_req, res, ctx) => {
      initURL = ctx.requestMeta.initURL;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(
      mockReq("/api/echo", { "x-forwarded-proto": "https" }),
      res,
      routeResolution(),
    );
    expect(initURL).toBe("https://app.example.com/api/echo");
    expect(res._status).toBe(200);
  });

  it("falls back to http for a spoofed/garbage x-forwarded-proto", async () => {
    let initURL: string | undefined;
    const handler: NodeHandler = (_req, res, ctx) => {
      initURL = ctx.requestMeta.initURL;
      res.writeHead(200, {});
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(
      mockReq("/api/echo", { "x-forwarded-proto": "javascript:" }),
      mockRes(),
      routeResolution(),
    );
    expect(initURL).toBe("http://app.example.com/api/echo");
  });
});

describe("shared use-cache preparation", () => {
  it("refreshes shared invalidation state before entering the Next handler", async () => {
    const order: string[] = [];
    const prepareUseCache = vi.fn(async () => {
      order.push("prepare");
    });
    const localHandlerInvoker = vi.fn(async () => {
      order.push("invoke");
    });
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/api/echo", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      prepareUseCache,
      localHandlerInvoker: localHandlerInvoker as any,
    });

    await dispatcher.dispatch(mockReq("/api/echo"), mockRes(), routeResolution());

    expect(prepareUseCache).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["prepare", "invoke"]);
  });

  it("runs module loading and invocation inside the prepared request scope", async () => {
    const order: string[] = [];
    let scopeDepth = 0;
    const prepareUseCache = vi.fn(async () => <T>(callback: () => T): T => {
      order.push("scope-enter");
      scopeDepth++;
      try {
        const result = callback();
        if (result instanceof Promise) {
          return result.finally(() => {
            scopeDepth--;
            order.push("scope-exit");
          }) as T;
        }
        scopeDepth--;
        order.push("scope-exit");
        return result;
      } catch (error) {
        scopeDepth--;
        order.push("scope-exit");
        throw error;
      }
    });
    const handlerLoader = handlerLoaderFor("/api/echo", vi.fn());
    handlerLoader.load.mockImplementation(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
      order.push("load");
      return vi.fn();
    });
    const localHandlerInvoker = vi.fn(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
      order.push("invoke");
    });
    const dispatcher = createDispatcher({
      handlerLoader,
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      prepareUseCache,
      localHandlerInvoker: localHandlerInvoker as any,
    });

    await dispatcher.dispatch(mockReq("/api/echo"), mockRes(), routeResolution());

    expect(prepareUseCache).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["scope-enter", "load", "invoke", "scope-exit"]);
  });

  it("runs a not-found entrypoint inside the prepared request scope", async () => {
    let scopeDepth = 0;
    const prepareUseCache = vi.fn(async () => <T>(callback: () => T): T => {
      scopeDepth++;
      const result = callback();
      if (result instanceof Promise) {
        return result.finally(() => {
          scopeDepth--;
        }) as T;
      }
      scopeDepth--;
      return result;
    });
    const handlerLoader = handlerLoaderFor("/_not-found", vi.fn());
    handlerLoader.load.mockImplementation(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
      return vi.fn();
    });
    const localHandlerInvoker = vi.fn(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
    });
    const dispatcher = createDispatcher({
      handlerLoader,
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      prepareUseCache,
      localHandlerInvoker: localHandlerInvoker as any,
    });

    await dispatcher.dispatch(mockReq("/missing"), mockRes(), { kind: "not-found" });

    expect(prepareUseCache).toHaveBeenCalledTimes(1);
    expect(localHandlerInvoker).toHaveBeenCalledOnce();
  });

  it("refreshes before a tagged prerender seed can return", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-use-cache-seed-"));
    const seedFile = path.join(dir, "seed.html");
    writeFileSync(seedFile, "<html>seed</html>");
    try {
      const order: string[] = [];
      const prepareUseCache = vi.fn(async () => {
        order.push("prepare");
      });
      const checkShellStale = vi.fn(async () => {
        order.push("stale-check");
        return false;
      });
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/seed", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [
          {
            pathname: "/seed",
            filePath: seedFile,
            cacheControl: "public, max-age=0, must-revalidate",
            headers: { "x-next-cache-tags": "seed-tag" },
            prerender: true,
            revalidate: false,
          },
        ],
        prepareUseCache,
        checkShellStale,
      });
      const res = mockRes();

      await dispatcher.dispatch(
        mockReq("/seed"),
        res,
        routeResolution({ matchedPathname: "/seed" }),
      );

      expect(res._body).toContain("seed");
      expect(prepareUseCache).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["prepare", "stale-check"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["PAGES", "PAGES_API"] as const)(
    "skips prepareUseCache for %s routes (Pages Router never uses `use cache`)",
    async (outputType) => {
      const prepareUseCache = vi.fn(async () => {});
      const localHandlerInvoker = vi.fn(async () => {});
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/api/legacy-load", vi.fn(), outputType),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        prepareUseCache,
        localHandlerInvoker: localHandlerInvoker as any,
      });

      await dispatcher.dispatch(
        mockReq("/api/legacy-load"),
        mockRes(),
        routeResolution({ matchedPathname: "/api/legacy-load" }),
      );

      expect(localHandlerInvoker).toHaveBeenCalledTimes(1);
      expect(prepareUseCache).not.toHaveBeenCalled();
    },
  );

  it("serves prerendered build seeds from smallFileCache without re-reading disk on warm hits", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { promises: fsPromises } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { createSmallFileCache } = await import("../../src/pool-server/static-file-index.js");

    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-seed-cache-"));
    const seedFile = path.join(dir, "catalog.html");
    writeFileSync(seedFile, "<!doctype html><html><body>catalog</body></html>");
    try {
      let diskReads = 0;
      const smallFileCache = createSmallFileCache({
        readFile: async (filePath) => {
          diskReads++;
          return fsPromises.readFile(filePath);
        },
      });
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/[locale]/lab/catalog", vi.fn(), "APP_PAGE"),
        poolName: "web",
        buildId: "test123",
        staticAssets: [
          {
            pathname: "/en/lab/catalog",
            filePath: seedFile,
            cacheControl: "public, max-age=0, must-revalidate",
            headers: { "content-type": "text/html; charset=utf-8" },
            prerender: true,
            revalidate: false,
          },
        ],
        smallFileCache,
        // Production pods pass this explicitly (read-only rootfs); the default is false.
        cachePrerenderFiles: true,
      });

      for (let i = 0; i < 3; i++) {
        const res = mockRes();
        await dispatcher.dispatch(
          mockReq("/en/lab/catalog"),
          res,
          routeResolution({ pool: "web", matchedPathname: "/en/lab/catalog" }),
        );
        expect(res._status).toBe(200);
        expect(res._body).toBe("<!doctype html><html><body>catalog</body></html>");
        expect(res._headers["x-vercel-cache"]).toBe("HIT");
        expect(res._headers["etag"]).toBeDefined();
      }
      // Cold request populates the LRU; subsequent warm requests hit memory synchronously.
      expect(diskReads).toBe(1);
      expect(smallFileCache.peek(seedFile)).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["emulatePlatformCache", { emulatePlatformCache: true }],
    ["entrypointOwnsPprShell", { entrypointOwnsPprShell: true }],
    ["cachePrerenderFiles: false (writable rootfs)", { cachePrerenderFiles: false }],
  ] as const)(
    "re-reads rewritten prerender files from disk under %s instead of serving stale cached bytes (M2)",
    async (_label, flags) => {
      const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
      const os = await import("node:os");
      const path = await import("node:path");
      const { createSmallFileCache } = await import("../../src/pool-server/static-file-index.js");

      const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-seed-rewrite-"));
      const seedFile = path.join(dir, "page.rsc");
      writeFileSync(seedFile, "v1-payload");
      try {
        const smallFileCache = createSmallFileCache();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/blog/[slug]", vi.fn(), "APP_PAGE"),
          poolName: "web",
          buildId: "test123",
          staticAssets: [
            {
              pathname: "/blog/first.rsc",
              filePath: seedFile,
              cacheControl: "public, max-age=0, must-revalidate",
              headers: { "content-type": "text/x-component" },
              prerender: true,
              revalidate: false,
            },
          ],
          smallFileCache,
          ...flags,
        });

        const firstRes = mockRes();
        await dispatcher.dispatch(
          mockReq("/blog/first.rsc", { rsc: "1" }),
          firstRes,
          routeResolution({ pool: "web", matchedPathname: "/blog/first.rsc" }),
        );
        expect(firstRes._body).toBe("v1-payload");
        const firstEtag = firstRes._headers["etag"];
        expect(smallFileCache.peek(seedFile)).toBeUndefined();

        // Next's filesystem cache rewrites the prerender file in place (same path, new bytes).
        writeFileSync(seedFile, "v2-revalidated-payload");

        const secondRes = mockRes();
        await dispatcher.dispatch(
          mockReq("/blog/first.rsc", { rsc: "1" }),
          secondRes,
          routeResolution({ pool: "web", matchedPathname: "/blog/first.rsc" }),
        );
        expect(secondRes._body).toBe("v2-revalidated-payload");
        expect(secondRes._headers["etag"]).not.toBe(firstEtag);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("requestMeta path encoding", () => {
  it.each([undefined, "/%F0%9F%8E%89"])(
    "keeps the public URL encoded but gives Next a decoded concrete pathname (%s)",
    async (invocationPath) => {
      let seen:
        | {
            innerUrl: string | undefined;
            params: unknown;
            resolvedPathname: unknown;
            rewrittenPathname: unknown;
          }
        | undefined;
      const handler: NodeHandler = (req, res, ctx) => {
        seen = {
          innerUrl: req.url,
          params: ctx.requestMeta.params,
          resolvedPathname: ctx.requestMeta.resolvedPathname,
          rewrittenPathname: ctx.requestMeta.rewrittenPathname,
        };
        res.writeHead(200);
        res.end("ok");
      };

      await invokeLocalHandlerOverHttp({
        handler: handler as never,
        req: mockReq("/%F0%9F%8E%89"),
        res: mockRes(),
        matchedPathname: "/[slug]",
        routeMatches: { nxtPslug: "%F0%9F%8E%89" },
        routeParamPathname: "/🎉",
        ...(invocationPath ? { invocationPath } : {}),
        bufferedBody: undefined,
      });

      expect(seen?.innerUrl).toBe("/%F0%9F%8E%89");
      expect(seen?.params).toEqual({ slug: "🎉" });
      expect(seen?.resolvedPathname).toBe("/🎉");
      expect(seen?.rewrittenPathname).toBe(invocationPath ? "/🎉" : undefined);
    },
  );
});

describe("Server Action forwarded authority", () => {
  async function invokeAction(
    headers: Record<string, string>,
    opts: { trustForwardedHost?: boolean; middlewareRequestHeaders?: Headers } = {},
  ) {
    let innerHeaders: IncomingMessage["headers"] | undefined;
    const handler: NodeHandler = (req, res) => {
      innerHeaders = req.headers;
      res.end("ok");
    };
    const dispatcher = makeDispatcher(
      handler,
      opts.trustForwardedHost !== undefined ? { trustForwardedHost: opts.trustForwardedHost } : {},
    );
    await dispatcher.dispatch(
      mockReq("/api/echo", { "next-action": "action-id", ...headers }, "POST"),
      mockRes(),
      routeResolution(
        opts.middlewareRequestHeaders
          ? { middlewareRequestHeaders: opts.middlewareRequestHeaders }
          : {},
      ),
    );
    return innerHeaders;
  }

  it("copies the public Host when x-forwarded-host is absent", async () => {
    const headers = await invokeAction({ host: "public.example:8443" });
    expect(headers?.["x-forwarded-host"]).toBe("public.example:8443");
  });

  it("overwrites an untrusted client x-forwarded-host with Host by default (fail-safe)", async () => {
    const headers = await invokeAction({
      host: "localhost:4321",
      "x-forwarded-host": "my-proxy.com",
    });
    expect(headers?.["x-forwarded-host"]).toBe("localhost:4321");
  });

  it("preserves a validated x-forwarded-host when trustForwardedHost is opted in", async () => {
    const headers = await invokeAction(
      {
        host: "internal.example:3000",
        "x-forwarded-host": "public.example:8443, proxy.internal",
      },
      { trustForwardedHost: true },
    );
    expect(headers?.["x-forwarded-host"]).toBe("public.example:8443");
  });

  it("falls back to Host when trustForwardedHost is opted in but x-forwarded-host is malformed", async () => {
    const headers = await invokeAction(
      {
        host: "internal.example:3000",
        "x-forwarded-host": "http://evil.example/",
      },
      { trustForwardedHost: true },
    );
    expect(headers?.["x-forwarded-host"]).toBe("internal.example:3000");
  });

  it("preserves an x-forwarded-host explicitly authored by middleware", async () => {
    const headers = await invokeAction(
      {
        host: "internal.example:3000",
        "x-forwarded-host": "my-proxy.com",
      },
      {
        middlewareRequestHeaders: new Headers({
          host: "internal.example:3000",
          "next-action": "action-id",
          "x-forwarded-host": "mw-tenant.example",
        }),
      },
    );
    expect(headers?.["x-forwarded-host"]).toBe("mw-tenant.example");
  });
});

describe("public request URL vs rewrite invocation target", () => {
  // Empirically pinned against `next start` (Next 16.2.10) on the upstream fixtures:
  //   /blog-post-2 -> /blog/post-2?hello=world   req.url + asPath = "/blog-post-2",
  //                                              resolvedUrl = "/blog/post-2",
  //                                              query = { post, hello }
  //   /rewrite-source/foo -> /rewrite-target     req.url + asPath = "/rewrite-source/foo"
  //   /rewritten-use-pathname -> /hooks/...      usePathname() = "/rewritten-use-pathname"
  // The destination must therefore stay OUT of the loopback URL for Pages/App PAGE
  // entries; it travels through requestMeta.query / .params / .resolvedPathname.
  function captureInvocation(type: string) {
    const seen: { innerUrl?: string; initURL?: string; meta?: any } = {};
    const handler: NodeHandler = (req, res, ctx) => {
      seen.innerUrl = req.url;
      seen.initURL = ctx.requestMeta.initURL;
      seen.meta = ctx.requestMeta;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    };
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/api/echo", handler, type),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
    });
    return { seen, dispatcher };
  }

  it("keeps the public URL byte-exact for a rewritten Pages request", async () => {
    const { seen, dispatcher } = captureInvocation("PAGES");
    await dispatcher.dispatch(
      mockReq("/rewrite-source/foo", { "x-forwarded-proto": "https" }),
      mockRes(),
      routeResolution({
        invokePath: "/api/echo?path=foo",
        invocationQuery: { path: "foo" },
      }),
    );
    // `next start`: req.url / asPath stay on the source; the destination reaches the
    // entry as requestMeta.resolvedPathname + requestMeta.query only.
    expect(seen.innerUrl).toBe("/rewrite-source/foo");
    expect(seen.initURL).toBe("https://app.example.com/rewrite-source/foo");
    expect(seen.meta.resolvedPathname).toBe("/api/echo");
    expect(seen.meta.rewrittenPathname).toBe("/api/echo");
    expect(seen.meta.query).toEqual({ path: "foo" });
  });

  it("keeps the public URL for a rewritten App PAGE request (usePathname parity)", async () => {
    const { seen, dispatcher } = captureInvocation("APP_PAGE");
    await dispatcher.dispatch(
      mockReq("/rewritten-use-pathname"),
      mockRes(),
      routeResolution({ invokePath: "/api/echo" }),
    );
    expect(seen.innerUrl).toBe("/rewritten-use-pathname");
  });

  it("recovers specialized root params from invokePath on a rewritten RSC navigation while preserving public req.url", async () => {
    const seen: { innerUrl?: string; meta: Record<string, unknown> } = { meta: {} };
    const handler: NodeHandler = (req, res, ctx) => {
      seen.innerUrl = req.url;
      seen.meta = { ...ctx?.requestMeta };
      res.writeHead(200, { "content-type": "text/x-component" });
      res.end("0:[]\n");
    };
    const dispatcher = createDispatcher({
      poolName: "default",
      releaseName: "app",
      buildId: "b1",
      handlerLoader: handlerLoaderFor("/[locale]/[...pages]", handler, "APP_PAGE"),
      outputIds: ["/[locale]/[...pages]"],
      staticAssets: [],
    });

    await dispatcher.dispatch(
      mockReq("/one/two?tab=1&_rsc=YlEEoUzFwklQcfa8", { rsc: "1" }),
      mockRes(),
      {
        kind: "route",
        pool: "default",
        matchedPathname: "/en/[...pages].rsc",
        routeMatches: { "1": "one/two", "2": "", nxtPpages: "one/two" },
        resolvedHeaders: new Headers({ "x-nextjs-rewritten-path": "/en/one/two" }),
        invokePath: "/en/one/two?tab=1",
        invocationQuery: { tab: "1" },
      },
    );

    // Public pathname + user query stay on req.url (`_rsc` is stripped at dispatch, matching
    // base-server), while requestMeta receives the rewritten destination and root param.
    expect(seen.innerUrl).toBe("/one/two?tab=1");
    expect(seen.meta.params).toEqual({ locale: "en", pages: ["one", "two"] });
    expect(seen.meta.resolvedPathname).toBe("/en/one/two");
    expect(seen.meta.rewrittenPathname).toBe("/en/one/two");
  });

  it("extracts params cleanly from interception-rewritten invokePaths carrying (.) markers", () => {
    expect(
      extractRouteParams(
        "/(.)[a]/[b]/[c]/item.rsc",
        { nxtPb: "y", nxtPc: "z" },
        "/(.)x/y/z/item",
        "manifest",
      ),
    ).toEqual({ a: "x", b: "y", c: "z" });

    expect(
      extractRouteParams(
        "/interception-route-special-params/[this-is-my-route]/(.)some-page.rsc",
        { nxtPthisismyroute: "some-random-param" },
        "/interception-route-special-params/some-random-param/(.)some-page/",
        "manifest",
      ),
    ).toEqual({ "this-is-my-route": "some-random-param" });

    // Public (un-prefixed) concrete paths continue to match as well.
    expect(
      extractRouteParams("/[locale]/(.)[username]/p/[id].rsc", { nxtPid: "1" }, "/en/foo/p/1"),
    ).toEqual({ locale: "en", username: "foo", id: "1" });
  });

  it("does not let a rewrite-added query leak into a Pages loopback URL", async () => {
    const { seen, dispatcher } = captureInvocation("PAGES");
    await dispatcher.dispatch(
      mockReq("/blog-post-2"),
      mockRes(),
      routeResolution({
        invokePath: "/api/echo?hello=world",
        invocationQuery: { hello: "world" },
      }),
    );
    expect(seen.innerUrl).toBe("/blog-post-2");
    expect(seen.meta.query).toEqual({ hello: "world" });
  });

  it("folds the rewrite query onto the PUBLIC pathname for an App ROUTE handler", async () => {
    const { seen, dispatcher } = captureInvocation("APP_ROUTE");
    await dispatcher.dispatch(
      mockReq("/rewrite-query-array?cb=1", { "x-forwarded-proto": "https" }),
      mockRes(),
      routeResolution({
        invokePath: "/api/echo?item=one&item=two&cb=1",
        invocationQuery: { item: ["one", "two"], cb: "1" },
      }),
    );
    // A route handler reads search params from the request URL only (NextRequestAdapter),
    // so repeated destination keys must ride the PUBLIC pathname — never the destination
    // pathname, which would still be visible via request.nextUrl.pathname.
    expect(seen.innerUrl).toBe("/rewrite-query-array?item=one&item=two&cb=1");
    expect(seen.initURL).toBe("https://app.example.com/rewrite-query-array?cb=1");
  });

  it("keeps the public req.url when there is no rewrite", async () => {
    let innerUrl: string | undefined;
    const handler: NodeHandler = (req, res) => {
      innerUrl = req.url;
      res.writeHead(200, {});
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    await dispatcher.dispatch(mockReq("/api/echo?a=1"), mockRes(), routeResolution());
    expect(innerUrl).toBe("/api/echo?a=1");
  });

  it("does not fold query into the URL for an App ROUTE without a rewrite", async () => {
    const { seen, dispatcher } = captureInvocation("APP_ROUTE");
    await dispatcher.dispatch(
      mockReq("/api/echo?a=1"),
      mockRes(),
      routeResolution({ invocationQuery: { a: "1" } }),
    );
    expect(seen.innerUrl).toBe("/api/echo?a=1");
  });
});

describe("duplicate identical response headers are collapsed", () => {
  it("forwards a link header emitted twice with identical values only once", async () => {
    const linkValue = '</font-00.woff2>; rel=preload; as="font", </font-01.woff2>; rel=preload';
    const handler: NodeHandler = (_req, res) => {
      // Two raw `link` fields with the same value — the shared-cache-miss shape where the
      // template appends captured entry headers after the streaming render already set them.
      res.setHeader("link", [linkValue, linkValue]);
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>x</p>");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    expect(res._headers["link"]).toBe(linkValue);
  });

  it("preserves distinct repeated values and set-cookie lists", async () => {
    const handler: NodeHandler = (_req, res) => {
      res.setHeader("link", ["</a.css>; rel=preload", "</b.css>; rel=preload"]);
      res.setHeader("set-cookie", ["a=1; Path=/", "a=1; Path=/"]);
      res.writeHead(200, {});
      res.end("ok");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    // Node folds distinct link values into a comma list — both survive.
    expect(res._headers["link"]).toContain("</a.css>");
    expect(res._headers["link"]).toContain("</b.css>");
    // set-cookie is never collapsed, even when identical.
    expect(res._headers["set-cookie"]).toEqual(["a=1; Path=/", "a=1; Path=/"]);
  });
});

describe("x-nextjs-prerender cache-control normalization (M13 stamping side)", () => {
  it("rewrites a cacheable s-maxage leak on a prerender-marked response", async () => {
    const handler: NodeHandler = (_req, res) => {
      res.writeHead(200, {
        "x-nextjs-prerender": "1",
        "cache-control": "s-maxage=31536000",
        "cache-tag": "stale-tag",
        "content-type": "text/html",
      });
      res.end("<p>page</p>");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    expect(res._headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
    expect(res._headers["cache-tag"]).toBeUndefined();
  });

  // Council R3 (measured on a real 16.5 Pages ISR draft render that reported HIT): a verified
  // draft-mode render keeps `next start`'s private policy through EVERY normalization branch.
  it("never makes a verified draft-mode render publicly cacheable, even on HIT", async () => {
    process.env.__NEXT_PREVIEW_MODE_ID = "pmid-123";
    try {
      const handler: NodeHandler = (_req, res) => {
        res.writeHead(200, {
          "x-nextjs-cache": "HIT",
          "cache-control": "s-maxage=60, stale-while-revalidate",
          "content-type": "text/html",
        });
        res.end("<p>unpublished draft</p>");
      };
      for (const [cookie, expected] of [
        ["__prerender_bypass=pmid-123", "private, no-cache, no-store, max-age=0, must-revalidate"],
        ["__prerender_bypass=forged", "public, max-age=0, must-revalidate"],
      ] as const) {
        const req = mockReq("/api/echo", { cookie });
        const res = mockRes();
        (res as unknown as { req: unknown }).req = req;
        await makeDispatcher(handler).dispatch(req, res, routeResolution());
        expect(res._headers["cache-control"]).toBe(expected);
      }
    } finally {
      delete process.env.__NEXT_PREVIEW_MODE_ID;
    }
  });

  it("serves into Next's MockedResponse, whose `req` getter throws (res.revalidate loopback)", async () => {
    // The in-process `res.revalidate()` re-entry writes into next/dist/server/lib/mock-request's
    // MockedResponse; its `req` getter throws "Method not implemented.". Reading it for the
    // draft-mode check failed every on-demand revalidation with a 500.
    const handler: NodeHandler = (_req, res) => {
      res.writeHead(200, { "x-nextjs-cache": "REVALIDATED", "content-type": "text/html" });
      res.end("<p>regenerated</p>");
    };
    const res = mockRes();
    Object.defineProperty(res, "req", {
      get() {
        throw new Error("Method not implemented.");
      },
    });
    await makeDispatcher(handler).dispatch(mockReq("/api/echo"), res, routeResolution());
    expect(res._status).toBe(200);
    expect(res._body).toBe("<p>regenerated</p>");
    expect(res._headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
  });

  it("keeps a stricter uncacheable verdict on PPR-style prerender responses", async () => {
    const handler: NodeHandler = (_req, res) => {
      res.writeHead(200, {
        "x-nextjs-prerender": "1",
        "x-nextjs-postponed": "1",
        "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
      });
      res.end("shell");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    expect(res._headers["cache-control"]).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });
});

describe("PPR minimal-mode gate with a registered classic cacheHandler", () => {
  const pprRoutes = {
    "/ppr-page": {
      postponedState: "token",
      fallbackFilePath: ".next/server/app/ppr-page.html",
    },
  };

  function invokerCapture() {
    const calls: any[] = [];
    const invoker = vi.fn(async (args: any) => {
      calls.push(args);
    });
    return { calls, invoker };
  }

  it("injects the build shell for PPR under incrementalCacheShared too (k3d sub-shell family)", async () => {
    // The previous pin here expected NON-minimal with no injection, on the premise that a
    // registered classic cacheHandler means "Next itself performs the shell lookup + resume
    // join through the shared incremental cache". Measured false on the k3d cluster
    // (sub-shell-generation 6/7 failing: "(runtime)" layouts where "(buildtime)" is
    // expected): the generated adapter entrypoints are per-request render modules — the
    // route-shell orchestration lives in NextServer, which the pool replaces. The shell
    // dance is the PLATFORM's job in both cache modes; cross-replica coherence comes from
    // checkShellStale (live tag check against the shared Valkey manifest), exactly as on
    // the proven no-classic-handler path.
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-shell-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {
          "/ppr-page": { postponedState: "token", fallbackFilePath: shellFile },
        },
        incrementalCacheShared: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/ppr-page");
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(calls).toHaveLength(1);
      // Same shape as the no-classic-handler path: minimal render resumes onto the
      // injected token, and the document response is [shell][resume].
      expect(calls[0].minimalMode).toBe(true);
      const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
      expect(meta?.postponed).toBe("token");
      expect(calls[0].responsePrefix?.filePath).toBe(shellFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps Server Actions on shell-bearing PPR routes NON-minimal under incrementalCacheShared", async () => {
    // resume-data-cache "should use RDC for server action re-renders": the injection path
    // deliberately never touches actions (the x-next-resume-state-length body framing is
    // Next's own), so a minimal action invocation would re-render without the Resume Data
    // Cache and produce fresh values. Actions keep the non-minimal path where Next performs
    // the action + inline resume itself.
    const { calls, invoker } = invokerCapture();
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprRoutes,
      incrementalCacheShared: true,
      localHandlerInvoker: invoker as any,
    });
    const req = mockReq("/ppr-page", { "next-action": "abc123" }, "POST");
    await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(false);
    const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
    expect(meta?.postponed).toBeUndefined();
  });

  it("runs a VERIFIED on-demand revalidation request NON-minimal (revalidate-reason)", async () => {
    // res.revalidate() sends x-prerender-revalidate: <previewModeId>. next start serves that
    // request non-minimal, so getStaticProps sees revalidateReason 'on-demand' AND the fresh
    // entry is written through the registered cache handler. Our minimal default suppressed
    // both — the revalidation rendered with reason 'build' and persisted nothing.
    process.env.__NEXT_PREVIEW_MODE_ID = "pmid-123";
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/isr-page", vi.fn(), "PAGES"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        incrementalCacheShared: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/isr-page", { "x-prerender-revalidate": "pmid-123" });
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/isr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
    } finally {
      delete process.env.__NEXT_PREVIEW_MODE_ID;
    }
  });

  it("keeps an UNVERIFIED revalidate header minimal (spoof guard)", async () => {
    process.env.__NEXT_PREVIEW_MODE_ID = "pmid-123";
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/isr-page", vi.fn(), "PAGES"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        incrementalCacheShared: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/isr-page", { "x-prerender-revalidate": "wrong-token" });
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/isr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
    } finally {
      delete process.env.__NEXT_PREVIEW_MODE_ID;
    }
  });

  it("stays NON-minimal for a partialPrefetching build (partialFallback contract is Next's)", async () => {
    // cache-components-prerender-matrix declares `partialPrefetching: true` and its
    // expectations are, per its own config comment, "the partialFallback serving contract"
    // — on-demand shell specialization and entry sharing across never-prerenderable
    // params. The adapter implements none of that, and minimal+inject made it WORSE
    // (3/60 -> 13/60 at baseline v6) by freezing a generic shell where Next's own
    // non-minimal path was already specializing per param set. Leave these builds to Next.
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-pp-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      // Control: WITHOUT the flag this usable shell is injected (minimal).
      const control = invokerCapture();
      const controlDispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: { "/ppr-page": { postponedState: "token", fallbackFilePath: shellFile } },
        incrementalCacheShared: true,
        localHandlerInvoker: control.invoker as any,
      });
      await controlDispatcher.dispatch(
        mockReq("/ppr-page"),
        mockRes(),
        routeResolution({ matchedPathname: "/ppr-page" }),
      );
      expect(control.calls[0].minimalMode).toBe(true);

      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: { "/ppr-page": { postponedState: "token", fallbackFilePath: shellFile } },
        incrementalCacheShared: true,
        partialPrefetching: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/ppr-page");
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
      const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
      expect(meta?.postponed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs NON-minimal for a runtime-static-capable template with no build asset (shared cache)", async () => {
    // sub-shell-generation-middleware: middleware rewrites /not-broken -> /rewrite/not-broken,
    // whose template /rewrite/[slug] has prerender-manifest fallback: null — Next's
    // declaration that non-prerendered paths are generatable at runtime. next start renders
    // it non-minimally and MATERIALIZES it (postponed=False on disk) so the next request is
    // HIT; a minimal render never writes through the cache handler, so the pool served
    // MISS forever (zero Valkey writes measured on the lane-4 probe).
    const { calls, invoker } = invokerCapture();
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/rewrite/[slug]", vi.fn(), "APP_PAGE"),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      incrementalCacheShared: true,
      runtimeStaticTemplates: new Set(["/rewrite/[slug]"]),
      localHandlerInvoker: invoker as any,
    });
    await dispatcher.dispatch(
      mockReq("/rewrite/not-broken"),
      mockRes(),
      routeResolution({ matchedPathname: "/rewrite/[slug]", routeMatches: { slug: "not-broken" } }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(false);
  });

  it("stays MINIMAL for the same shape when the template is not runtime-static-capable", async () => {
    // Control: without the prerender-manifest signal nothing changes — the otel/fallback-shells
    // lesson is that broad non-minimal flips regress cache-verdict semantics elsewhere.
    const { calls, invoker } = invokerCapture();
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/rewrite/[slug]", vi.fn(), "APP_PAGE"),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      incrementalCacheShared: true,
      localHandlerInvoker: invoker as any,
    });
    await dispatcher.dispatch(
      mockReq("/rewrite/not-broken"),
      mockRes(),
      routeResolution({ matchedPathname: "/rewrite/[slug]", routeMatches: { slug: "not-broken" } }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(true);
  });

  it("stays NON-minimal for a partialPrefetching build even WITHOUT a shared cache", async () => {
    // The no-Valkey posture: injection is gated off for partialPrefetching builds, and
    // without incrementalCacheShared no other rung forced non-minimal — a minimal render
    // with no injected shell is a truncated document (bare postponed shell, dynamic holes
    // never streamed). partialPrefetching must force non-minimal on its own.
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-pp-nv-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: { "/ppr-page": { postponedState: "token", fallbackFilePath: shellFile } },
        incrementalCacheShared: false,
        partialPrefetching: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/ppr-page");
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
      const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
      expect(meta?.postponed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures a fresh runtime shell when the build shell is tag-stale", async () => {
    // A stale build token cannot be injected. The minimal invocation captures the fresh
    // postponed state and the adapter immediately resumes it, keeping the encoded routing key
    // while avoiding a truncated document.
    const { calls, invoker } = invokerCapture();
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprRoutes: {
        "/ppr-page": {
          postponedState: "token",
          fallbackFilePath: ".next/server/app/ppr-page.html",
          tags: ["t1"],
        },
      },
      incrementalCacheShared: true,
      checkShellStale: async () => true,
      localHandlerInvoker: invoker as any,
    });
    const req = mockReq("/ppr-page");
    await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(true);
    expect(calls[0].capturePostponedState).toBe(true);
    const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
    expect(meta?.postponed).toBeUndefined();
    expect(calls[0].responsePrefix).toBeUndefined();
  });

  it("refreshes once before checking a PPR shell and entering the handler", async () => {
    const order: string[] = [];
    let scopeDepth = 0;
    const prepareUseCache = vi.fn(async () => {
      order.push("prepare");
      return <T>(callback: () => T): T => {
        order.push("scope-enter");
        scopeDepth++;
        const result = callback();
        if (result instanceof Promise) {
          return result.finally(() => {
            scopeDepth--;
            order.push("scope-exit");
          }) as T;
        }
        scopeDepth--;
        order.push("scope-exit");
        return result;
      };
    });
    const checkShellStale = vi.fn(async () => {
      order.push("stale-check");
      return true;
    });
    const localHandlerInvoker = vi.fn(async () => {
      expect(scopeDepth).toBeGreaterThan(0);
      order.push("invoke");
    });
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprRoutes: {
        "/ppr-page": {
          postponedState: "token",
          fallbackFilePath: ".next/server/app/ppr-page.html",
          tags: ["ppr-tag"],
        },
      },
      incrementalCacheShared: true,
      prepareUseCache,
      checkShellStale,
      localHandlerInvoker: localHandlerInvoker as any,
    });

    await dispatcher.dispatch(
      mockReq("/ppr-page"),
      mockRes(),
      routeResolution({ matchedPathname: "/ppr-page" }),
    );

    expect(prepareUseCache).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      "prepare",
      "scope-enter",
      "stale-check",
      "scope-exit",
      "scope-enter",
      "invoke",
      "scope-exit",
    ]);
  });

  it("matches a decoded concrete PPR shell for an encoded request pathname", async () => {
    const { calls, invoker } = invokerCapture();
    const checkShellStale = vi.fn().mockResolvedValue(true);
    const readStored = vi.fn().mockResolvedValue(null);
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/[slug]", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      outputIds: ["/[slug]"],
      pprRoutes: {
        "/🎉": {
          postponedState: "token",
          fallbackFilePath: ".next/server/app/🎉.html",
          tags: ["%F0%9F%8C%AE"],
        },
      },
      pprCapableRoutes: {
        "/[slug]": { rootParams: [], allowQuery: ["nxtPslug"] },
      },
      incrementalCacheShared: true,
      checkShellStale,
      platformCache: {
        read: vi.fn().mockResolvedValue(null),
        readStored,
      },
      localHandlerInvoker: invoker as any,
    });
    const req = mockReq("/%F0%9F%8E%89");
    await dispatcher.dispatch(
      req,
      mockRes(),
      routeResolution({
        matchedPathname: "/%F0%9F%8E%89",
        routeMatches: { slug: "%F0%9F%8E%89" },
      }),
    );

    expect(checkShellStale).toHaveBeenCalledWith(["%F0%9F%8C%AE"]);
    expect(readStored).toHaveBeenCalledWith("/🎉", {
      kind: "APP_PAGE",
      softTags: ["%F0%9F%8C%AE"],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(true);
    expect(calls[0].capturePostponedState).toBe(true);
    expect(calls[0].responsePrefix).toBeUndefined();
  });

  it("does not inject a generic PPR shell over an encoded concrete non-PPR prerender", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-unicode-shell-"));
    const shellFile = path.join(dir, "generic.html");
    writeFileSync(shellFile, "<html>generic shell</html>");
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/[slug]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        outputIds: ["/[slug]"],
        staticAssets: [
          {
            pathname: "/🎉",
            filePath: path.join(dir, "concrete.html"),
            cacheControl: "public, max-age=0, must-revalidate",
            prerender: true,
            ppr: false,
          },
        ],
        pprRoutes: {
          "/[slug]": { postponedState: "generic-token", fallbackFilePath: shellFile },
        },
        pprCapableRoutes: {
          "/[slug]": { rootParams: [], allowQuery: ["nxtPslug"] },
        },
        incrementalCacheShared: true,
        emulatePlatformCache: true,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/%F0%9F%8E%89");
      await dispatcher.dispatch(
        req,
        mockRes(),
        routeResolution({
          matchedPathname: "/%F0%9F%8E%89",
          routeMatches: { slug: "%F0%9F%8E%89" },
        }),
      );

      expect(calls).toHaveLength(1);
      expect(calls[0].responsePrefix).toBeUndefined();
      expect((req as any)[Symbol.for("NextInternalRequestMeta")]?.postponed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures a fresh runtime shell when the build shell's revalidate window expired", async () => {
    // pprRoutes[].revalidate was latent — a shell with `revalidate: 1` (vary-params) must
    // stop being injected after its window, like the concrete-seed path already does.
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-shell-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {
          "/ppr-page": {
            postponedState: "token",
            fallbackFilePath: shellFile,
            revalidate: 1,
          },
        },
        incrementalCacheShared: true,
        builtAt: new Date(Date.now() - 60_000).toISOString(),
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/ppr-page");
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
      expect(calls[0].capturePostponedState).toBe(true);
      const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
      expect(meta?.postponed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // N16: a PPR-capable route whose build emitted NO fallback shell (`fallback: null`) is absent
  // from pprRoutes, so the old `!!handlerPprInfo` gate left it in minimal mode — the entrypoint
  // then answered with a truncated postponed shell (measured 1705 B + `x-nextjs-postponed: 1`,
  // no `$RC(` resume) instead of `next start`'s 7973 B complete document. pprCapableRoutes
  // carries those templates so they run NON-minimal and Next owns shell lookup + resume — but
  // ONLY the ROOT-param flavour. A shell-less PPR route with NO unresolved root params (no
  // Suspense boundary above the params access) is rendered dynamically by upstream; running it
  // non-minimal made Next resume a fallback shell upstream deliberately skips
  // (app-dir/fallback-shells: 5 tests, `x-nextjs-postponed: 1` + a buildtime root layout).
  describe("pprCapableRoutes: PPR with no build-emitted shell (N16)", () => {
    const rscConfig = { header: "rsc", suffix: ".rsc" } as any;

    it("runs non-minimal for a document request when only pprCapableRoutes knows the route", async () => {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: { "/x/[id]": { rootParams: ["lang"] } },
        incrementalCacheShared: true,
        rscConfig,
        localHandlerInvoker: invoker as any,
      });
      await dispatcher.dispatch(
        mockReq("/x/1"),
        mockRes(),
        routeResolution({ matchedPathname: "/x/[id]" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
      // No build-emitted shell exists, so nothing may be injected or prepended.
      expect(calls[0].responsePrefix).toBeUndefined();
    });

    // LOAD-BEARING: an RSC request's matched output id carries the `.rsc` suffix, so the base
    // route must be recovered via rscParentCandidates before the pprCapableRoutes lookup.
    // Without that rung the document request was fixed but the flight request still truncated.
    it("runs non-minimal for a .rsc flight output whose BASE route is PPR-capable", async () => {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: { "/x/[id]": { rootParams: ["lang"] } },
        entrypointOwnsPprShell: true,
        rscConfig,
        localHandlerInvoker: invoker as any,
      });
      await dispatcher.dispatch(
        mockReq("/x/1", { rsc: "1" }),
        mockRes(),
        routeResolution({ matchedPathname: "/x/[id].rsc" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(false);
    });

    // The regression this split fixes: shell-less with NO unresolved root params. Upstream does
    // a plain dynamic render for these, so the pool must stay MINIMAL.
    it("stays minimal for a shell-less PPR route with no unresolved root params", async () => {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: { "/x/[id]": { rootParams: [] } },
        incrementalCacheShared: true,
        rscConfig,
        localHandlerInvoker: invoker as any,
      });
      await dispatcher.dispatch(
        mockReq("/x/1"),
        mockRes(),
        routeResolution({ matchedPathname: "/x/[id]" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
    });

    it("persists fully keyed partial-prefetch entries through the shared cache", async () => {
      async function dispatchWithAllowQuery(allowQuery: string[]) {
        const { calls, invoker } = invokerCapture();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/x/[category]/[id]", vi.fn(), "APP_PAGE"),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
          pprRoutes: {},
          pprCapableRoutes: {
            "/x/[category]/[id]": { rootParams: [], allowQuery },
          },
          incrementalCacheShared: true,
          partialPrefetching: true,
          rscConfig,
          localHandlerInvoker: invoker as any,
        });
        await dispatcher.dispatch(
          mockReq("/x/shoes/1"),
          mockRes(),
          routeResolution({
            matchedPathname: "/x/[category]/[id]",
            routeMatches: { category: "shoes", id: "1" },
          }),
        );
        return calls[0];
      }

      const fullyKeyed = await dispatchWithAllowQuery(["nxtPcategory", "nxtPid"]);
      expect(fullyKeyed.minimalMode).toBe(false);
      expect(fullyKeyed.responsePrefix).toBeUndefined();

      // A key that strips `id` marks it never-prerenderable. Since Next 16.5 a minimal render
      // receiving `id` concretely renders it into a complete per-value page (the platform is
      // expected to pass a `[id]` placeholder instead), so Next's own entrypoint owns the
      // deferral: it caches the `/x/shoes/[id]` shell and resumes `id` per request.
      const missingParam = await dispatchWithAllowQuery(["nxtPcategory"]);
      expect(missingParam.minimalMode).toBe(false);
      expect(missingParam.responsePrefix).toBeUndefined();
    });

    it("stays minimal for a route absent from BOTH pprRoutes and pprCapableRoutes", async () => {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: { "/other/[id]": { rootParams: ["lang"] } },
        incrementalCacheShared: true,
        rscConfig,
        localHandlerInvoker: invoker as any,
      });
      await dispatcher.dispatch(
        mockReq("/x/1"),
        mockRes(),
        routeResolution({ matchedPathname: "/x/[id]" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
    });

    // The gate is still conditioned on someone owning the shell cache: with neither
    // incrementalCacheShared nor entrypointOwnsPprShell there is no resume owner, so
    // pprCapableRoutes alone must not flip minimal mode.
    it("stays minimal when no cache owner is configured", async () => {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {},
        pprCapableRoutes: { "/x/[id]": { rootParams: ["lang"] } },
        incrementalCacheShared: false,
        entrypointOwnsPprShell: false,
        rscConfig,
        localHandlerInvoker: invoker as any,
      });
      await dispatcher.dispatch(
        mockReq("/x/1"),
        mockRes(),
        routeResolution({ matchedPathname: "/x/[id]" }),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
    });

    // Manifests emitted during the N16b experiment carried an inert `wouldPostpone` property.
    // Rolling upgrades may still load one. Keep proving that the old property cannot change the
    // root-param gate: the build-time state did not discriminate the two runtime behaviors.
    //
    //   with the rung:    app-dir/fallback-shells  8 passed / 5 failed
    //   without the rung: app-dir/fallback-shells 13 passed / 0 failed
    //   (and cache-components-allow-otel-spans stayed 3/1 either way — the rung only traded
    //    `early-span` for `prerendering at runtime` in the same file.)
    //
    // The current manifest no longer emits the property. Option D uses the live render result
    // instead, while this table pins compatibility with an outgoing build.
    describe("legacy wouldPostpone entries are ignored", () => {
      // (has build shell, has root params, wouldPostpone) → expected minimalMode.
      // A build never emits shell-bearing AND pprCapableRoutes for the same template — manifest.ts
      // keeps the two maps disjoint and tests that — but the rows are included anyway to pin that
      // `wouldPostpone` never moves the answer in either direction.
      const rows: Array<[boolean, boolean, boolean, boolean]> = [
        // hasShell, rootParams, wouldPostpone, expected minimalMode
        [false, false, false, true], // fallback-shells without-io/without-suspense: MINIMAL
        [false, false, true, true], // early-span: STILL minimal — the rung was measured out (above)
        [false, true, false, false], // unresolved root params (the live shell-less reason)
        [false, true, true, false], // …and wouldPostpone does not subtract from it
        // A missing build shell with no root params uses minimal runtime capture. Root params
        // still require Next to own shell selection and therefore remain non-minimal.
        [true, false, false, true],
        [true, false, true, true],
        [true, true, false, false], // root params always win
        [true, true, true, false],
      ];

      for (const [hasShell, hasRootParams, wouldPostpone, expected] of rows) {
        it(`shell=${hasShell} rootParams=${hasRootParams} wouldPostpone=${wouldPostpone} → minimalMode=${expected}`, async () => {
          const { calls, invoker } = invokerCapture();
          const dispatcher = createDispatcher({
            handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
            poolName: "ssr",
            buildId: "test123",
            staticAssets: [],
            pprRoutes: hasShell
              ? {
                  "/x/[id]": {
                    postponedState: "token",
                    // Deliberately ABSENT on disk: these rows pin the unusable-shell
                    // degradation (non-minimal complete render).
                    fallbackFilePath: ".next/server/app/x/[id].html",
                  },
                }
              : {},
            pprCapableRoutes: {
              "/x/[id]": { rootParams: hasRootParams ? ["lang"] : [], wouldPostpone },
            } as any,
            incrementalCacheShared: true,
            rscConfig,
            localHandlerInvoker: invoker as any,
          });
          await dispatcher.dispatch(
            mockReq("/x/1"),
            mockRes(),
            routeResolution({ matchedPathname: "/x/[id]" }),
          );
          expect(calls).toHaveLength(1);
          expect(calls[0].minimalMode).toBe(expected);
        });
      }

      // A shell-less runtime-capture route cannot resume a dynamic RSC request at the adapter
      // boundary. The parent-recovery ladder must find the base route and hand that request to
      // Next non-minimally; otherwise the entrypoint returns an incomplete runtime stage.
      it("runs non-minimal for a .rsc flight output whose base route needs runtime capture", async () => {
        const { calls, invoker } = invokerCapture();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
          pprRoutes: {},
          pprCapableRoutes: { "/x/[id]": { rootParams: [], wouldPostpone: true } } as any,
          entrypointOwnsPprShell: true,
          rscConfig,
          localHandlerInvoker: invoker as any,
        });
        await dispatcher.dispatch(
          mockReq("/x/1", { rsc: "1" }),
          mockRes(),
          routeResolution({ matchedPathname: "/x/[id].rsc" }),
        );
        expect(calls).toHaveLength(1);
        expect(calls[0].minimalMode).toBe(false);
      });

      // The gate is still conditioned on someone owning the shell cache. With no resume owner
      // there is nothing to hand the shell lifecycle to, so wouldPostpone alone must not flip it.
      it("stays minimal for a wouldPostpone route when no cache owner is configured", async () => {
        const { calls, invoker } = invokerCapture();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
          pprRoutes: {},
          pprCapableRoutes: { "/x/[id]": { rootParams: [], wouldPostpone: true } } as any,
          incrementalCacheShared: false,
          entrypointOwnsPprShell: false,
          rscConfig,
          localHandlerInvoker: invoker as any,
        });
        await dispatcher.dispatch(
          mockReq("/x/1"),
          mockRes(),
          routeResolution({ matchedPathname: "/x/[id]" }),
        );
        expect(calls).toHaveLength(1);
        expect(calls[0].minimalMode).toBe(true);
      });

      // Back-compat: a manifest built before N16b carries only `rootParams`. A missing bit must
      // degrade to the pre-N16b behavior (minimal), never be read as "would postpone".
      it("treats a pre-N16b entry with no wouldPostpone key as minimal", async () => {
        const { calls, invoker } = invokerCapture();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
          pprRoutes: {},
          pprCapableRoutes: { "/x/[id]": { rootParams: [] } },
          incrementalCacheShared: true,
          rscConfig,
          localHandlerInvoker: invoker as any,
        });
        await dispatcher.dispatch(
          mockReq("/x/1"),
          mockRes(),
          routeResolution({ matchedPathname: "/x/[id]" }),
        );
        expect(calls).toHaveLength(1);
        expect(calls[0].minimalMode).toBe(true);
      });

      // A wouldPostpone template has NO shell file, so nothing may be injected or prepended —
      // the whole point of running non-minimal is that Next owns the shell lifecycle.
      it("injects no postponed token and prepends no shell for a wouldPostpone route", async () => {
        const { calls, invoker } = invokerCapture();
        const dispatcher = createDispatcher({
          handlerLoader: handlerLoaderFor("/x/[id]", vi.fn(), "APP_PAGE"),
          poolName: "ssr",
          buildId: "test123",
          staticAssets: [],
          pprRoutes: {},
          pprCapableRoutes: { "/x/[id]": { rootParams: [], wouldPostpone: true } } as any,
          incrementalCacheShared: true,
          rscConfig,
          localHandlerInvoker: invoker as any,
        });
        await dispatcher.dispatch(
          mockReq("/x/1"),
          mockRes(),
          routeResolution({ matchedPathname: "/x/[id]" }),
        );
        expect(calls).toHaveLength(1);
        expect(calls[0].responsePrefix).toBeUndefined();
        expect(calls[0].invocationHeaders).toBeUndefined();
      });
    });
  });

  it("keeps non-PPR handlers minimal when incrementalCacheShared is set", async () => {
    const { calls, invoker } = invokerCapture();
    const dispatcher = createDispatcher({
      handlerLoader: handlerLoaderFor("/api/echo", vi.fn()),
      poolName: "ssr",
      buildId: "test123",
      staticAssets: [],
      pprRoutes,
      incrementalCacheShared: true,
      localHandlerInvoker: invoker as any,
    });
    await dispatcher.dispatch(mockReq("/api/echo"), mockRes(), routeResolution());
    expect(calls).toHaveLength(1);
    expect(calls[0].minimalMode).toBe(true);
  });

  it("still injects the build token for PPR when NO cache handler owns the shell", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-shell-"));
    const shellFile = path.join(dir, "ppr-page.html");
    writeFileSync(shellFile, "<html>shell</html>");
    try {
      const { calls, invoker } = invokerCapture();
      const dispatcher = createDispatcher({
        handlerLoader: handlerLoaderFor("/ppr-page", vi.fn()),
        poolName: "ssr",
        buildId: "test123",
        staticAssets: [],
        pprRoutes: {
          "/ppr-page": { postponedState: "token", fallbackFilePath: shellFile },
        },
        incrementalCacheShared: false,
        localHandlerInvoker: invoker as any,
      });
      const req = mockReq("/ppr-page");
      await dispatcher.dispatch(req, mockRes(), routeResolution({ matchedPathname: "/ppr-page" }));
      expect(calls).toHaveLength(1);
      expect(calls[0].minimalMode).toBe(true);
      const meta = (req as any)[Symbol.for("NextInternalRequestMeta")];
      expect(meta?.postponed).toBe("token");
      // Document requests get the persisted shell prepended to the resume stream.
      expect(calls[0].responsePrefix?.filePath).toBe(shellFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// N13: NEXT_ENABLE_ADAPTER harness only. A concrete path served through an SSG/ISR app
// template has no build artifact of its own, so minimal mode made the entrypoint
// re-render it every request and emit NO x-nextjs-cache — the harness (which stands
// Next's filesystem cache in for the platform cache) never saw the MISS→HIT transition
// `next start` reports. Production is unaffected: Valkey + Cloud CDN own cache status.
describe("emulated platform cache: SSG app templates", () => {
  const staticAssets = [
    {
      pathname: "/rewrite/foo",
      filePath: ".next/server/app/rewrite/foo.html",
      cacheControl: "public, max-age=0, must-revalidate",
      prerender: true,
    },
  ] as any;

  function capture() {
    const calls: any[] = [];
    const invoker = vi.fn(async (args: any) => {
      calls.push(args);
    });
    return { calls, invoker };
  }

  const base = {
    poolName: "ssr",
    buildId: "test123",
    staticAssets,
    outputIds: ["/rewrite/[slug]"],
  };

  it("runs a concrete path under an SSG template NON-minimal so Next reports cache status", async () => {
    const { calls, invoker } = capture();
    const dispatcher = createDispatcher({
      ...base,
      handlerLoader: handlerLoaderFor("/rewrite/[slug]", vi.fn(), "APP_PAGE"),
      emulatePlatformCache: true,
      localHandlerInvoker: invoker as any,
    } as any);

    await dispatcher.dispatch(
      mockReq("/rewrite/not-broken"),
      mockRes(),
      routeResolution({ matchedPathname: "/rewrite/not-broken" }),
    );

    expect(calls[0].minimalMode).toBe(false);
  });

  it("stays minimal without the platform-cache emulation (production)", async () => {
    const { calls, invoker } = capture();
    const dispatcher = createDispatcher({
      ...base,
      handlerLoader: handlerLoaderFor("/rewrite/[slug]", vi.fn(), "APP_PAGE"),
      localHandlerInvoker: invoker as any,
    } as any);

    await dispatcher.dispatch(
      mockReq("/rewrite/not-broken"),
      mockRes(),
      routeResolution({ matchedPathname: "/rewrite/not-broken" }),
    );

    expect(calls[0].minimalMode).toBe(true);
  });

  // This emulation is for PLAIN SSG/ISR only. A PPR template also owns concrete
  // generateStaticParams prerenders whose assets carry no `ppr` flag (only outputs with a
  // postponed state get one), so they are indistinguishable from SSG instances here. Flipping
  // them non-minimal made Next resume a fallback shell upstream does not resume — that is the
  // second, independent cause of the app-dir/fallback-shells regression (narrowing the N16 gate
  // alone left all 5 failures in place). pprCapableRoutes membership is the PPR marker.
  it("stays minimal for a concrete path under a PPR template (pprCapableRoutes)", async () => {
    const { calls, invoker } = capture();
    const dispatcher = createDispatcher({
      ...base,
      handlerLoader: handlerLoaderFor("/rewrite/[slug]", vi.fn(), "APP_PAGE"),
      emulatePlatformCache: true,
      pprCapableRoutes: { "/rewrite/[slug]": { rootParams: [] } },
      localHandlerInvoker: invoker as any,
    } as any);

    await dispatcher.dispatch(
      mockReq("/rewrite/not-broken"),
      mockRes(),
      routeResolution({ matchedPathname: "/rewrite/not-broken" }),
    );

    expect(calls[0].minimalMode).toBe(true);
  });
});

// Survey batch 2 (plans/lessons-from-sibling-adapters.md Tier 3 #22, adapter-bun rule 3):
// a pages-router fallback page's FIRST miss streams through Next's private no-store branch
// while carrying `x-nextjs-cache: MISS` — the response bytes themselves are the fully
// cacheable page. Left as-is, Cloud CDN would treat a cacheable page as permanently
// uncacheable. The x-nextjs-cache branch of the rewrite deliberately outranks the
// keep-stricter-verdict guard (unlike the x-nextjs-prerender/postponed branches above,
// where private marks genuinely per-request bytes).
describe("pages-router fallback first-MISS cache-control (survey Tier 3 #22)", () => {
  it("rewrites the private first-MISS verdict on an x-nextjs-cache-marked response to public must-revalidate", async () => {
    const handler: NodeHandler = (_req, res) => {
      res.writeHead(200, {
        "x-nextjs-cache": "MISS",
        "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate",
        "content-type": "text/html",
      });
      res.end("<p>fallback page</p>");
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/fallback/first-miss"), res, routeResolution());
    expect(res._headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
  });
});

describe("writeInnerResponse fast-path vs streaming flush", () => {
  it("delivers small complete responses in a single writeHead + end(body) without write() or flushHeaders() (M3)", async () => {
    const handler: NodeHandler = (_req, res) => {
      const body = JSON.stringify({ ok: true });
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
      });
      res.end(body);
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    const flushHeaders = vi.fn();
    const writeSpy = vi.fn(res.write);
    const endSpy = vi.fn(res.end);
    (res as any).flushHeaders = flushHeaders;
    res.write = writeSpy as any;
    res.end = endSpy as any;

    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    expect(res._status).toBe(200);
    expect(res._body).toBe('{"ok":true}');
    expect(res._ended).toBe(true);
    expect(flushHeaders).not.toHaveBeenCalled();
    // Single-call fast path: body goes directly to res.end(buffer), never res.write() + res.end().
    expect(writeSpy).not.toHaveBeenCalled();
    expect(endSpy).toHaveBeenCalledTimes(1);
    const endBody = endSpy.mock.calls[0]?.[0];
    expect(Buffer.isBuffer(endBody)).toBe(true);
    expect(String(endBody)).toBe('{"ok":true}');
  });

  it("delivers empty 204 responses via the single-call fast path without flushHeaders() or write()", async () => {
    const handler: NodeHandler = (_req, res) => {
      res.writeHead(204);
      res.end();
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    const flushHeaders = vi.fn();
    const writeSpy = vi.fn(res.write);
    const endSpy = vi.fn(res.end);
    (res as any).flushHeaders = flushHeaders;
    res.write = writeSpy as any;
    res.end = endSpy as any;

    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    expect(res._status).toBe(204);
    expect(res._body).toBe("");
    expect(res._ended).toBe(true);
    expect(flushHeaders).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(endSpy.mock.calls[0]?.[0]).toBeUndefined();
  });

  it("flushes headers immediately for streaming responses whose first chunk arrives later (N36)", async () => {
    const handler: NodeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      setTimeout(() => {
        res.write("data: hello\n\n");
        res.end();
      }, 40);
    };
    const dispatcher = makeDispatcher(handler);
    const res = mockRes();
    const events: string[] = [];
    (res as any).flushHeaders = () => events.push("flushHeaders");
    const origWrite = res.write;
    res.write = ((chunk: Buffer | string) => {
      events.push("write");
      return origWrite(chunk);
    }) as any;

    await dispatcher.dispatch(mockReq("/api/echo"), res, routeResolution());
    expect(res._status).toBe(200);
    expect(res._body).toBe("data: hello\n\n");
    expect(events[0]).toBe("flushHeaders");
    expect(events).toContain("write");
  });
});
