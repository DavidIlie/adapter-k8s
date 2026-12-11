// tests/pool-server/go-runtime.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  GoProcessManager,
  buildGoRequestHeaders,
  buildGoResponseHeaders,
  goChildEnv,
  type GoInvokeOptions,
  type GoProcessManagerOptions,
} from "../../src/pool-server/go-runtime.js";
import {
  buildGoRouteFixture,
  goToolchainAvailable,
  writeNodeGoRouteFixture,
  type GoRouteFixture,
} from "../helpers/go-route-fixture.js";

const silentLog = { log: () => {}, warn: () => {}, error: () => {} };

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  rawHeaders: string[];
  body: string;
}

function send(
  port: number,
  options: {
    path: string;
    method?: string;
    headers?: Record<string, string | string[]>;
    body?: string;
  },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body: Buffer.concat(chunks).toString(),
          }),
        );
        res.on("error", reject);
        res.on("close", () => {
          if (!res.complete) reject(new Error("response truncated"));
        });
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("goChildEnv", () => {
  it("keeps the application environment and replaces PORT", () => {
    const env = goChildEnv({ PORT: "3000", DATABASE_URL: "postgres://db", PATH: "/bin" }, 41234);
    expect(env).toEqual({ PORT: "41234", DATABASE_URL: "postgres://db", PATH: "/bin" });
  });

  it("withholds the adapter's internal credentials", () => {
    const env = goChildEnv(
      {
        INTERNAL_HEADER_SECRET: "dispatch",
        INTERNAL_SECRET: "legacy",
        ADAPTER_K8S_INTERNAL_SECRET_KEY: "signing-key",
        VALKEY_URL: "rediss://valkey:6379",
        VALKEY_AUTH: "valkey-pass",
        VALKEY_CA_CERT: "-----BEGIN CERTIFICATE-----",
        __NEXT_PREVIEW_MODE_ID: "id",
        __NEXT_PREVIEW_MODE_SIGNING_KEY: "sign",
        __NEXT_PREVIEW_MODE_ENCRYPTION_KEY: "enc",
        __NEXT_GO_TOKEN: "token",
        APP_SETTING: "kept",
      },
      41234,
    );
    expect(env).toEqual({ PORT: "41234", APP_SETTING: "kept" });
  });
});

describe("buildGoRequestHeaders", () => {
  it("sets x-matched-path from the routing decision only and keeps application headers", () => {
    // sets x-matched-path from the routing decision only
    const headers = buildGoRequestHeaders(
      { "x-matched-path": "/api/admin", accept: "*/*" },
      "/api/public",
    );
    expect(headers).toEqual({ accept: "*/*", "x-matched-path": "/api/public" });
    {
      // keeps application headers, including repeated values
      const headers = buildGoRequestHeaders(
        {
          host: "app.example",
          authorization: "Bearer t",
          cookie: "a=1; b=2",
          "x-forwarded-for": "203.0.113.9",
          "x-custom": "v",
        },
        "/api/public",
      );
      expect(headers).toEqual({
        host: "app.example",
        authorization: "Bearer t",
        cookie: "a=1; b=2",
        "x-forwarded-for": "203.0.113.9",
        "x-custom": "v",
        "x-matched-path": "/api/public",
      });
    }
  });

  it("drops dispatch headers, credentials, and Next's private request controls", () => {
    const inbound: Record<string, string> = {
      "x-internal-dispatch-proof": "proof",
      "x-internal-secret": "secret",
      "x-output-id": "/api/admin",
      "x-matched-pathname": "/api/admin",
      "x-mw-evaluated": "ran",
      "x-upstream-pool": "other",
      "x-route-matches": "{}",
      "x-invoke-path": "/api/admin",
      "x-invoke-query": "{}",
      "x-mw-request-headers": "{}",
      "x-adapter-k8s-forwarded-host": "evil.example",
      "x-adapter-k8s-execution-deadline": "1",
      "x-prerender-revalidate": "id",
      "x-prerender-revalidate-if-generated": "1",
      "x-next-internal-go-token": "token",
      "X-Next-Internal-Anything": "1",
      "x-middleware-rewrite": "/api/admin",
      "x-now-route-matches": "1",
    };
    expect(buildGoRequestHeaders(inbound, "/api/public")).toEqual({
      "x-matched-path": "/api/public",
    });
  });

  it("drops hop-by-hop headers and those the Connection header nominates", () => {
    const headers = buildGoRequestHeaders(
      {
        connection: "keep-alive, x-tunnelled",
        "keep-alive": "timeout=5",
        "transfer-encoding": "chunked",
        te: "trailers",
        upgrade: "h2c",
        expect: "100-continue",
        "x-tunnelled": "1",
        "content-type": "text/plain",
      },
      "/api/public",
    );
    expect(headers).toEqual({ "content-type": "text/plain", "x-matched-path": "/api/public" });
  });
});

describe("buildGoResponseHeaders", () => {
  it("keeps every Set-Cookie value and drops the hop's connection fields", () => {
    expect(
      buildGoResponseHeaders({
        "set-cookie": ["a=1", "b=2"],
        "content-type": "text/plain",
        connection: "close, x-hop",
        "x-hop": "1",
        "transfer-encoding": "chunked",
        "keep-alive": "timeout=5",
      }),
    ).toEqual({ "set-cookie": ["a=1", "b=2"], "content-type": "text/plain" });
  });
});

// The real compiled Go route server is the stronger proof; the Node stand-in exists so hosts
// WITHOUT a Go toolchain still exercise the manager's process/HTTP contract. When Go is present
// the stand-in repeats identical assertions against a weaker fixture, so it only runs without it.
const fixtures: Array<{ kind: "go" | "node"; available: boolean }> = goToolchainAvailable()
  ? [{ kind: "go", available: true }]
  : [
      { kind: "node", available: true },
      { kind: "go", available: false },
    ];

for (const { kind, available } of fixtures) {
  const title =
    kind === "go"
      ? "GoProcessManager with a compiled Go route server"
      : "GoProcessManager with the Node stand-in";
  describe.skipIf(!available)(title, () => {
    let root: string;
    let fixture: GoRouteFixture;
    let front: Server;
    let frontPort: number;
    let handle: (req: IncomingMessage, res: ServerResponse) => void;
    const managers: GoProcessManager[] = [];

    beforeAll(async () => {
      root = realpathSync(mkdtempSync(path.join(os.tmpdir(), `adapter-go-runtime-${kind}-`)));
      fixture =
        kind === "go"
          ? buildGoRouteFixture(path.join(root, "bin"))
          : writeNodeGoRouteFixture(path.join(root, "bin"));
      // Stands in for the pool server: a real HTTP hop in front of invoke().
      front = createServer((req, res) => handle(req, res));
      await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
      frontPort = (front.address() as AddressInfo).port;
    }, 240_000);

    afterEach(async () => {
      await Promise.all(managers.splice(0).map((m) => m.close({ drainMs: 0, killGraceMs: 500 })));
    });

    afterAll(async () => {
      front.closeAllConnections();
      await new Promise<void>((resolve) => front.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    });

    function manager(
      overrides: Partial<GoProcessManagerOptions> = {},
      env: NodeJS.ProcessEnv = {},
    ): GoProcessManager {
      const created = new GoProcessManager({
        executablePath: fixture.executablePath,
        cwd: root,
        env: { PATH: process.env.PATH, ...env },
        log: silentLog,
        restartBackoffMs: 20,
        maxRestartBackoffMs: 80,
        ...overrides,
      });
      managers.push(created);
      return created;
    }

    async function ready(
      overrides: Partial<GoProcessManagerOptions> = {},
      env: NodeJS.ProcessEnv = {},
    ): Promise<GoProcessManager> {
      const created = manager(overrides, env);
      created.start();
      expect(await created.waitUntilReady(20_000)).toBe(true);
      return created;
    }

    function route(target: GoProcessManager, options: (req: IncomingMessage) => GoInvokeOptions) {
      handle = (req, res) => void target.invoke(req, res, options(req));
    }

    it("is ready once the child accepts connections, never on a reserved port", async () => {
      // is not ready before start and ready once the child accepts connections
      const m = manager();
      expect(m.isReady()).toBe(false);
      m.start();
      expect(await m.waitUntilReady(20_000)).toBe(true);
      expect(m.isReady()).toBe(true);
      expect(m.port()).toBeGreaterThan(0);
      {
        // never hands the child a reserved port
        const m = await ready({ reservedPorts: [frontPort] });
        expect(m.port()).not.toBe(frontPort);
      }
    });

    it("dispatches by the resolved output id and ignores a client x-matched-path", async () => {
      const m = await ready();
      route(m, (req) => ({ outputId: "/api/echo", destinationUrl: req.url ?? "/" }));
      // The spoofed value names a different route; honoring it would exit the child.
      const reply = await send(frontPort, {
        path: "/api/echo?x=1",
        headers: {
          "x-matched-path": "/api/crash",
          "x-next-internal-go-token": "spoof",
          "x-internal-dispatch-proof": "spoof",
          "x-internal-secret": "spoof",
          "x-output-id": "/api/crash",
          "x-matched-pathname": "/api/crash",
          "x-mw-evaluated": "ran",
          "x-upstream-pool": "other",
          "x-prerender-revalidate": "spoof",
          "x-prerender-revalidate-if-generated": "1",
          authorization: "Bearer app-token",
          "x-custom": "kept",
        },
      });
      expect(reply.status).toBe(200);
      const seen = JSON.parse(reply.body);
      expect(seen.route).toBe("echo");
      expect(seen.uri).toBe("/api/echo?x=1");
      expect(seen.host).toBe(`127.0.0.1:${frontPort}`);
      // Exactly one value, the pool's: the child refuses a request carrying two.
      expect(seen.headers["X-Matched-Path"]).toEqual(["/api/echo"]);
      expect(seen.headers.Authorization).toEqual(["Bearer app-token"]);
      expect(seen.headers["X-Custom"]).toEqual(["kept"]);
      for (const name of Object.keys(seen.headers)) {
        expect(name.toLowerCase()).not.toMatch(
          /^x-(next-internal-|internal-|output-id|matched-pathname|mw-|upstream-pool|prerender-)/,
        );
      }
      expect(m.isReady()).toBe(true);
    });

    it("answers 404 from the child for an output id it does not serve", async () => {
      const m = await ready();
      route(m, () => ({ outputId: "/api/unknown", destinationUrl: "/api/unknown" }));
      expect((await send(frontPort, { path: "/api/unknown" })).status).toBe(404);
    });

    it("forwards the rewrite destination URL so dynamic routes resolve their params", async () => {
      const m = await ready();
      route(m, () => ({
        outputId: "/api/items/[id]",
        destinationUrl: "/api/items/42?from=rewrite&tag=a&tag=b",
      }));
      const reply = await send(frontPort, { path: "/alias/42" });
      expect(reply.status).toBe(200);
      expect(reply.body).toBe("item=42 uri=/api/items/42?from=rewrite&tag=a&tag=b");

      // The public path of the rewrite source does not match the route: the child 404s,
      // which is why the destination, not the request URL, must be forwarded.
      route(m, (req) => ({ outputId: "/api/items/[id]", destinationUrl: req.url ?? "/" }));
      expect((await send(frontPort, { path: "/alias/42" })).status).toBe(404);
    });

    it("streams the request body and preserves the method", async () => {
      const m = await ready();
      route(m, (req) => ({ outputId: "/api/echo", destinationUrl: req.url ?? "/" }));
      for (const method of ["PUT", "DELETE"]) {
        const reply = await send(frontPort, {
          path: "/api/echo",
          method,
          headers: { "content-type": "text/plain", "transfer-encoding": "chunked" },
          body: `streamed ${method} body`,
        });
        const seen = JSON.parse(reply.body);
        expect(seen.method).toBe(method);
        expect(seen.body).toBe(`streamed ${method} body`);
      }
    });

    it("drops client content-length on GET so the child never stalls waiting for a body", async () => {
      const m = await ready();
      route(m, (req) => ({ outputId: "/api/echo", destinationUrl: req.url ?? "/" }));
      const reply = await send(frontPort, {
        path: "/api/echo",
        method: "GET",
        headers: { "content-length": "0" },
      });
      const seen = JSON.parse(reply.body);
      expect(seen.method).toBe("GET");
      expect(seen.headers["Content-Length"]).toBeUndefined();
    });

    it("replays a body the pool already consumed", async () => {
      const m = await ready();
      handle = (req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          void m.invoke(req, res, {
            outputId: "/api/echo",
            destinationUrl: "/api/echo",
            bufferedBody: Buffer.concat(chunks),
          });
        });
      };
      const reply = await send(frontPort, { path: "/api/echo", method: "POST", body: "buffered" });
      const seen = JSON.parse(reply.body);
      expect(seen.method).toBe("POST");
      expect(seen.body).toBe("buffered");
      expect(seen.headers["Content-Length"]).toEqual(["8"]);
    });

    it("relays status, headers and every Set-Cookie value, composing with the pool's writeHead wrappers", async () => {
      // relays status, headers, and every Set-Cookie value
      const m = await ready();
      route(m, () => ({ outputId: "/api/cookies", destinationUrl: "/api/cookies" }));
      const reply = await send(frontPort, { path: "/api/cookies" });
      expect(reply.status).toBe(201);
      expect(reply.body).toBe("cookies");
      expect(reply.headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/; HttpOnly"]);
      expect(reply.headers["x-from-go"]).toBe("yes");
      // Two header lines on the wire, not one folded value.
      const cookieLines = reply.rawHeaders.filter(
        (value, index) => index % 2 === 0 && value.toLowerCase() === "set-cookie",
      );
      expect(cookieLines).toHaveLength(2);
      {
        // composes with a writeHead wrapper the way the pool's response wrappers hook in
        const m = await ready();
        handle = (req, res) => {
          const original = res.writeHead.bind(res);
          res.writeHead = ((status: number, headers: Record<string, string | string[]>) =>
            original(status, { ...headers, "cache-control": "no-cache" })) as typeof res.writeHead;
          void m.invoke(req, res, { outputId: "/api/cookies", destinationUrl: "/api/cookies" });
        };
        const reply = await send(frontPort, { path: "/api/cookies" });
        expect(reply.headers["cache-control"]).toBe("no-cache");
        expect(reply.headers["set-cookie"]).toHaveLength(2);
      }
    });

    it("runs the child in the project directory without the adapter's credentials", async () => {
      const m = await ready(
        {},
        {
          APP_SETTING: "from-app",
          PORT: "3000",
          INTERNAL_HEADER_SECRET: "dispatch-secret",
          INTERNAL_SECRET: "legacy-secret",
          __NEXT_PREVIEW_MODE_ID: "preview-id",
          __NEXT_PREVIEW_MODE_SIGNING_KEY: "signing",
          __NEXT_PREVIEW_MODE_ENCRYPTION_KEY: "encryption",
        },
      );
      route(m, () => ({ outputId: "/api/echo", destinationUrl: "/api/echo" }));
      const seen = JSON.parse((await send(frontPort, { path: "/api/echo" })).body);
      expect(realpathSync(seen.cwd)).toBe(root);
      expect(seen.pid).toBe(m.pid());
      expect(seen.env).toEqual({
        PORT: String(m.port()),
        APP_SETTING: "from-app",
        INTERNAL_HEADER_SECRET: "",
        INTERNAL_SECRET: "",
        __NEXT_PREVIEW_MODE_ID: "",
        __NEXT_PREVIEW_MODE_SIGNING_KEY: "",
        __NEXT_PREVIEW_MODE_ENCRYPTION_KEY: "",
      });
    });

    it("delivers the response head before a streaming handler finishes", async () => {
      const m = await ready();
      route(m, () => ({ outputId: "/api/stream", destinationUrl: "/api/stream?ms=400" }));
      const started = Date.now();
      const firstChunkAt = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          { host: "127.0.0.1", port: frontPort, path: "/api/stream", agent: false },
          (res) => {
            res.once("data", () => resolve(Date.now() - started));
            res.resume();
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(firstChunkAt).toBeLessThan(300);
    });

    it("answers 504 when maxDuration elapses before the response head", async () => {
      const marker = path.join(root, `marker-duration-${kind}`);
      const m = await ready({}, { FIXTURE_MARKER: marker });
      route(m, () => ({
        outputId: "/api/slow",
        destinationUrl: "/api/slow?ms=5000",
        maxDurationMs: 100,
      }));
      const started = Date.now();
      const reply = await send(frontPort, { path: "/api/slow" });
      expect(reply.status).toBe(504);
      expect(Date.now() - started).toBeLessThan(3_000);
      // The upstream request was dropped, which cancels the handler's context.
      await until(() => existsSync(marker) && /cancelled slow/.test(readFileSync(marker, "utf8")));
      expect(m.isReady()).toBe(true);
    });

    it("cuts a streaming response that outlives maxDuration instead of completing it", async () => {
      const m = await ready();
      route(m, () => ({
        outputId: "/api/stream",
        destinationUrl: "/api/stream?ms=5000",
        maxDurationMs: 150,
      }));
      await expect(send(frontPort, { path: "/api/stream" })).rejects.toThrow();
    });

    it("answers 504 when the response head deadline elapses", async () => {
      const m = await ready();
      route(m, () => ({
        outputId: "/api/slow",
        destinationUrl: "/api/slow?ms=5000",
        responseHeadTimeoutMs: 100,
      }));
      expect((await send(frontPort, { path: "/api/slow" })).status).toBe(504);
    });

    it("does not apply the head deadline to a response that already started", async () => {
      const m = await ready();
      route(m, () => ({
        outputId: "/api/stream",
        destinationUrl: "/api/stream?ms=300",
        responseHeadTimeoutMs: 100,
      }));
      const reply = await send(frontPort, { path: "/api/stream" });
      expect(reply.status).toBe(200);
      expect(reply.body).toBe("first\nlast\n");
    });

    it("aborts the invocation when the signal fires", async () => {
      const marker = path.join(root, `marker-signal-${kind}`);
      const m = await ready({}, { FIXTURE_MARKER: marker });
      const controller = new AbortController();
      route(m, () => ({
        outputId: "/api/slow",
        destinationUrl: "/api/slow?ms=5000",
        signal: controller.signal,
      }));
      const pending = send(frontPort, { path: "/api/slow" });
      setTimeout(() => controller.abort(), 100);
      await expect(pending).rejects.toThrow();
      await until(() => existsSync(marker) && /cancelled slow/.test(readFileSync(marker, "utf8")));
    });

    it("cancels the handler when the client disconnects", async () => {
      const marker = path.join(root, `marker-client-${kind}`);
      const m = await ready({}, { FIXTURE_MARKER: marker });
      let settled = false;
      handle = (req, res) => {
        void m
          .invoke(req, res, { outputId: "/api/stream", destinationUrl: "/api/stream?ms=5000" })
          .then(() => {
            settled = true;
          });
      };
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          { host: "127.0.0.1", port: frontPort, path: "/api/stream", agent: false },
          (res) => {
            res.once("data", () => {
              req.destroy();
              resolve();
            });
          },
        );
        req.on("error", (error) => {
          if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
        });
        req.end();
      });
      await until(
        () => existsSync(marker) && /cancelled stream/.test(readFileSync(marker, "utf8")),
      );
      await until(() => settled);
    });

    it("turns unready on a crash, answers 502 for that request, then restarts", async () => {
      const m = await ready();
      const firstPid = m.pid();
      route(m, (req) => ({
        outputId: req.url === "/crash" ? "/api/crash" : "/api/echo",
        destinationUrl: "/api/echo",
      }));
      const crashed = await send(frontPort, { path: "/crash" });
      expect(crashed.status).toBe(502);
      await until(() => !m.isReady());

      // A request that races the restart gets a retryable answer, not a connection error.
      const during = await send(frontPort, { path: "/echo" });
      if (during.status !== 200) {
        expect(during.status).toBe(503);
        expect(during.headers["retry-after"]).toBe("1");
      }

      expect(await m.waitUntilReady(20_000)).toBe(true);
      expect(m.pid()).not.toBe(firstPid);
      const after = await send(frontPort, { path: "/echo" });
      expect(after.status).toBe(200);
      expect(JSON.parse(after.body).pid).toBe(m.pid());
    });

    it("gives up (staying unready) after repeated failed starts, a never-listening child or an unspawnable executable", async () => {
      // gives up after repeated failed starts and stays unready
      const reasons: string[] = [];
      const m = manager(
        { maxRapidCrashes: 2, onGiveUp: (reason) => reasons.push(reason) },
        { FIXTURE_EXIT_ON_START: "1" },
      );
      m.start();
      expect(await m.waitUntilReady(20_000)).toBe(false);
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toMatch(/exited with code 7; giving up after 3 consecutive failed starts/);
      expect(m.isReady()).toBe(false);
      expect(m.status()).toMatch(/giving up/);

      route(m, () => ({ outputId: "/api/echo", destinationUrl: "/api/echo" }));
      expect((await send(frontPort, { path: "/api/echo" })).status).toBe(503);
      // No further restarts are scheduled.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(reasons).toHaveLength(1);
      expect(m.pid()).toBeUndefined();
      {
        // kills a child that never listens and counts it as a failed start
        const marker = path.join(root, `marker-nolisten-${kind}`);
        const reasons: string[] = [];
        const m = manager(
          { startupTimeoutMs: 150, maxRapidCrashes: 1, onGiveUp: (reason) => reasons.push(reason) },
          { FIXTURE_NEVER_LISTEN: "1", FIXTURE_MARKER: marker },
        );
        m.start();
        expect(await m.waitUntilReady(20_000)).toBe(false);
        expect(reasons[0]).toMatch(/was killed by SIGKILL; giving up after 2 consecutive/);
        expect(m.isReady()).toBe(false);
      }
      {
        // gives up when the executable cannot be spawned
        const reasons: string[] = [];
        const m = manager({
          executablePath: path.join(root, "missing-executable"),
          maxRapidCrashes: 1,
          onGiveUp: (reason) => reasons.push(reason),
        });
        m.start();
        expect(await m.waitUntilReady(20_000)).toBe(false);
        expect(reasons[0]).toMatch(/could not be started/);
      }
    });

    it("stops the child on close and refuses further invocations", async () => {
      const m = await ready();
      const pid = m.pid()!;
      expect(processAlive(pid)).toBe(true);
      await m.close({ drainMs: 0, killGraceMs: 2_000 });
      expect(m.isReady()).toBe(false);
      await until(() => !processAlive(pid));

      route(m, () => ({ outputId: "/api/echo", destinationUrl: "/api/echo" }));
      expect((await send(frontPort, { path: "/api/echo" })).status).toBe(503);
      // Closing twice is a no-op, and a closed manager does not restart its child.
      await m.close();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(m.pid()).toBeUndefined();
    });

    it("lets an in-flight invocation finish before signalling the child", async () => {
      const m = await ready();
      const pid = m.pid()!;
      route(m, () => ({ outputId: "/api/slow", destinationUrl: "/api/slow?ms=300" }));
      const pending = send(frontPort, { path: "/api/slow" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await m.close({ drainMs: 5_000, killGraceMs: 2_000 });
      const reply = await pending;
      expect(reply.status).toBe(200);
      expect(reply.body).toBe("slow done");
      await until(() => !processAlive(pid));
    });

    it("bounds the drain and falls back to SIGKILL when the child ignores SIGTERM", async () => {
      const m = await ready({}, { FIXTURE_IGNORE_SIGTERM: "1" });
      const pid = m.pid()!;
      route(m, () => ({ outputId: "/api/slow", destinationUrl: "/api/slow?ms=30000" }));
      const pending = send(frontPort, { path: "/api/slow" }).catch((error: Error) => error);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();
      await m.close({ drainMs: 150, killGraceMs: 200 });
      expect(Date.now() - started).toBeLessThan(3_000);
      await until(() => !processAlive(pid));
      const outcome = await pending;
      // The child was killed with the request open: a 502, never a fabricated success.
      if (!(outcome instanceof Error)) expect(outcome.status).toBe(502);
    });
  });
}
