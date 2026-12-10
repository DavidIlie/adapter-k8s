// tests/routing-service/go-proxy-ext-proc.test.ts
//
// A compiled `proxy.go` driven through both tiers with nothing mocked: the ext_proc request
// handler and the pool's Phase-1 resolver each call the real executable over the real wire
// protocol and resolve with the real `@next/routing`.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  GoProxyProcess,
  startGoProxyForManifest,
  type GoProxyInvokeInput,
  type GoProxyInvoker,
} from "../../src/next-runtime/go-proxy.js";
import { parseDispatchHeaderMap } from "../../src/pool-server/dispatch-metadata.js";
import { createLocalResolver } from "../../src/pool-server/resolve.js";
import { createRequestHandler } from "../../src/routing-service/handler.js";
import type { HeaderValue, ProcessingResponse } from "../../src/routing-service/ext-proc-types.js";
import {
  EDGE_STRIPPED_REQUEST_HEADERS,
  INTERNAL_DISPATCH_PROOF_HEADER,
  buildProofHeaderNames,
  verifyDispatchProof,
} from "../../src/routing-common.js";
import type { RoutingManifest } from "../../src/types.js";
import {
  buildGoProxyFixture,
  hasGoToolchain,
  type GoProxyFixture,
} from "../helpers/go-proxy-fixture.js";

const SECRET = "go-proxy-test-secret";
const AUTHORITY = "app.example.com";

const rsc = {
  header: "rsc",
  varyHeader: "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch",
  prefetchHeader: "next-router-prefetch",
  didPostponeHeader: "x-nextjs-postponed",
  contentTypeHeader: "text/x-component",
  suffix: ".rsc",
  prefetchSegmentHeader: "next-router-segment-prefetch",
  prefetchSegmentSuffix: ".segment.rsc",
  prefetchSegmentDirSuffix: ".segments",
  clientParamParsing: false,
  dynamicRSCPrerender: false,
};

const PAGES = [
  "/",
  "/next-headers",
  "/strip-all",
  "/rewrite-internal",
  "/rewrite-external",
  "/target",
  "/deny",
  "/bad",
  "/redirect",
  "/empty",
  "/location-401",
  "/echo",
  "/slow",
  "/crash",
  "/unmatched",
];

function makeManifest(executablePath: string): RoutingManifest {
  return {
    routeGraph: {
      caseSensitive: true,
      beforeMiddleware: [],
      beforeFiles: [],
      afterFiles: [],
      dynamicRoutes: [],
      onMatch: [],
      fallback: [],
      shouldNormalizeNextData: false,
      rsc,
    } as unknown as RoutingManifest["routeGraph"],
    pathnames: PAGES,
    i18n: null,
    buildId: "go-proxy-build",
    builtAt: "2026-01-01T00:00:00.000Z",
    basePath: "",
    middleware: {
      filePath: executablePath,
      runtime: "go",
      executablePath,
      matchers: [{ regexp: "^(?!/unmatched).*$" }],
    },
    poolAssignments: Object.fromEntries(PAGES.map((page) => [page, "ssr"])),
    pprRoutes: {},
    nextVersion: "16.5.1",
  };
}

function wire(target: string, extra: Record<string, string> = {}, method = "GET"): HeaderValue[] {
  return [
    { key: ":path", value: target },
    { key: ":method", value: method },
    { key: ":scheme", value: "https" },
    { key: ":authority", value: AUTHORITY },
    ...Object.entries(extra).map(([key, value]) => ({ key, value })),
  ];
}

type Mutation = NonNullable<
  NonNullable<NonNullable<ProcessingResponse["requestHeaders"]>["response"]>["headerMutation"]
>;

function mutationOf(response: ProcessingResponse): Mutation {
  expect(response.immediateResponse).toBeUndefined();
  return response.requestHeaders!.response!.headerMutation!;
}

function stamped(mutation: Mutation): Record<string, string> {
  return Object.fromEntries(
    (mutation.setHeaders ?? []).map((entry) => [entry.header.key, entry.header.value!]),
  );
}

/** The request as the pool receives it once the load balancer applied the mutation. */
function poolView(mutation: Mutation, clientHeaders: Record<string, string>) {
  const atPool: Record<string, string> = { host: AUTHORITY, ...clientHeaders };
  for (const name of mutation.removeHeaders ?? []) delete atPool[name.toLowerCase()];
  for (const [key, value] of Object.entries(stamped(mutation))) {
    if (key !== INTERNAL_DISPATCH_PROOF_HEADER) atPool[key] = value;
  }
  return atPool;
}

function immediateOf(response: ProcessingResponse) {
  expect(response.requestHeaders).toBeUndefined();
  const immediate = response.immediateResponse!;
  const headers: Record<string, string[]> = {};
  for (const entry of immediate.headers?.setHeaders ?? []) {
    (headers[entry.header.key.toLowerCase()] ??= []).push(entry.header.value!);
  }
  const body =
    immediate.body === undefined
      ? ""
      : typeof immediate.body === "string"
        ? immediate.body
        : Buffer.from(immediate.body).toString("utf8");
  return { status: immediate.status!.code, headers, body };
}

const emptyBody = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });

describe.skipIf(!hasGoToolchain())("proxy.go at the routing tier and the pool", () => {
  let fixture: GoProxyFixture;
  let proxy: GoProxyProcess;
  let manifest: RoutingManifest;
  let calls: GoProxyInvokeInput[];
  let counting: GoProxyInvoker;
  const extra: GoProxyProcess[] = [];
  let previousSecret: string | undefined;

  beforeAll(async () => {
    fixture = buildGoProxyFixture();
    manifest = makeManifest(fixture.executableRelPath);
    proxy = await startGoProxyForManifest({
      appDir: fixture.appDir,
      middleware: manifest.middleware!,
      label: "test",
      reservedPorts: [8443, 8081, 3000],
    });
  }, 180_000);

  beforeEach(() => {
    previousSecret = process.env.INTERNAL_HEADER_SECRET;
    process.env.INTERNAL_HEADER_SECRET = SECRET;
    calls = [];
    counting = {
      invoke(input) {
        calls.push(input);
        return proxy.invoke(input);
      },
    };
  });

  afterEach(async () => {
    if (previousSecret === undefined) delete process.env.INTERNAL_HEADER_SECRET;
    else process.env.INTERNAL_HEADER_SECRET = previousSecret;
    await Promise.all(extra.splice(0).map((created) => created.stop()));
  });

  afterAll(async () => {
    await proxy?.stop();
    fixture?.cleanup();
  });

  const startOwnProxy = async (
    overrides: Partial<ConstructorParameters<typeof GoProxyProcess>[0]> = {},
  ) => {
    const own = new GoProxyProcess({
      executablePath: fixture.executablePath,
      cwd: fixture.appDir,
      stdio: "ignore",
      restartBackoffMs: { initial: 60_000, max: 60_000 },
      ...overrides,
    });
    extra.push(own);
    await own.start();
    return own;
  };

  describe("createRequestHandler (Envoy ext_proc)", () => {
    const handlerFor = (goProxy: GoProxyInvoker = counting) =>
      createRequestHandler(manifest, null, { goProxy });

    it("refuses to build a handler for a Go manifest without a runner", () => {
      expect(() => createRequestHandler(manifest, null)).toThrow(/no Go proxy runner/);
    });

    it("stamps a signed `ran` verdict carrying the proxy's request-header override", async () => {
      const client = { "x-client-claim": "admin", accept: "text/html", cookie: "seen=1" };
      const mutation = mutationOf(await handlerFor()(wire("/next-headers?tab=1", client)));
      const set = stamped(mutation);

      expect(set["x-mw-evaluated"]).toBe("ran");
      expect(set["x-output-id"]).toBe("/next-headers");
      expect(set["x-upstream-pool"]).toBe("ssr");

      const downstream = JSON.parse(set["x-mw-request-headers"]!) as Record<string, string>;
      expect(downstream["x-authenticated-user"]).toBe("alice");
      expect(downstream.accept).toBe("text/html");
      expect(downstream.cookie).toBe("seen=1");
      expect(downstream).not.toHaveProperty("x-client-claim");
      expect(downstream["x-middleware-set-cookie"]).toBe(
        "session=abc; Path=/; HttpOnly,theme=dark; Path=/",
      );

      const resolved = JSON.parse(set["x-resolved-headers"]!) as Record<string, unknown>;
      expect(resolved["x-proxy-response"]).toBe("seen");
      expect(JSON.stringify(resolved["set-cookie"])).toContain("session=abc");
      // Private control headers stay inside the dataplane.
      expect(Object.keys(resolved).filter((name) => name.startsWith("x-middleware-"))).toEqual([]);

      // The proof binds the verdict to this exact request as the pool will see it.
      const proof = set[INTERNAL_DISPATCH_PROOF_HEADER]!;
      const atPool = poolView(mutation, client);
      const verify = (headers: Record<string, string>, target = "/next-headers?tab=1") =>
        verifyDispatchProof(
          SECRET,
          { method: "GET", target, headers, proofHeaderNames: buildProofHeaderNames(manifest) },
          proof,
        ).trusted;
      expect(verify(atPool)).toBe(true);
      expect(verify({ ...atPool, "x-mw-evaluated": "skip-nomatch" })).toBe(false);
      expect(
        verify({
          ...atPool,
          "x-mw-request-headers": JSON.stringify({ "x-client-claim": "admin" }),
        }),
      ).toBe(false);
      expect(verify(atPool, "/next-headers?tab=2")).toBe(false);
    });

    it("hands the proxy the client's own target, authority and scheme", async () => {
      const target = "/next-headers?a=%2F&empty=&_rsc=abc";
      await handlerFor()(wire(target, { "x-output-id": "/admin", "x-mw-evaluated": "ran" }));
      expect(calls).toHaveLength(1);
      expect(calls[0]!.rawRequestTarget).toBe(target);
      expect(calls[0]!.host).toBe(AUTHORITY);
      expect(calls[0]!.proto).toBe("https");
      // Spoofed dispatch headers never reach the proxy.
      expect(calls[0]!.headers.has("x-output-id")).toBe(false);
      expect(calls[0]!.headers.has("x-mw-evaluated")).toBe(false);
    });

    it("removes every client header when the proxy replaces them with an empty set", async () => {
      const mutation = mutationOf(
        await handlerFor()(wire("/strip-all", { authorization: "Bearer client", cookie: "a=1" })),
      );
      const set = stamped(mutation);
      expect(set["x-mw-evaluated"]).toBe("ran");
      // The empty set is transported as a verdict, not dropped: the pool installs it as the
      // replacement, so the client's own headers do not survive behind the trusted `ran`.
      expect(set["x-mw-request-headers"]).toBe("{}");
      const atPool = parseDispatchHeaderMap(set["x-mw-request-headers"]);
      expect(atPool.ok && atPool.value && [...atPool.value.keys()]).toEqual([]);
    });

    it("continues a same-origin rewrite to its destination", async () => {
      const set = stamped(mutationOf(await handlerFor()(wire("/rewrite-internal?keep=1"))));
      expect(set["x-mw-evaluated"]).toBe("ran");
      expect(set["x-output-id"]).toBe("/target");
      expect(set["x-invoke-path"]).toContain("/target");
      expect(set["x-invoke-path"]).toContain("from=go");
      expect(set).not.toHaveProperty("x-external-rewrite-url");
    });

    it("stamps an external rewrite as an authenticated proxy hop", async () => {
      const mutation = mutationOf(await handlerFor()(wire("/rewrite-external")));
      const set = stamped(mutation);
      expect(set["x-mw-evaluated"]).toBe("ran");
      expect(set["x-external-rewrite-url"]).toBe("https://external.example/api?x=1");
      expect(set).toHaveProperty(INTERNAL_DISPATCH_PROOF_HEADER);
    });

    it("answers a terminal 401 at the edge, body and headers intact", async () => {
      const immediate = immediateOf(await handlerFor()(wire("/deny")));
      expect(immediate.status).toBe(401);
      expect(immediate.body).toBe("denied");
      expect(immediate.headers["www-authenticate"]).toEqual(['Bearer realm="app"']);
    });

    it.each([
      ["/bad", 400, "bad request\n"],
      ["/empty", 200, ""],
      ["/location-401", 401, ""],
    ])("answers terminal %s at the edge with %i", async (target, status, body) => {
      const immediate = immediateOf(await handlerFor()(wire(target)));
      expect(immediate.status).toBe(status);
      expect(immediate.body).toBe(body);
    });

    it("answers a redirect at the edge with a relative Location and the proxy's cookie", async () => {
      const immediate = immediateOf(await handlerFor()(wire("/redirect")));
      expect(immediate.status).toBe(307);
      expect(immediate.headers.location).toEqual(["/login?next=%2Fredirect"]);
      expect(immediate.headers["set-cookie"]).toEqual(["flash=login; Path=/"]);
    });

    it("does not call the proxy for a request its matcher excludes", async () => {
      const set = stamped(mutationOf(await handlerFor()(wire("/unmatched"))));
      expect(set["x-mw-evaluated"]).toBe("skip-nomatch");
      expect(calls).toHaveLength(0);
    });

    it("hands a body-carrying request to the pool with no verdict", async () => {
      const mutation = mutationOf(await handlerFor()(wire("/echo", {}, "POST")));
      expect(mutation.setHeaders).toEqual([]);
      expect(mutation.removeHeaders).toEqual([...EDGE_STRIPPED_REQUEST_HEADERS]);
      expect(calls).toHaveLength(0);
    });

    it("answers 500 when the proxy times out", async () => {
      const slow = await startOwnProxy({ requestTimeoutMs: 150 });
      const immediate = immediateOf(await handlerFor(slow)(wire("/slow")));
      expect(immediate.status).toBe(500);
    });

    it("answers 500 when the proxy crashes, and keeps answering 500 while it is down", async () => {
      const crashing = await startOwnProxy();
      const handler = handlerFor(crashing);
      expect(immediateOf(await handler(wire("/crash"))).status).toBe(500);
      await expect.poll(() => crashing.isReady()).toBe(false);
      // Neither an ordinary page nor a matcher-covered one is let through unevaluated.
      for (const target of ["/next-headers", "/", "/deny"]) {
        const response = await handler(wire(target));
        expect(immediateOf(response).status).toBe(500);
      }
    });

    it("never starts when the executable is missing", async () => {
      await expect(
        startGoProxyForManifest({
          appDir: fixture.appDir,
          middleware: { executablePath: ".next/server/absent" },
          label: "test",
          reservedPorts: [],
        }),
      ).rejects.toThrow(/not found/);
    });
  });

  describe("createLocalResolver (pool Phase 1)", () => {
    const resolverFor = (goProxy: GoProxyInvoker | undefined = counting) =>
      createLocalResolver(
        manifest,
        null,
        null,
        null,
        manifest.middleware!.matchers,
        goProxy ? { goProxy } : undefined,
      );
    const resolve = (
      target: string,
      init: {
        headers?: Record<string, string>;
        method?: string;
        body?: ReadableStream<Uint8Array>;
        goProxy?: GoProxyInvoker;
        rawRequestTarget?: string | undefined;
      } = {},
    ) =>
      resolverFor(init.goProxy).resolve(
        new URL(target, `https://${AUTHORITY}`),
        new Headers({ host: AUTHORITY, ...init.headers }),
        init.method ?? "GET",
        init.body ?? emptyBody(),
        undefined,
        undefined,
        undefined,
        "rawRequestTarget" in init ? init.rawRequestTarget : target,
      );

    it("resolves every request to 500 when the manifest's Go proxy has no runner", async () => {
      const resolver = createLocalResolver(
        manifest,
        null,
        null,
        null,
        manifest.middleware!.matchers,
      );
      for (const target of ["/next-headers", "/unmatched"]) {
        const result = await resolver.resolve(
          new URL(target, `https://${AUTHORITY}`),
          new Headers(),
          "GET",
          emptyBody(),
        );
        expect(result).toEqual({ kind: "error", status: 500 });
      }
    });

    it("applies the proxy's request-header override and cookies to the route", async () => {
      const result = await resolve("/next-headers?tab=1", {
        headers: { "x-client-claim": "admin", accept: "text/html" },
      });
      expect(result.kind).toBe("route");
      if (result.kind !== "route") return;
      expect(result.matchedPathname).toBe("/next-headers");
      const downstream = result.middlewareRequestHeaders!;
      expect(downstream.get("x-authenticated-user")).toBe("alice");
      expect(downstream.get("accept")).toBe("text/html");
      expect(downstream.has("x-client-claim")).toBe(false);
      expect(downstream.get("x-middleware-set-cookie")).toBe(
        "session=abc; Path=/; HttpOnly,theme=dark; Path=/",
      );
      expect(result.resolvedHeaders!.getSetCookie()).toEqual([
        "session=abc; Path=/; HttpOnly",
        "theme=dark; Path=/",
      ]);
      expect(result.resolvedHeaders!.get("x-proxy-response")).toBe("seen");
    });

    it("hands the proxy the raw request target, or the URL's own when none is supplied", async () => {
      await resolve("/next-headers?a=%2F&empty=", {
        rawRequestTarget: "/next-headers?a=%2F&empty=",
      });
      await resolve("/next-headers?b=2", { rawRequestTarget: undefined });
      expect(calls.map((call) => call.rawRequestTarget)).toEqual([
        "/next-headers?a=%2F&empty=",
        "/next-headers?b=2",
      ]);
      expect(calls[0]!.host).toBe(AUTHORITY);
      expect(calls[0]!.proto).toBe("https");
    });

    it("continues a same-origin rewrite to its destination, running the proxy once", async () => {
      const result = await resolve("/rewrite-internal");
      expect(result.kind).toBe("route");
      if (result.kind !== "route") return;
      expect(result.matchedPathname).toBe("/target");
      expect(result.invokePath).toContain("/target");
      expect(result.invokePath).toContain("from=go");
      expect(calls).toHaveLength(1);
    });

    it("returns an external rewrite as a proxy hop", async () => {
      const result = await resolve("/rewrite-external");
      expect(result.kind).toBe("external-rewrite");
      if (result.kind !== "external-rewrite") return;
      expect(result.url.toString()).toBe("https://external.example/api?x=1");
    });

    it.each([
      ["/deny", 401, "denied"],
      ["/bad", 400, "bad request\n"],
      ["/empty", 200, ""],
      ["/location-401", 401, ""],
    ])("returns terminal %s as the proxy's own %i response", async (target, status, body) => {
      const result = await resolve(target);
      expect(result.kind).toBe("middleware-response");
      if (result.kind !== "middleware-response") return;
      expect(result.response.status).toBe(status);
      expect(await result.response.text()).toBe(body);
    });

    it("returns a redirect with the proxy's cookie", async () => {
      const result = await resolve("/redirect");
      expect(result.kind).toBe("redirect");
      if (result.kind !== "redirect") return;
      expect(result.status).toBe(307);
      expect(result.url.pathname + result.url.search).toBe("/login?next=%2Fredirect");
      expect(result.resolvedHeaders!.getSetCookie()).toEqual(["flash=login; Path=/"]);
    });

    it("streams a request body to the proxy", async () => {
      const result = await resolve("/echo", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: new Response("phase one body").body!,
      });
      expect(result.kind).toBe("middleware-response");
      if (result.kind !== "middleware-response") return;
      const seen = (await result.response.json()) as { method: string; body: string };
      expect(seen).toMatchObject({ method: "POST", body: "phase one body" });
    });

    it("does not call the proxy for a request its matcher excludes", async () => {
      const result = await resolve("/unmatched");
      expect(result.kind).toBe("route");
      expect(calls).toHaveLength(0);
    });

    it("resolves to 500 when the proxy times out", async () => {
      const slow = await startOwnProxy({ requestTimeoutMs: 150 });
      expect(await resolve("/slow", { goProxy: slow })).toEqual({ kind: "error", status: 500 });
    });

    it("resolves to 500 when the proxy crashes, and while it stays down", async () => {
      const crashing = await startOwnProxy();
      expect(await resolve("/crash", { goProxy: crashing })).toEqual({
        kind: "error",
        status: 500,
      });
      await expect.poll(() => crashing.isReady()).toBe(false);
      expect(await resolve("/next-headers", { goProxy: crashing })).toEqual({
        kind: "error",
        status: 500,
      });
    });
  });
});
