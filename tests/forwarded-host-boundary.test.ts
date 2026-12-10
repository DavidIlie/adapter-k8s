// tests/forwarded-host-boundary.test.ts
// Forwarding-header trust boundary across both tiers (routing-service + pool-server), all pool
// consumers (Server Action CSRF, middleware redirect Location, initURL, WebSocket same-origin),
// and build-time config/template validation.
import type { IncomingMessage, ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertValidRoutingManifest,
  buildProofHeaderNames,
  computeDispatchProof,
  dispatchProofInputsFromRequest,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_FORWARDED_HOST_HEADER,
  parseRequestUrl,
  resolveForwardedHost,
  resolveForwardedProtocol,
  resolvePublicAuthority,
  validatedForwardedHost,
  validatedHostToken,
} from "../src/routing-common.js";
import {
  applyIncomingRequestTrustBoundary,
  createPoolServer,
  enforceDispatchBodyBinding,
} from "../src/pool-server/server.js";
import {
  applyMiddlewareRequestHeaders,
  createDispatcher,
  requestPublicAuthority,
} from "../src/pool-server/dispatch.js";
import { handleWebSocketUpgrade } from "../src/pool-server/websocket-upgrade.js";
import { createRequestHandler } from "../src/routing-service/handler.js";
import type { HeaderValue } from "../src/routing-service/ext-proc-types.js";
import { validateConfig } from "../src/config.js";
import { assertSafeTrustForwardedHost } from "../src/emit/templates/utils.js";
import { renderDeployment } from "../src/emit/templates/deployment.js";
import { renderRoutingServiceDeployment } from "../src/emit/templates/routing-service-deployment.js";
import { generateHelmChart } from "../src/emit/helm.js";
import { buildRoutingManifest } from "../src/manifest.js";
import type { K8sAdapterConfig, PoolDefinition, RoutingManifest } from "../src/types.js";

const SECRET = "test-forwarding-boundary-secret";
const savedSecret = process.env.INTERNAL_HEADER_SECRET;

afterEach(() => {
  if (savedSecret === undefined) delete process.env.INTERNAL_HEADER_SECRET;
  else process.env.INTERNAL_HEADER_SECRET = savedSecret;
});

function makeReq(
  url: string,
  headers: Record<string, string | string[] | undefined>,
  method = "GET",
  encrypted = false,
): IncomingMessage {
  const rawHeaders: string[] = [];
  const normalized: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    normalized[key.toLowerCase()] = value;
    for (const item of Array.isArray(value) ? value : [value]) {
      rawHeaders.push(key, item);
    }
  }
  return {
    url,
    method,
    httpVersion: "1.1",
    headers: normalized,
    rawHeaders,
    socket: { encrypted },
  } as unknown as IncomingMessage;
}

function makeRes() {
  const headers: Record<string, string | string[]> = {};
  let status = 200;
  let body = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    get statusCode() {
      return status;
    },
    set statusCode(v: number) {
      status = v;
    },
    setHeader(k: string, v: string | string[]) {
      headers[k.toLowerCase()] = v;
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    getHeaderNames() {
      return Object.keys(headers);
    },
    removeHeader(k: string) {
      delete headers[k.toLowerCase()];
    },
    writeHead(code: number, hdrs?: Record<string, string | string[]>) {
      status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
      }
      res.headersSent = true;
      return res;
    },
    write(chunk: string | Buffer) {
      body += chunk.toString();
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += chunk.toString();
      res.writableEnded = true;
      return res;
    },
    on() {
      return res;
    },
    once() {
      return res;
    },
    _status: () => status,
    _headers: headers,
    _body: () => body,
  };
  return res;
}

function makeManifest(overrides: Partial<RoutingManifest> = {}): RoutingManifest {
  return {
    routeGraph: {
      beforeMiddleware: [],
      beforeFiles: [],
      afterFiles: [],
      dynamicRoutes: [],
      onMatch: [],
      fallback: [],
      shouldNormalizeNextData: false,
      rsc: {
        header: "rsc",
        varyHeader: "rsc",
        prefetchHeader: "next-router-prefetch",
        didPostponeHeader: "x-nextjs-postponed",
        contentTypeHeader: "text/x-component",
        suffix: ".rsc",
        prefetchSuffix: ".prefetch.rsc",
        prefetchSegmentHeader: "next-router-segment-prefetch",
        prefetchSegmentDirSuffix: ".segments",
        prefetchSegmentSuffix: ".segment.rsc",
      },
    },
    pathnames: ["/", "/about"],
    i18n: null,
    buildId: "b1",
    builtAt: "2026-01-01T00:00:00.000Z",
    basePath: "",
    middleware: null,
    poolAssignments: { "/": "ssr", "/about": "ssr" },
    pprRoutes: {},
    nextVersion: "16.5.0",
    ...overrides,
  };
}

describe("shared forwarding-header derivation (routing-common)", () => {
  it.each([
    ["app.example.com", "app.example.com"],
    ["APP.example.com", "app.example.com"],
    ["APP.Example.COM:8443", "app.example.com:8443"],
    ["APP.Example.COM.", "app.example.com."],
    ["app.example.com:80", "app.example.com:80"],
    ["app.example.com:8443", "app.example.com:8443"],
    ["localhost:3000", "localhost:3000"],
    ["127.0.0.1:8080", "127.0.0.1:8080"],
    ["[::1]:3000", "[::1]:3000"],
    ["[0:0:0:0:0:0:0:1]", "[::1]"],
    ["[0:0:0:0:0:0:0:1]:3000", "[::1]:3000"],
    ["[::ffff:127.0.0.1]", "[::ffff:7f00:1]"],
    ["[2001:0DB8::1]", "[2001:db8::1]"],
    ["[2001:db8::1]", "[2001:db8::1]"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"],
    ["127.0.0.1.", undefined],
    ["app.example.com..", undefined],
    ["  app.example.com  ", undefined],
    ["", undefined],
    ["app.example.com:", undefined],
    ["app.example.com:080", undefined],
    ["app.example.com:0", undefined],
    ["localhost:99999", undefined],
    ["evil.test,app.example.com", undefined],
    ["admin.example.com,x.example.com", undefined],
    ["%61pp.example.com", undefined],
    ["0x7f.1", undefined],
    ["2130706433", undefined],
    ["127.1", undefined],
    ["http://evil.example/", undefined],
    ["evil.example/path", undefined],
    ["user@evil.example", undefined],
    ["evil.example?a=1", undefined],
    ["evil.example#frag", undefined],
    ["*.example.com", undefined],
    ["'a'.example.com", undefined],
    ["a b.example.com", undefined],
    ["bücher.example", undefined],
    ["café.example", undefined],
    ["evil.example\r\nX-Injected: 1", undefined],
  ])("validatedHostToken(%j) -> %j", (input, expected) => {
    expect(validatedHostToken(input)).toBe(expected);
  });

  it("enforces the same host grammar in parseRequestUrl as validatedHostToken (400 on comma/non-canonical hosts)", () => {
    const rejected = [
      "evil.test,app.example.com",
      "admin.example.com,x.example.com",
      "app.example.com:",
      "app.example.com:080",
      "*.example.com",
      "'a'.example.com",
      "bücher.example",
      "%61pp.example.com",
      "0x7f.1",
      "2130706433",
      "",
    ];
    for (const host of rejected) {
      expect(() => parseRequestUrl("/about", host)).toThrow(/malformed Host header/);
    }
    expect(parseRequestUrl("/about", "APP.example.com").hostname).toBe("app.example.com");
    // Underscore hostnames are accepted by WHATWG URL and Envoy; rejecting them would 400 real
    // traffic on wildcard-hostname releases and catch-all ingress.
    expect(validatedHostToken("my_app.example.com")).toBe("my_app.example.com");
    expect(validatedHostToken("my_app.example.com:8443")).toBe("my_app.example.com:8443");
    expect(parseRequestUrl("/about", "my_app.example.com").hostname).toBe("my_app.example.com");
    expect(parseRequestUrl("/about", "[::1]:3000").host).toBe("[::1]:3000");
    expect(parseRequestUrl("/about", undefined).hostname).toBe("localhost");
  });

  it("reads the leftmost non-empty element of x-forwarded-host and never falls right on junk", () => {
    expect(validatedForwardedHost("public.example.com, internal.lb")).toBe("public.example.com");
    expect(validatedForwardedHost(["public.example.com:8443", "internal.lb"])).toBe(
      "public.example.com:8443",
    );
    expect(validatedForwardedHost(", [::1]:3000, internal.lb")).toBe("[::1]:3000");
    expect(validatedForwardedHost("http://evil.example/, public.example.com")).toBeUndefined();
    expect(validatedForwardedHost("localhost:99999, public.example.com")).toBeUndefined();
  });

  it("derives host and protocol through resolvePublicAuthority consistently", () => {
    expect(
      resolvePublicAuthority({
        host: "origin.internal:3000",
        forwardedHost: "public.example.com",
        forwardedProto: "https, http",
        trustForwardedHost: false,
      }),
    ).toEqual({ host: "origin.internal:3000", protocol: "https" });

    expect(
      resolvePublicAuthority({
        host: "origin.internal:3000",
        forwardedHost: "public.example.com, proxy.internal",
        forwardedProto: undefined,
        fallbackScheme: "https",
        trustForwardedHost: true,
      }),
    ).toEqual({ host: "public.example.com", protocol: "https" });

    expect(
      resolveForwardedHost({
        host: "origin.internal:3000",
        forwardedHost: "http://evil.example/",
        trustForwardedHost: true,
      }),
    ).toBe("origin.internal:3000");

    expect(
      resolveForwardedProtocol({
        forwardedProto: "javascript:alert(1)",
        fallbackScheme: "https",
      }),
    ).toBe("https");
  });

  it("canonicalizes case, IPv6, default ports per protocol, and trailing dots consistently", () => {
    expect(validatedHostToken("APP.Example.COM:80", "http")).toBe("app.example.com");
    expect(validatedHostToken("APP.Example.COM:443", "https")).toBe("app.example.com");
    expect(validatedHostToken("APP.Example.COM:80", "https")).toBe("app.example.com:80");
    expect(validatedHostToken("APP.Example.COM:443", "http")).toBe("app.example.com:443");
    expect(validatedHostToken("APP.Example.COM.:443", "https")).toBe("app.example.com.");
    expect(validatedHostToken("[0:0:0:0:0:0:0:1]:443", "https")).toBe("[::1]");
    expect(validatedHostToken("[0:0:0:0:0:0:0:1]:80", "http")).toBe("[::1]");
    expect(validatedHostToken("[::ffff:127.0.0.1]:443", "https")).toBe("[::ffff:7f00:1]");

    // parseRequestUrl preserves non-default port for the given scheme (e.g. :80 on https)
    // and strips the scheme's default port so url.host matches validatedHostToken.
    expect(parseRequestUrl("/about", "APP.Example.COM:80", "https").href).toBe(
      "https://app.example.com:80/about",
    );
    expect(parseRequestUrl("/about", "APP.Example.COM:443", "https").href).toBe(
      "https://app.example.com/about",
    );
    expect(parseRequestUrl("/about", "APP.Example.COM.:443", "https").href).toBe(
      "https://app.example.com./about",
    );
  });
});

describe("pool trust boundary (applyIncomingRequestTrustBoundary + enforceDispatchBodyBinding)", () => {
  it("replaces client x-forwarded-host with Host on the fail-safe path (no proof, default)", () => {
    const req = makeReq("/action", {
      host: "localhost:41234",
      "x-forwarded-host": "my-proxy.com",
    });
    const trusted = applyIncomingRequestTrustBoundary(req, { internalSecret: SECRET });
    expect(trusted).toBe(false);
    expect(req.headers["x-forwarded-host"]).toBe("localhost:41234");
    expect(requestPublicAuthority(req)).toEqual({ host: "localhost:41234", protocol: undefined });
  });

  it("does NOT trust client x-forwarded-host under legacy trustInternalHeaders without a proof", () => {
    const req = makeReq("/action", {
      host: "app.example.com",
      "x-forwarded-host": "spoofed.example",
      "x-output-id": "/action",
    });
    const trusted = applyIncomingRequestTrustBoundary(req, { trustInternalHeaders: true });
    expect(trusted).toBe(true);
    expect(req.headers["x-forwarded-host"]).toBe("app.example.com");
  });

  it("materializes proof-covered x-adapter-k8s-forwarded-host into x-forwarded-host and deletes the internal header", () => {
    const baseHeaders = {
      host: "origin.internal:3000",
      "x-forwarded-host": "spoofed.example",
      "x-forwarded-proto": "https",
      "x-output-id": "/about",
      "x-mw-evaluated": "ran",
      [INTERNAL_FORWARDED_HOST_HEADER]: "public.example.com:8443",
    };
    const proof = computeDispatchProof(
      SECRET,
      dispatchProofInputsFromRequest({
        method: "GET",
        target: "/about",
        headers: baseHeaders,
      }),
    );
    const req = makeReq("/about", {
      ...baseHeaders,
      [INTERNAL_DISPATCH_PROOF_HEADER]: proof,
    });
    const trusted = applyIncomingRequestTrustBoundary(req, { internalSecret: SECRET });
    expect(trusted).toBe(true);
    expect(req.headers[INTERNAL_FORWARDED_HOST_HEADER]).toBeUndefined();
    expect(req.headers["x-forwarded-host"]).toBe("public.example.com:8443");
    expect(requestPublicAuthority(req)).toEqual({
      host: "public.example.com:8443",
      protocol: "https",
    });
  });

  it("overwrites client x-forwarded-host from Host on proof-verified requests without x-adapter-k8s-forwarded-host (GXLB pass-through)", () => {
    const baseHeaders = {
      host: "app.example.com",
      "x-forwarded-host": "my-proxy.com",
      "x-forwarded-proto": "https",
      "x-output-id": "/about",
      "x-mw-evaluated": "ran",
    };
    const proof = computeDispatchProof(
      SECRET,
      dispatchProofInputsFromRequest({
        method: "GET",
        target: "/about",
        headers: baseHeaders,
      }),
    );
    const req = makeReq("/about", {
      ...baseHeaders,
      [INTERNAL_DISPATCH_PROOF_HEADER]: proof,
    });
    const trusted = applyIncomingRequestTrustBoundary(req, { internalSecret: SECRET });
    expect(trusted).toBe(true);
    expect(req.headers["x-forwarded-host"]).toBe("app.example.com");
    expect(requestPublicAuthority(req)).toEqual({
      host: "app.example.com",
      protocol: "https",
    });
  });

  it("never comma-splits x-adapter-k8s-forwarded-host (single validated token only)", () => {
    const baseHeaders = {
      host: "origin.internal:3000",
      "x-output-id": "/about",
      "x-mw-evaluated": "ran",
      [INTERNAL_FORWARDED_HOST_HEADER]: "evil.example, public.example.com",
    };
    const proof = computeDispatchProof(
      SECRET,
      dispatchProofInputsFromRequest({
        method: "GET",
        target: "/about",
        headers: baseHeaders,
      }),
    );
    const req = makeReq("/about", {
      ...baseHeaders,
      [INTERNAL_DISPATCH_PROOF_HEADER]: proof,
    });
    expect(applyIncomingRequestTrustBoundary(req, { internalSecret: SECRET })).toBe(true);
    expect(req.headers[INTERNAL_FORWARDED_HOST_HEADER]).toBeUndefined();
    expect(req.headers["x-forwarded-host"]).toBe("origin.internal:3000");
  });

  it("revokes proof-carried forwarded host when enforceDispatchBodyBinding detects a body mismatch", () => {
    const signedBody = Buffer.from("signed-body");
    const baseHeaders = {
      host: "origin.internal:3000",
      "x-output-id": "/action",
      "x-mw-evaluated": "ran",
      [INTERNAL_FORWARDED_HOST_HEADER]: "public.example.com",
    };
    const proof = computeDispatchProof(
      SECRET,
      dispatchProofInputsFromRequest(
        { method: "POST", target: "/action", headers: baseHeaders },
        { body: signedBody },
      ),
    );
    const req = makeReq(
      "/action",
      { ...baseHeaders, [INTERNAL_DISPATCH_PROOF_HEADER]: proof },
      "POST",
    );
    expect(applyIncomingRequestTrustBoundary(req, { internalSecret: SECRET })).toBe(true);
    expect(req.headers[INTERNAL_FORWARDED_HOST_HEADER]).toBeUndefined();
    expect(req.headers["x-forwarded-host"]).toBe("public.example.com");

    // Replay with a different body revokes both dispatch headers and proof-only x-forwarded-host.
    expect(enforceDispatchBodyBinding(req, Buffer.from("tampered-body"))).toBe(false);
    expect(req.headers["x-output-id"]).toBeUndefined();
    expect(req.headers["x-forwarded-host"]).toBe("origin.internal:3000");
    expect(requestPublicAuthority(req).host).toBe("origin.internal:3000");
  });

  it("honors validated leftmost x-forwarded-host on the fail-safe path when trustForwardedHost is opted in, and falls back on malformed values", () => {
    const okReq = makeReq("/about", {
      host: "origin.internal:3000",
      "x-forwarded-host": "public.example.com, proxy.internal",
    });
    applyIncomingRequestTrustBoundary(okReq, { trustForwardedHost: true });
    expect(okReq.headers["x-forwarded-host"]).toBe("public.example.com");
    expect(requestPublicAuthority(okReq).host).toBe("public.example.com");

    const badReq = makeReq("/about", {
      host: "origin.internal:3000",
      "x-forwarded-host": "http://evil.example/",
    });
    applyIncomingRequestTrustBoundary(badReq, { trustForwardedHost: true });
    expect(badReq.headers["x-forwarded-host"]).toBe("origin.internal:3000");
    expect(requestPublicAuthority(badReq).host).toBe("origin.internal:3000");
  });

  it("strips x-forwarded-host when Host is malformed rather than copying junk", () => {
    const req = makeReq("/about", {
      host: "evil.example/injected",
      "x-forwarded-host": "spoofed.example",
    });
    applyIncomingRequestTrustBoundary(req, {});
    expect(req.headers["x-forwarded-host"]).toBeUndefined();
  });

  it("isolates __NEXT_PRIVATE_ORIGIN on a dedicated loopback listener so a sidecar loopback relay on the public port can never borrow x-forwarded-host", async () => {
    const previousPrivateOrigin = process.env.__NEXT_PRIVATE_ORIGIN;
    const seen: Record<string, string | string[] | undefined> = {};
    let releaseInFlightPost: (() => void) | undefined;
    let postStartedResolve: (() => void) | undefined;
    const postStarted = new Promise<void>((r) => {
      postStartedResolve = r;
    });
    const srv = createPoolServer({
      port: 0,
      host: "127.0.0.1",
      onRequest: async (req, res) => {
        seen[req.url ?? "/"] = req.headers["x-forwarded-host"];
        if (req.url === "/slow-post") {
          postStartedResolve?.();
          await new Promise<void>((r) => {
            releaseInFlightPost = r;
          });
        }
        res.writeHead(200).end("ok");
      },
    });
    delete process.env.__NEXT_PRIVATE_ORIGIN;
    const { port, privatePort } = await srv.start();
    try {
      expect(privatePort).toBeDefined();
      expect(privatePort).not.toBe(port);
      expect(process.env.__NEXT_PRIVATE_ORIGIN).toBe(`http://127.0.0.1:${privatePort}`);

      // Hold a real POST request active in-flight on the public port (e.g. a Server Action for
      // app.example.com). While it runs, simulate an external request relayed over 127.0.0.1 by
      // an in-pod compression or middle-cache sidecar to the PUBLIC port, spoofing both Host
      // (matching __NEXT_PRIVATE_ORIGIN) and x-forwarded-host.
      const slowPost = fetch(`http://127.0.0.1:${port}/slow-post`, {
        method: "POST",
        headers: { host: "app.example.com" },
      });
      await postStarted;

      // Sidecar-relayed request on the public port CANNOT borrow or preserve x-forwarded-host:
      // it is overwritten with Host even though remoteAddress is 127.0.0.1 and a POST is active.
      await fetch(`http://127.0.0.1:${port}/sidecar-relay`, {
        method: "POST",
        headers: { "x-forwarded-host": "app.example.com" },
      });
      expect(seen["/sidecar-relay"]).toBe(`127.0.0.1:${port}`);

      // Next's internal self-forward directly to the dedicated __NEXT_PRIVATE_ORIGIN listener
      // (unreachable from any Service or sidecar) preserves a single validated x-forwarded-host.
      await fetch(`${process.env.__NEXT_PRIVATE_ORIGIN}/private-self-forward`, {
        method: "POST",
        headers: { "x-forwarded-host": "app.example.com", "x-action-forwarded": "1" },
      });
      expect(seen["/private-self-forward"]).toBe("app.example.com");

      // Even on the private listener, a comma-joined or malformed x-forwarded-host is rejected
      // (single validated token only) and falls back to Host.
      await fetch(`${process.env.__NEXT_PRIVATE_ORIGIN}/private-comma`, {
        method: "POST",
        headers: { "x-forwarded-host": "evil.example, app.example.com" },
      });
      expect(seen["/private-comma"]).toBe(`127.0.0.1:${privatePort}`);

      releaseInFlightPost?.();
      await slowPost;
    } finally {
      await srv.stop();
      if (previousPrivateOrigin === undefined) delete process.env.__NEXT_PRIVATE_ORIGIN;
      else process.env.__NEXT_PRIVATE_ORIGIN = previousPrivateOrigin;
    }
  });

  it("enforces the boundary on real HTTP requests through createPoolServer", async () => {
    let seenForwardedHost: string | string[] | undefined;
    const srv = createPoolServer({
      port: 0,
      host: "127.0.0.1",
      onRequest: async (req, res) => {
        seenForwardedHost = req.headers["x-forwarded-host"];
        res.writeHead(200).end("ok");
      },
    });
    const { port } = await srv.start();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/test`, {
        headers: { "x-forwarded-host": "my-proxy.com" },
      });
      expect(res.status).toBe(200);
      expect(seenForwardedHost).toBe(`127.0.0.1:${port}`);
    } finally {
      await srv.stop();
    }
  });

  it("enforces private __NEXT_PRIVATE_ORIGIN listener dispatch boundary and 127.0.0.1-only bind on real sockets", async () => {
    const previousPrivateOrigin = process.env.__NEXT_PRIVATE_ORIGIN;
    delete process.env.__NEXT_PRIVATE_ORIGIN;

    interface ObservedDispatch {
      forwardedHost: string | string[] | undefined;
      internalForwardedHost: string | string[] | undefined;
      outputId: string | string[] | undefined;
      mwEvaluated: string | string[] | undefined;
      dispatchProof: string | string[] | undefined;
      initURL: string | undefined;
      hostname: string | undefined;
      localAddress: string | undefined;
    }

    const observed: ObservedDispatch[] = [];
    const dispatcher = createDispatcher({
      handlerLoader: {
        load: vi.fn().mockResolvedValue((req: IncomingMessage, res: ServerResponse, ctx: any) => {
          observed.push({
            forwardedHost: req.headers["x-forwarded-host"],
            internalForwardedHost: req.headers[INTERNAL_FORWARDED_HOST_HEADER],
            outputId: req.headers["x-output-id"],
            mwEvaluated: req.headers["x-mw-evaluated"],
            dispatchProof: req.headers[INTERNAL_DISPATCH_PROOF_HEADER],
            initURL: ctx.requestMeta?.initURL,
            hostname: ctx.requestMeta?.hostname,
            localAddress: req.socket.localAddress,
          });
          res.writeHead(200, { "content-type": "text/plain" }).end("ok");
        }),
        has: vi.fn().mockReturnValue(true),
        get: vi
          .fn()
          .mockReturnValue({ type: "APP_PAGE", id: "/page", pathname: "/page", filePath: "" }),
      } as any,
      poolName: "ssr",
      buildId: "b1",
      staticAssets: [],
    });

    const srv = createPoolServer({
      port: 0,
      host: "127.0.0.1",
      internalSecret: SECRET,
      requestLogging: false,
      onRequest: async (req, res) => {
        await dispatcher.dispatch(req, res, {
          kind: "route",
          pool: "ssr",
          matchedPathname: "/page",
          routeMatches: null,
          resolvedHeaders: undefined,
        });
      },
    });

    const { port, privatePort } = await srv.start();
    try {
      expect(privatePort).toBeDefined();
      expect(privatePort).not.toBe(port);
      expect(process.env.__NEXT_PRIVATE_ORIGIN).toBe(`http://127.0.0.1:${privatePort}`);

      // (d) Listener binds 127.0.0.1 only: verify kernel address + real TCP behavior.
      const bound = srv.privateServer?.address() as AddressInfo | null | undefined;
      expect(bound).toEqual({
        address: "127.0.0.1",
        family: "IPv4",
        port: privatePort,
      });

      const tryConnect = (host: string, targetPort: number) =>
        new Promise<{ connected: boolean; code?: string }>((resolve) => {
          const sock = net.createConnection({ host, port: targetPort });
          const timer = setTimeout(() => {
            sock.destroy();
            resolve({ connected: false, code: "ETIMEDOUT" });
          }, 500);
          sock.once("connect", () => {
            clearTimeout(timer);
            sock.destroy();
            resolve({ connected: true });
          });
          sock.once("error", (err: NodeJS.ErrnoException) => {
            clearTimeout(timer);
            sock.destroy();
            resolve({ connected: false, code: err.code });
          });
        });

      expect((await tryConnect("127.0.0.1", privatePort!)).connected).toBe(true);
      const ifaces = Object.values(os.networkInterfaces()).flatMap((list) => list ?? []);
      if (ifaces.some((i) => i.family === "IPv6" && i.address === "::1")) {
        const ipv6Loopback = await tryConnect("::1", privatePort!);
        expect(ipv6Loopback.connected).toBe(false);
        expect(["ECONNREFUSED", "EADDRNOTAVAIL"]).toContain(ipv6Loopback.code);
      }
      const nonLoopbackIpv4 = ifaces.find((i) => i.family === "IPv4" && !i.internal)?.address;
      if (nonLoopbackIpv4) {
        const lanAttempt = await tryConnect(nonLoopbackIpv4, privatePort!);
        expect(lanAttempt.connected).toBe(false);
      }

      // (a) Private listener keeps a valid single x-forwarded-host token (canonicalized) through
      // full dispatch (headers, initURL, hostname, and Server Action authority).
      const sharedHeaders = {
        "x-forwarded-host": "APP.Example.COM:443",
        "x-forwarded-proto": "https",
      };
      const privateRes = await fetch(`http://127.0.0.1:${privatePort}/page`, {
        headers: sharedHeaders,
      });
      expect(privateRes.status).toBe(200);
      expect(observed.at(-1)).toEqual({
        forwardedHost: "app.example.com",
        internalForwardedHost: undefined,
        outputId: undefined,
        mwEvaluated: undefined,
        dispatchProof: undefined,
        initURL: "https://app.example.com/page",
        hostname: "app.example.com",
        localAddress: "127.0.0.1",
      });

      const privateActionRes = await fetch(`http://127.0.0.1:${privatePort}/page`, {
        method: "POST",
        headers: { "next-action": "act-1", "x-forwarded-host": "app.example.com" },
      });
      expect(privateActionRes.status).toBe(200);
      expect(observed.at(-1)?.forwardedHost).toBe("app.example.com");

      // (b) The exact same requests on the public listener get Host instead.
      const publicRes = await fetch(`http://127.0.0.1:${port}/page`, {
        headers: sharedHeaders,
      });
      expect(publicRes.status).toBe(200);
      expect(observed.at(-1)).toEqual({
        forwardedHost: `127.0.0.1:${port}`,
        internalForwardedHost: undefined,
        outputId: undefined,
        mwEvaluated: undefined,
        dispatchProof: undefined,
        initURL: `https://127.0.0.1:${port}/page`,
        hostname: "127.0.0.1",
        localAddress: "127.0.0.1",
      });

      const publicActionRes = await fetch(`http://127.0.0.1:${port}/page`, {
        method: "POST",
        headers: { "next-action": "act-1", "x-forwarded-host": "app.example.com" },
      });
      expect(publicActionRes.status).toBe(200);
      expect(observed.at(-1)?.forwardedHost).toBe(`127.0.0.1:${port}`);

      // (c) Internal headers (`x-adapter-k8s-forwarded-host`, `x-output-id`, `x-mw-evaluated`)
      // without a valid proof — or with a forged proof — are stripped on BOTH listeners.
      for (const proofHeaders of [{}, { [INTERNAL_DISPATCH_PROOF_HEADER]: "forged-proof" }]) {
        const spoofedInternal = {
          [INTERNAL_FORWARDED_HOST_HEADER]: "evil.example",
          "x-output-id": "/forged-output",
          "x-mw-evaluated": "ran",
          ...proofHeaders,
        };

        // Public listener: strips all internal headers and uses Host.
        await fetch(`http://127.0.0.1:${port}/page`, { headers: spoofedInternal });
        expect(observed.at(-1)).toMatchObject({
          forwardedHost: `127.0.0.1:${port}`,
          internalForwardedHost: undefined,
          outputId: undefined,
          mwEvaluated: undefined,
          dispatchProof: undefined,
        });

        // Private listener (no x-forwarded-host): strips all internal headers and falls back to Host.
        await fetch(`http://127.0.0.1:${privatePort}/page`, { headers: spoofedInternal });
        expect(observed.at(-1)).toMatchObject({
          forwardedHost: `127.0.0.1:${privatePort}`,
          internalForwardedHost: undefined,
          outputId: undefined,
          mwEvaluated: undefined,
          dispatchProof: undefined,
        });

        // Private listener (with valid x-forwarded-host): strips forged internal headers and keeps
        // only the valid single x-forwarded-host, never evil.example.
        await fetch(`http://127.0.0.1:${privatePort}/page`, {
          headers: { ...spoofedInternal, "x-forwarded-host": "app.example.com" },
        });
        expect(observed.at(-1)).toMatchObject({
          forwardedHost: "app.example.com",
          internalForwardedHost: undefined,
          outputId: undefined,
          mwEvaluated: undefined,
          dispatchProof: undefined,
        });
      }
    } finally {
      await srv.stop();
      if (previousPrivateOrigin === undefined) delete process.env.__NEXT_PRIVATE_ORIGIN;
      else process.env.__NEXT_PRIVATE_ORIGIN = previousPrivateOrigin;
    }

    // Preset __NEXT_PRIVATE_ORIGIN: no private listener is bound, and the public listener fails
    // closed by rewriting x-forwarded-host to Host.
    process.env.__NEXT_PRIVATE_ORIGIN = "http://127.0.0.1:49999";
    let seenPresetHost: string | string[] | undefined;
    const presetSrv = createPoolServer({
      port: 0,
      host: "127.0.0.1",
      requestLogging: false,
      onRequest: (req, res) => {
        seenPresetHost = req.headers["x-forwarded-host"];
        res.writeHead(200).end("ok");
      },
    });
    const presetStarted = await presetSrv.start();
    try {
      expect(presetStarted.privatePort).toBeUndefined();
      expect(presetSrv.privateServer).toBeUndefined();
      expect(process.env.__NEXT_PRIVATE_ORIGIN).toBe("http://127.0.0.1:49999");
      const res = await fetch(`http://127.0.0.1:${presetStarted.port}/page`, {
        headers: { "x-forwarded-host": "app.example.com" },
      });
      expect(res.status).toBe(200);
      expect(seenPresetHost).toBe(`127.0.0.1:${presetStarted.port}`);
    } finally {
      await presetSrv.stop();
      if (previousPrivateOrigin === undefined) delete process.env.__NEXT_PRIVATE_ORIGIN;
      else process.env.__NEXT_PRIVATE_ORIGIN = previousPrivateOrigin;
    }
  });
});

describe("edge -> pool handoff parity (GXLB-safe, never mutates X-Forwarded*)", () => {
  /** Apply an ext_proc mutation the way GXLB does: ignore any X-Forwarded* set/remove mutations. */
  function applyGxlbMutation(
    wireHeaders: Record<string, string | undefined>,
    mutation: {
      setHeaders?: { header: { key: string; value?: string } }[];
      removeHeaders?: string[];
    },
  ): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = { ...wireHeaders };
    for (const removed of mutation.removeHeaders ?? []) {
      const lower = removed.toLowerCase();
      if (lower.startsWith("x-forwarded")) continue;
      delete out[lower];
    }
    for (const entry of mutation.setHeaders ?? []) {
      const lower = entry.header.key.toLowerCase();
      if (lower.startsWith("x-forwarded")) continue;
      out[lower] = entry.header.value;
    }
    return out;
  }

  it("verifies cleanly under GXLB (drops X-Forwarded* mutations) on plain GET and spoofed x-forwarded-host", async () => {
    process.env.INTERNAL_HEADER_SECRET = SECRET;
    const manifest = makeManifest();
    const proofHeaderNames = buildProofHeaderNames(manifest);
    const handler = createRequestHandler(manifest, null, {
      resolveRoutes: async () =>
        ({
          resolvedPathname: "/about",
          invocationTarget: { pathname: "/about", query: {} },
        }) as any,
    });

    for (const clientForwardedHost of [undefined, "my-proxy.com"]) {
      const extHeaders: HeaderValue[] = [
        { key: ":path", value: "/about" },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "https" },
        { key: ":authority", value: "app.example.com" },
        { key: "host", value: "app.example.com" },
        { key: "x-forwarded-proto", value: "https" },
        ...(clientForwardedHost ? [{ key: "x-forwarded-host", value: clientForwardedHost }] : []),
      ];
      const response = await handler(extHeaders);
      const mutation = response.requestHeaders!.response!.headerMutation!;

      // Never emit X-Forwarded* in setHeaders or removeHeaders (GXLB rejects/ignores them).
      for (const entry of mutation.setHeaders ?? []) {
        expect(entry.header.key.toLowerCase().startsWith("x-forwarded")).toBe(false);
      }
      for (const removed of mutation.removeHeaders ?? []) {
        expect(removed.toLowerCase().startsWith("x-forwarded")).toBe(false);
      }

      const poolHeaders = applyGxlbMutation(
        {
          host: "app.example.com",
          "x-forwarded-proto": "https",
          ...(clientForwardedHost ? { "x-forwarded-host": clientForwardedHost } : {}),
        },
        mutation,
      );

      const req = makeReq("/about", poolHeaders);
      const trusted = applyIncomingRequestTrustBoundary(req, {
        internalSecret: SECRET,
        proofHeaderNames,
      });
      expect(trusted).toBe(true);
      expect(req.headers[INTERNAL_FORWARDED_HOST_HEADER]).toBeUndefined();
      expect(req.headers["x-forwarded-host"]).toBe("app.example.com");
      expect(req.headers["x-forwarded-proto"]).toBe("https");
      expect(requestPublicAuthority(req)).toEqual({
        host: "app.example.com",
        protocol: "https",
      });
    }
  });

  it("carries opted-in x-forwarded-host across edge -> pool via x-adapter-k8s-forwarded-host under GXLB and strips it before handlers", async () => {
    process.env.INTERNAL_HEADER_SECRET = SECRET;
    const manifest = makeManifest({ trustForwardedHost: true });
    const proofHeaderNames = buildProofHeaderNames(manifest);
    const handler = createRequestHandler(manifest, null, {
      resolveRoutes: async () =>
        ({
          resolvedPathname: "/about",
          invocationTarget: { pathname: "/about", query: {} },
        }) as any,
    });

    const response = await handler([
      { key: ":path", value: "/about" },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "http" },
      { key: ":authority", value: "origin.internal" },
      { key: "host", value: "origin.internal" },
      { key: "x-forwarded-host", value: "public.example.com, proxy.internal" },
      { key: "x-forwarded-proto", value: "https" },
    ] as HeaderValue[]);

    const mutation = response.requestHeaders!.response!.headerMutation!;
    for (const entry of mutation.setHeaders ?? []) {
      expect(entry.header.key.toLowerCase().startsWith("x-forwarded")).toBe(false);
    }
    for (const removed of mutation.removeHeaders ?? []) {
      expect(removed.toLowerCase().startsWith("x-forwarded")).toBe(false);
    }

    const poolHeaders = applyGxlbMutation(
      {
        host: "origin.internal",
        "x-forwarded-host": "public.example.com, proxy.internal",
        "x-forwarded-proto": "https",
      },
      mutation,
    );
    expect(poolHeaders[INTERNAL_FORWARDED_HOST_HEADER]).toBe("public.example.com");

    const req = makeReq("/about", poolHeaders);
    const trusted = applyIncomingRequestTrustBoundary(req, {
      internalSecret: SECRET,
      proofHeaderNames,
      trustForwardedHost: true,
    });
    expect(trusted).toBe(true);
    expect(req.headers[INTERNAL_FORWARDED_HOST_HEADER]).toBeUndefined();
    expect(req.headers["x-forwarded-host"]).toBe("public.example.com");
    expect(req.headers["x-forwarded-proto"]).toBe("https");
  });

  it("rejects comma-joined and non-canonical :authority with 400 at routing-service (never falls back to url.host)", async () => {
    process.env.INTERNAL_HEADER_SECRET = SECRET;
    const handler = createRequestHandler(makeManifest(), null, {
      resolveRoutes: async () => {
        throw new Error("resolveRoutes must not run on malformed :authority");
      },
    });
    for (const badAuthority of [
      "evil.test,app.example.com",
      "admin.example.com,x.example.com",
      "app.example.com:",
      "*.example.com",
      "'a'.example.com",
      "%61pp.example.com",
      "0x7f.1",
      "app.example.com:080",
    ]) {
      const response = await handler([
        { key: ":path", value: "/about" },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "https" },
        { key: ":authority", value: badAuthority },
      ] as HeaderValue[]);
      expect(response.immediateResponse?.status?.code).toBe(400);
    }
  });

  it("gives edge middleware the same canonical x-forwarded-host the pool derives when :authority names :80 and no witness arrives", async () => {
    process.env.INTERNAL_HEADER_SECRET = SECRET;
    const manifest = makeManifest({ middleware: { id: "/middleware", matchers: [] } });
    const seenByMiddleware: Array<string | null> = [];
    const handler = createRequestHandler(
      manifest,
      {
        middleware: async (req: Request) => {
          seenByMiddleware.push(req.headers.get("x-forwarded-host"));
          return new Response(null, { status: 200, headers: { "x-middleware-next": "1" } });
        },
      },
      {
        resolveRoutes: async (opts: any) => {
          await opts.invokeMiddleware({
            url: opts.url,
            headers: opts.headers,
            requestBody: opts.requestBody,
          });
          return {
            resolvedPathname: "/about",
            invocationTarget: { pathname: "/about", query: {} },
          } as any;
        },
      },
    );
    await handler([
      { key: ":path", value: "/about" },
      { key: ":method", value: "GET" },
      { key: ":scheme", value: "https" },
      { key: ":authority", value: "app.example.com:80" },
      { key: "host", value: "app.example.com:80" },
    ]);
    // No wire x-forwarded-proto → the pool falls back to http and strips :80; the edge must agree
    //.
    expect(seenByMiddleware).toEqual(["app.example.com"]);
  });

  it("never invents x-forwarded-proto from :scheme in edge middleware, x-mw-request-headers, or pool protocol", async () => {
    process.env.INTERNAL_HEADER_SECRET = SECRET;
    const manifest = makeManifest({
      middleware: { id: "/middleware", matchers: [] },
    });
    const proofHeaderNames = buildProofHeaderNames(manifest);
    const middlewareSeenProto: Array<string | null> = [];
    const middlewareModule = {
      middleware: async (req: Request) => {
        middlewareSeenProto.push(req.headers.get("x-forwarded-proto"));
        // Simulate NextResponse.next({ request: { headers: new Headers(req.headers) } })
        const overrideNames: string[] = [];
        const respHeaders = new Headers({ "x-middleware-next": "1" });
        for (const [k, v] of req.headers.entries()) {
          overrideNames.push(k);
          respHeaders.set(`x-middleware-request-${k}`, v);
        }
        overrideNames.push("x-mw-tag");
        respHeaders.set("x-middleware-request-x-mw-tag", "checked");
        respHeaders.set("x-middleware-override-headers", overrideNames.join(","));
        return new Response(null, { status: 200, headers: respHeaders });
      },
    };
    const handler = createRequestHandler(manifest, middlewareModule, {
      resolveRoutes: async (opts: any) => {
        await opts.invokeMiddleware({
          url: opts.url,
          headers: opts.headers,
          requestBody: opts.requestBody,
        });
        return {
          resolvedPathname: "/about",
          invocationTarget: { pathname: "/about", query: {} },
        } as any;
      },
    });

    // Case 1: `:scheme: https` with NO wire `x-forwarded-proto`.
    // Case 2: `:scheme: https` with a malformed wire `x-forwarded-proto`.
    for (const wireProto of [undefined, "javascript:alert(1)"]) {
      const extHeaders: HeaderValue[] = [
        { key: ":path", value: "/about" },
        { key: ":method", value: "GET" },
        { key: ":scheme", value: "https" },
        { key: ":authority", value: "app.example.com" },
        { key: "host", value: "app.example.com" },
        ...(wireProto !== undefined ? [{ key: "x-forwarded-proto", value: wireProto }] : []),
      ];
      const response = await handler(extHeaders);
      const mutation = response.requestHeaders!.response!.headerMutation!;
      const mwReqHeaderEntry = (mutation.setHeaders ?? []).find(
        (h) => h.header.key === "x-mw-request-headers",
      );
      expect(mwReqHeaderEntry).toBeDefined();
      const transported = JSON.parse(mwReqHeaderEntry!.header.value!) as Record<string, string>;
      expect(transported["x-mw-tag"]).toBe("checked");
      expect(transported["x-forwarded-proto"]).toBeUndefined();

      const poolHeaders = applyGxlbMutation(
        {
          host: "app.example.com",
          ...(wireProto !== undefined ? { "x-forwarded-proto": wireProto } : {}),
        },
        mutation,
      );
      const req = makeReq("/about", poolHeaders, "GET", false);
      expect(
        applyIncomingRequestTrustBoundary(req, { internalSecret: SECRET, proofHeaderNames }),
      ).toBe(true);

      let seenInitUrl: string | undefined;
      let seenProtoHeader: string | string[] | undefined;
      const dispatcher = createDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue((r: IncomingMessage, res: ServerResponse, ctx: any) => {
            seenInitUrl = ctx.requestMeta?.initURL;
            seenProtoHeader = r.headers["x-forwarded-proto"];
            res.end("ok");
          }),
          has: vi.fn().mockReturnValue(true),
          get: vi
            .fn()
            .mockReturnValue({ type: "APP_PAGE", id: "/about", pathname: "/about", filePath: "" }),
        } as any,
        poolName: "ssr",
        buildId: "b1",
        staticAssets: [],
      });
      await dispatcher.dispatch(req, makeRes() as unknown as ServerResponse, {
        kind: "route",
        pool: "ssr",
        matchedPathname: "/about",
        routeMatches: null,
        resolvedHeaders: undefined,
        middlewareRequestHeaders: new Headers(Object.entries(transported)),
      });
      expect(seenInitUrl).toBe("http://app.example.com/about");
      expect(requestPublicAuthority(req).protocol).toBeUndefined();
      expect(seenProtoHeader).toBe(wireProto);
    }
    expect(middlewareSeenProto).toEqual([null, null]);

    // Pool defense-in-depth: applyMiddlewareRequestHeaders pins x-forwarded-proto to the wire
    // witness (or absence), never adopting an invented value or losing the LB's witness.
    const plaintextReq = makeReq("/about", { host: "app.example.com" }, "GET", false);
    applyMiddlewareRequestHeaders(
      plaintextReq,
      new Headers({ host: "app.example.com", "x-forwarded-proto": "https", "x-mw-tag": "1" }),
    );
    expect(plaintextReq.headers["x-forwarded-proto"]).toBeUndefined();
    expect(requestPublicAuthority(plaintextReq).protocol).toBeUndefined();

    const tlsLbReq = makeReq(
      "/about",
      { host: "app.example.com", "x-forwarded-proto": "https" },
      "GET",
      false,
    );
    applyMiddlewareRequestHeaders(tlsLbReq, new Headers({ "x-mw-tag": "1" }));
    expect(tlsLbReq.headers["x-forwarded-proto"]).toBe("https");
    expect(requestPublicAuthority(tlsLbReq).protocol).toBe("https");
  });
});

describe("shared pool consumers (redirects, initURL, hostname, Server Action, WebSocket same-origin)", () => {
  it("proof-verified request with x-adapter-k8s-forwarded-host drives middleware redirect Location even when trustForwardedHost is false", async () => {
    const baseHeaders = {
      host: "origin.internal:3000",
      "x-forwarded-proto": "https",
      "x-mw-evaluated": "ran",
      [INTERNAL_FORWARDED_HOST_HEADER]: "public.example.com",
    };
    const proof = computeDispatchProof(
      SECRET,
      dispatchProofInputsFromRequest({ method: "GET", target: "/old", headers: baseHeaders }),
    );
    const req = makeReq("/old", { ...baseHeaders, [INTERNAL_DISPATCH_PROOF_HEADER]: proof });
    expect(applyIncomingRequestTrustBoundary(req, { internalSecret: SECRET })).toBe(true);

    const dispatcher = createDispatcher({
      handlerLoader: { load: vi.fn(), has: vi.fn(), get: vi.fn() } as any,
      poolName: "ssr",
      buildId: "b1",
      staticAssets: [],
    });
    const res = makeRes();
    await dispatcher.dispatch(req, res as unknown as ServerResponse, {
      kind: "redirect",
      url: new URL("https://public.example.com/new"),
      status: 307,
      resolvedHeaders: new Headers({ location: "/new" }),
    });
    expect(res._headers["location"]).toBe("/new");
  });

  it("derives initURL and requestMeta.hostname from the shared public authority (ignores spoofed x-forwarded-host by default, honors opt-in, handles IPv6)", async () => {
    const seenMeta: Array<{ initURL?: string; hostname?: string }> = [];
    const handler = (
      _req: IncomingMessage,
      res: ServerResponse,
      ctx: { requestMeta?: { initURL?: string; hostname?: string } },
    ) => {
      seenMeta.push({
        initURL: ctx.requestMeta?.initURL,
        hostname: ctx.requestMeta?.hostname,
      });
      res.end("ok");
    };
    const loader = {
      load: vi.fn().mockResolvedValue(handler),
      has: vi.fn().mockReturnValue(true),
      get: vi.fn().mockReturnValue({ type: "APP_PAGE", id: "/p", pathname: "/p", filePath: "" }),
    };

    const defaultDispatcher = createDispatcher({
      handlerLoader: loader as any,
      poolName: "ssr",
      buildId: "b1",
      staticAssets: [],
    });
    await defaultDispatcher.dispatch(
      makeReq("/p", {
        host: "origin.internal:3000",
        "x-forwarded-host": "spoofed.example",
        "x-forwarded-proto": "https",
      }),
      makeRes() as unknown as ServerResponse,
      {
        kind: "route",
        pool: "ssr",
        matchedPathname: "/p",
        routeMatches: null,
        resolvedHeaders: undefined,
      },
    );
    expect(seenMeta[0]).toEqual({
      initURL: "https://origin.internal:3000/p",
      hostname: "origin.internal",
    });

    await defaultDispatcher.dispatch(
      makeReq("/p", {
        host: "[::1]:3000",
        "x-forwarded-proto": "http",
      }),
      makeRes() as unknown as ServerResponse,
      {
        kind: "route",
        pool: "ssr",
        matchedPathname: "/p",
        routeMatches: null,
        resolvedHeaders: undefined,
      },
    );
    expect(seenMeta[1]).toEqual({
      initURL: "http://[::1]:3000/p",
      hostname: "[::1]",
    });

    const optInDispatcher = createDispatcher({
      handlerLoader: loader as any,
      poolName: "ssr",
      buildId: "b1",
      staticAssets: [],
      trustForwardedHost: true,
    });
    await optInDispatcher.dispatch(
      makeReq("/p", {
        host: "origin.internal:3000",
        "x-forwarded-host": "public.example.com, proxy.internal",
        "x-forwarded-proto": "https",
      }),
      makeRes() as unknown as ServerResponse,
      {
        kind: "route",
        pool: "ssr",
        matchedPathname: "/p",
        routeMatches: null,
        resolvedHeaders: undefined,
      },
    );
    expect(seenMeta[2]).toEqual({
      initURL: "https://public.example.com/p",
      hostname: "public.example.com",
    });
  });

  it("enforces WebSocket same-origin against the shared public authority (fail-safe vs opt-in vs malformed)", async () => {
    async function runUpgrade(
      headers: Record<string, string>,
      opts: { trustForwardedHost?: boolean; proofVerified?: boolean } = {},
    ) {
      const socket = new PassThrough();
      let written = "";
      socket.on("data", (chunk) => {
        written += chunk.toString("utf8");
      });
      let seenContext: Record<string, unknown> | undefined;
      const upgradeHandler = vi.fn((ctx: Record<string, unknown>) => {
        seenContext = ctx;
        socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n");
        return { upgraded: true, statusCode: 101 };
      });
      const reqHeaders: Record<string, string> = {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      };
      if (opts.proofVerified) {
        reqHeaders["x-output-id"] = "/api/ws";
        reqHeaders["x-mw-evaluated"] = "ran";
        reqHeaders[INTERNAL_DISPATCH_PROOF_HEADER] = computeDispatchProof(
          SECRET,
          dispatchProofInputsFromRequest({ method: "GET", target: "/api/ws", headers: reqHeaders }),
        );
      }
      const req = makeReq("/api/ws", reqHeaders);
      applyIncomingRequestTrustBoundary(req, {
        ...(opts.proofVerified ? { internalSecret: SECRET } : {}),
        ...(opts.trustForwardedHost !== undefined
          ? { trustForwardedHost: opts.trustForwardedHost }
          : {}),
      });
      const disposition = await handleWebSocketUpgrade(
        {
          resolve: async () => ({
            kind: "route",
            pool: "ssr",
            matchedPathname: "/api/ws",
            routeMatches: null,
            resolvedHeaders: undefined,
          }),
          handlerLoader: {
            has: () => true,
            get: () => ({ type: "APP_ROUTE", id: "/api/ws", pathname: "/api/ws", filePath: "" }),
            load: vi.fn(),
            loadUpgrade: async () => upgradeHandler,
          } as any,
          poolName: "ssr",
          releaseName: "app",
          buildId: "b1",
          webSocketRegistryScope: {},
          ...(opts.trustForwardedHost !== undefined
            ? { trustForwardedHost: opts.trustForwardedHost }
            : {}),
        },
        req,
        socket,
        Buffer.alloc(0),
      );
      return { disposition, written, seenContext };
    }

    // Default (fail-safe): spoofed x-forwarded-host cannot authorize a cross-origin Origin.
    const spoofed = await runUpgrade({
      host: "app.example.com",
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
      origin: "https://evil.example",
    });
    expect(spoofed.disposition).toBe("rejected");
    expect(spoofed.written).toContain("403");

    // Opt-in trusted proxy: browser Origin matches public x-forwarded-host behind an internal Host.
    const optedIn = await runUpgrade(
      {
        host: "origin.internal:3000",
        "x-forwarded-host": "public.example.com, proxy.internal",
        "x-forwarded-proto": "https",
        origin: "https://public.example.com",
      },
      { trustForwardedHost: true },
    );
    expect(optedIn.disposition).toBe("accepted-local");
    expect((optedIn.seenContext?.requestMeta as { initURL?: string })?.initURL).toBe(
      "https://public.example.com/api/ws",
    );

    // Opt-in with malformed x-forwarded-host: falls back to Host, rejecting the mismatched Origin.
    const malformed = await runUpgrade(
      {
        host: "origin.internal:3000",
        "x-forwarded-host": "http://evil.example/",
        "x-forwarded-proto": "https",
        origin: "https://evil.example",
      },
      { trustForwardedHost: true },
    );
    expect(malformed.disposition).toBe("rejected");
    expect(malformed.written).toContain("403");

    // Proof-verified upgrade: honors proof-covered x-adapter-k8s-forwarded-host even without opt-in.
    const proofVerified = await runUpgrade(
      {
        host: "origin.internal:3000",
        [INTERNAL_FORWARDED_HOST_HEADER]: "public.example.com",
        "x-forwarded-proto": "https",
        origin: "https://public.example.com",
      },
      { proofVerified: true },
    );
    expect(proofVerified.disposition).toBe("accepted-local");

    // Canonicalized spellings (uppercase, default port, trailing dot, non-canonical IPv6)
    // must match the browser's canonical Origin header instead of 400/403ing.
    const canonicalVariants = [
      { host: "APP.Example.COM:443", proto: "https", origin: "https://app.example.com" },
      { host: "APP.Example.COM:80", proto: "http", origin: "http://app.example.com" },
      { host: "APP.Example.COM.:443", proto: "https", origin: "https://app.example.com." },
      { host: "[0:0:0:0:0:0:0:1]:443", proto: "https", origin: "https://[::1]" },
    ];
    for (const variant of canonicalVariants) {
      const res = await runUpgrade({
        host: variant.host,
        "x-forwarded-proto": variant.proto,
        origin: variant.origin,
      });
      expect(res.disposition).toBe("accepted-local");
    }
  });

  it("materializes identical canonical hosts across trust boundary, redirects, initURL, and Server Action Origin checks", async () => {
    const cases = [
      {
        host: "APP.Example.COM:443",
        proto: "https" as const,
        expectedHost: "app.example.com",
        expectedHostname: "app.example.com",
        origin: "https://app.example.com",
      },
      {
        host: "APP.Example.COM:80",
        proto: "http" as const,
        expectedHost: "app.example.com",
        expectedHostname: "app.example.com",
        origin: "http://app.example.com",
      },
      {
        host: "APP.Example.COM.:443",
        proto: "https" as const,
        expectedHost: "app.example.com.",
        expectedHostname: "app.example.com.",
        origin: "https://app.example.com.",
      },
      {
        host: "[0:0:0:0:0:0:0:1]:443",
        proto: "https" as const,
        expectedHost: "[::1]",
        expectedHostname: "[::1]",
        origin: "https://[::1]",
      },
      {
        host: "[::ffff:127.0.0.1]",
        proto: "http" as const,
        expectedHost: "[::ffff:7f00:1]",
        expectedHostname: "[::ffff:7f00:1]",
        origin: "http://[::ffff:7f00:1]",
      },
    ];

    for (const c of cases) {
      const req = makeReq("/action", {
        host: c.host,
        "x-forwarded-proto": c.proto,
        origin: c.origin,
      });
      applyIncomingRequestTrustBoundary(req, {});
      // Next's Server Action CSRF check compares `new URL(origin).host === req.headers["x-forwarded-host"]`.
      expect(req.headers["x-forwarded-host"]).toBe(c.expectedHost);
      expect(req.headers["x-forwarded-host"]).toBe(new URL(c.origin).host);
      expect(requestPublicAuthority(req)).toEqual({ host: c.expectedHost, protocol: c.proto });

      const seen: { initURL?: string; hostname?: string; xfh?: string | string[] } = {};
      const dispatcher = createDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue((r: IncomingMessage, res: ServerResponse, ctx: any) => {
            seen.initURL = ctx.requestMeta?.initURL;
            seen.hostname = ctx.requestMeta?.hostname;
            seen.xfh = r.headers["x-forwarded-host"];
            res.end("ok");
          }),
          has: vi.fn().mockReturnValue(true),
          get: vi.fn().mockReturnValue({
            type: "APP_PAGE",
            id: "/action",
            pathname: "/action",
            filePath: "",
          }),
        } as any,
        poolName: "ssr",
        buildId: "b1",
        staticAssets: [],
      });

      const redirectRes = makeRes();
      await dispatcher.dispatch(req, redirectRes as unknown as ServerResponse, {
        kind: "redirect",
        url: new URL(`${c.origin}/next`),
        status: 307,
        resolvedHeaders: new Headers({ location: "/next" }),
      });
      expect(redirectRes._headers["location"]).toBe("/next");

      await dispatcher.dispatch(req, makeRes() as unknown as ServerResponse, {
        kind: "route",
        pool: "ssr",
        matchedPathname: "/action",
        routeMatches: null,
        resolvedHeaders: undefined,
      });
      expect(seen).toEqual({
        initURL: `${c.origin}/action`,
        hostname: c.expectedHostname,
        xfh: c.expectedHost,
      });
    }
  });
});

describe("config validation, manifest, and Helm template emission for trustForwardedHost", () => {
  function baseConfig(overrides: Partial<K8sAdapterConfig> = {}): K8sAdapterConfig {
    return {
      pools: { ssr: { routes: ["appPages"] } },
      provider: {
        generic: {
          gateway: {
            hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
          },
        },
      },
      ...overrides,
    };
  }

  it("validates trustForwardedHost strictly as a boolean at config and consumption points", () => {
    expect(() => validateConfig(baseConfig())).not.toThrow();
    expect(() => validateConfig(baseConfig({ trustForwardedHost: false }))).not.toThrow();
    expect(() => validateConfig(baseConfig({ trustForwardedHost: true }))).not.toThrow();
    for (const bad of ["true", "1", 1, null, {}]) {
      expect(() => validateConfig(baseConfig({ trustForwardedHost: bad as any }))).toThrow(
        /Invalid trustForwardedHost/,
      );
      expect(() => assertSafeTrustForwardedHost(bad)).toThrow(/Invalid trustForwardedHost/);
      expect(() =>
        renderDeployment({
          poolName: "ssr",
          buildId: "b1",
          releaseName: "app",
          trustForwardedHost: bad as any,
        }),
      ).toThrow(/Invalid trustForwardedHost/);
      expect(() =>
        renderRoutingServiceDeployment({
          releaseName: "app",
          buildId: "b1",
          imageRegistry: "REGISTRY",
          trustForwardedHost: bad as any,
        }),
      ).toThrow(/Invalid trustForwardedHost/);
    }
  });

  it("pins ADAPTER_K8S_TRUST_FORWARDED_HOST on both Deployments and reserves the env name", () => {
    const defaultPoolYaml = renderDeployment({
      poolName: "ssr",
      buildId: "b1",
      releaseName: "app",
    });
    expect(defaultPoolYaml).toContain(
      '- name: ADAPTER_K8S_TRUST_FORWARDED_HOST\n              value: "0"',
    );
    const optedInPoolYaml = renderDeployment({
      poolName: "ssr",
      buildId: "b1",
      releaseName: "app",
      trustForwardedHost: true,
    });
    expect(optedInPoolYaml).toContain(
      '- name: ADAPTER_K8S_TRUST_FORWARDED_HOST\n              value: "1"',
    );
    expect(() =>
      renderDeployment({
        poolName: "ssr",
        buildId: "b1",
        releaseName: "app",
        env: { ADAPTER_K8S_TRUST_FORWARDED_HOST: "1" },
      }),
    ).toThrow(/reserved/);

    const defaultRoutingYaml = renderRoutingServiceDeployment({
      releaseName: "app",
      buildId: "b1",
      imageRegistry: "REGISTRY",
    });
    expect(defaultRoutingYaml).toContain(
      '- name: ADAPTER_K8S_TRUST_FORWARDED_HOST\n              value: "0"',
    );
    const optedInRoutingYaml = renderRoutingServiceDeployment({
      releaseName: "app",
      buildId: "b1",
      imageRegistry: "REGISTRY",
      trustForwardedHost: true,
    });
    expect(optedInRoutingYaml).toContain(
      '- name: ADAPTER_K8S_TRUST_FORWARDED_HOST\n              value: "1"',
    );

    const pools = new Map<string, PoolDefinition>([
      ["ssr", { name: "ssr", outputs: [], config: { routes: ["appPages"] } }],
    ]);
    const chart = generateHelmChart({
      pools,
      buildId: "b1",
      nextVersion: "16.5.0",
      config: baseConfig({ trustForwardedHost: true }),
      imageRegistry: "REGISTRY",
      routingManifest: makeManifest({ trustForwardedHost: true }),
      releaseName: "app",
      internalSecret: SECRET,
    });
    expect(chart["templates/ssr-deployment.yaml"]).toContain(
      '- name: ADAPTER_K8S_TRUST_FORWARDED_HOST\n              value: "1"',
    );
    expect(chart["templates/routing-service-deployment.yaml"]).toContain(
      '- name: ADAPTER_K8S_TRUST_FORWARDED_HOST\n              value: "1"',
    );
  });

  it("serializes trustForwardedHost into RoutingManifest only when opted in and validates it on load", () => {
    const common = {
      routing: makeManifest().routeGraph,
      outputs: {
        pages: [],
        pagesApi: [],
        appPages: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
      },
      pools: new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [], config: { routes: ["appPages"] } }],
      ]),
      buildId: "b1",
      basePath: "",
      i18n: null,
      trailingSlash: false,
      nextVersion: "16.5.0",
      projectDir: "/tmp/nonexistent-project-dir",
    };
    expect(buildRoutingManifest(common).trustForwardedHost).toBeUndefined();
    expect(
      buildRoutingManifest({ ...common, trustForwardedHost: false }).trustForwardedHost,
    ).toBeUndefined();
    expect(buildRoutingManifest({ ...common, trustForwardedHost: true }).trustForwardedHost).toBe(
      true,
    );
    expect(() => buildRoutingManifest({ ...common, trustForwardedHost: "true" as any })).toThrow(
      /Invalid trustForwardedHost/,
    );

    expect(() =>
      assertValidRoutingManifest({ ...makeManifest(), trustForwardedHost: "yes" }, "test"),
    ).toThrow(/trustForwardedHost/);
    expect(() =>
      assertValidRoutingManifest({ ...makeManifest(), trustForwardedHost: true }, "test"),
    ).not.toThrow();
  });
});
