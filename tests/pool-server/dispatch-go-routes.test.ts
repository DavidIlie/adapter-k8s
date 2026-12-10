// tests/pool-server/dispatch-go-routes.test.ts
//
// The dispatcher's `runtime: "go"` branch: what it hands the Go runtime, and that a Go output
// can never fall through to the Node invoker (which would `import()` an executable).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import dns from "node:dns";
import { createDispatcher, type DispatcherOptions } from "../../src/pool-server/dispatch.js";
import type { GoInvokeOptions, GoRouteInvoker } from "../../src/pool-server/go-runtime.js";
import type { ResolveResult } from "../../src/pool-server/resolve.js";

const outputs: Record<string, { id: string; runtime: string; type: string }> = {
  // Under a basePath the manifest key carries it and Next's output id does not.
  "/base/api/go": { id: "/api/go", runtime: "go", type: "APP_ROUTE" },
  "/base/api/go/[id]": { id: "/api/go/[id]", runtime: "go", type: "APP_ROUTE" },
};

function handlerLoader() {
  return {
    load: vi.fn().mockRejectedValue(new Error("a Go output must never be loaded")),
    loadUpgrade: vi.fn(),
    cacheOwner: vi.fn().mockResolvedValue(undefined),
    has: vi.fn((id: string) => id in outputs),
    get: vi.fn((id: string) => outputs[id]),
  } as never;
}

function recordingInvoker() {
  const calls: Array<
    { url: string | undefined; headers: IncomingMessage["headers"] } & GoInvokeOptions
  > = [];
  const invoker: GoRouteInvoker = {
    isReady: () => true,
    async invoke(req: IncomingMessage, res: ServerResponse, options: GoInvokeOptions) {
      calls.push({ url: req.url, headers: { ...req.headers }, ...options });
      res.writeHead(200, { "content-type": "text/plain", "set-cookie": ["a=1", "b=2"] });
      res.end("from go");
    },
  };
  return { invoker, calls };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  vi.restoreAllMocks();
});

async function front(
  resolution: ResolveResult,
  options: Partial<DispatcherOptions>,
): Promise<number> {
  const dispatcher = createDispatcher({
    handlerLoader: handlerLoader(),
    poolName: "api",
    buildId: "b1",
    staticAssets: [],
    basePath: "/base",
    ...options,
  });
  const server = createServer((req, res) => {
    void dispatcher.dispatch(req, res, resolution).catch(() => {
      if (!res.headersSent) res.writeHead(599);
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function get(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; setCookie: string[] | undefined }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString(),
          setCookie: res.headers["set-cookie"],
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

const route = (overrides: Partial<Extract<ResolveResult, { kind: "route" }>> = {}): ResolveResult =>
  ({
    kind: "route",
    pool: "api",
    matchedPathname: "/base/api/go",
    routeMatches: null,
    resolvedHeaders: undefined,
    ...overrides,
  }) as ResolveResult;

describe("dispatching runtime: go outputs", () => {
  it("invokes the Go runtime with Next's output id and the request URL", async () => {
    const { invoker, calls } = recordingInvoker();
    const loader = handlerLoader();
    const port = await front(route(), { goRouteInvoker: invoker, handlerLoader: loader });

    const reply = await get(port, "/base/api/go?x=1", { "x-matched-path": "/api/other" });
    expect(reply).toEqual({ status: 200, body: "from go", setCookie: ["a=1", "b=2"] });
    expect(calls).toHaveLength(1);
    // The id, not the basePath-prefixed manifest key, and never the client's header.
    expect(calls[0]!.outputId).toBe("/api/go");
    expect(calls[0]!.destinationUrl).toBe("/base/api/go?x=1");
    expect((loader as { load: ReturnType<typeof vi.fn> }).load).not.toHaveBeenCalled();
  });

  it("forwards the rewrite destination, not the public URL, for a rewritten request", async () => {
    const { invoker, calls } = recordingInvoker();
    const port = await front(
      route({
        matchedPathname: "/base/api/go/[id]",
        routeMatches: { id: "42" },
        invokePath: "/base/api/go/42?from=rewrite",
        invocationQuery: { from: "rewrite" },
      }),
      { goRouteInvoker: invoker },
    );
    await get(port, "/base/alias/42");
    expect(calls[0]!.outputId).toBe("/api/go/[id]");
    expect(calls[0]!.destinationUrl).toBe("/base/api/go/42?from=rewrite");
    expect(calls[0]!.url).toBe("/base/alias/42");
  });

  it("passes the route's maxDuration and the pool's response-head budget", async () => {
    const { invoker, calls } = recordingInvoker();
    const port = await front(route(), {
      goRouteInvoker: invoker,
      routeExecutionTimeouts: { "/base/api/go": 30_000 },
      poolResponseHeadTimeouts: { api: 12_000 },
    });
    await get(port, "/base/api/go");
    expect(calls[0]!.maxDurationMs).toBeGreaterThan(29_000);
    expect(calls[0]!.maxDurationMs).toBeLessThanOrEqual(30_000);
    expect(calls[0]!.responseHeadTimeoutMs).toBe(12_000);
  });

  it("applies the middleware's request-header rewrite before the Go runtime sees the request", async () => {
    const { invoker, calls } = recordingInvoker();
    const port = await front(
      route({
        middlewareRequestHeaders: new Headers({ "x-authenticated-user": "alice" }),
      }),
      { goRouteInvoker: invoker },
    );
    await get(port, "/base/api/go", { "x-authenticated-user": "mallory", "x-dropped": "1" });
    expect(calls[0]!.headers["x-authenticated-user"]).toBe("alice");
    expect(calls[0]!.headers["x-dropped"]).toBeUndefined();
  });

  it("does not run a Go route this pool does not own", async () => {
    const { invoker, calls } = recordingInvoker();
    // The owning pool's Service name is looked up and the lookup fails, hermetically: the
    // cross-pool hop being attempted at all is what shows the request left this pool.
    const lookedUp: string[] = [];
    vi.spyOn(dns, "lookup").mockImplementation(((
      hostname: string,
      options: unknown,
      cb?: unknown,
    ) => {
      const listening = hostname === "127.0.0.1";
      if (!listening) lookedUp.push(hostname);
      const done = (typeof options === "function" ? options : cb) as (
        err: NodeJS.ErrnoException | null,
        address?: unknown,
        family?: number,
      ) => void;
      const all =
        typeof options === "object" && options !== null && "all" in options && options.all;
      queueMicrotask(() => {
        if (!listening) {
          done(
            Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }),
          );
        } else if (all) done(null, [{ address: "127.0.0.1", family: 4 }]);
        else done(null, "127.0.0.1", 4);
      });
    }) as never);
    const port = await front(route({ pool: "other" }), {
      goRouteInvoker: invoker,
      proxyTimeoutMs: 1_000,
      releaseName: "rel",
    });
    const reply = await get(port, "/base/api/go");
    expect(calls).toHaveLength(0);
    expect(lookedUp).toContain("rel-other-b1");
    expect(reply.status).toBeGreaterThanOrEqual(500);
  });

  it("answers 500 rather than importing the executable when the pool has no Go runtime", async () => {
    const loader = handlerLoader();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const port = await front(route(), { handlerLoader: loader });
    const reply = await get(port, "/base/api/go");
    expect(reply.status).toBe(500);
    expect((loader as { load: ReturnType<typeof vi.fn> }).load).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/has no Go runtime in this pool/));
  });
});
