// tests/pool-server/dispatch-vercel-cache.test.ts
import { describe, it, expect, vi, afterEach } from "vitest";
import { createDispatcher } from "../../src/pool-server/dispatch.js";
import type { IncomingMessage, ServerResponse } from "node:http";

type NodeHandler = (req: IncomingMessage, res: ServerResponse, ctx: any) => unknown;

function mockReq(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    url,
    method: "GET",
    headers: { host: "app.example.com", ...headers },
    pipe: vi.fn(),
  } as unknown as IncomingMessage;
}

function mockRes() {
  const res = {
    _status: 200,
    _headers: {} as Record<string, string | string[]>,
    _body: "",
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
    },
    headersSent: false,
    writableEnded: false,
    destroyed: false,
  };
  return res as unknown as ServerResponse & typeof res;
}

function makeDispatcher(
  handler: NodeHandler,
  pathname = "/route",
  options: Record<string, unknown> = {},
) {
  return createDispatcher({
    handlerLoader: {
      load: vi.fn().mockResolvedValue(handler),
      has: vi.fn((p: string) => p === pathname),
      get: vi.fn().mockReturnValue({ runtime: "nodejs", type: "APP_PAGE", filePath: "x.js" }),
    } as any,
    poolName: "ssr",
    buildId: "test123",
    staticAssets: [],
    ...options,
  } as any);
}

const routeRes = (matchedPathname = "/route", routeMatches: Record<string, string> | null = null) =>
  ({
    kind: "route",
    pool: "ssr",
    matchedPathname,
    routeMatches,
    resolvedHeaders: undefined,
  }) as any;

afterEach(() => vi.restoreAllMocks());

describe("x-vercel-cache header synthesis", () => {
  it("maps x-nextjs-cache HIT/STALE to HIT, plain/MISS renders without fallback to MISS, and preserves entrypoint verdicts", async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ "x-nextjs-cache": "HIT" }, "HIT"],
      [{ "x-nextjs-cache": "STALE" }, "HIT"],
      [{}, "MISS"],
      [{ "x-nextjs-cache": "MISS" }, "MISS"],
      [{ "x-vercel-cache": "HIT" }, "HIT"],
    ];
    for (const [headers, expected] of cases) {
      const handler: NodeHandler = (_req, res) => {
        res.writeHead(200, { "content-type": "text/html", ...headers });
        res.end("<p>ok</p>");
      };
      const res = mockRes();
      await makeDispatcher(handler).dispatch(mockReq("/route"), res, routeRes());
      expect(res._headers["x-vercel-cache"]).toBe(expected);
    }
  });

  it("maps fallback-backed MISS and uncached postponed serves to PRERENDER while keeping cached postponed entries as HIT", async () => {
    const pprOpts = {
      pprRoutes: { "/route": { postponedState: "s", fallbackFilePath: "f.html" } },
      incrementalCacheShared: true,
    };

    for (const [headers, expected] of [
      [{ "x-nextjs-cache": "MISS" }, "PRERENDER"],
      [{ "x-nextjs-postponed": "1" }, "PRERENDER"],
      [{ "x-nextjs-postponed": "1", "x-nextjs-cache": "HIT" }, "HIT"],
    ] as const) {
      const handler: NodeHandler = (_req, res) => {
        res.writeHead(200, { "content-type": "text/html", ...headers });
        res.end("<p>ok</p>");
      };
      const res = mockRes();
      await makeDispatcher(handler, "/route", pprOpts).dispatch(mockReq("/route"), res, routeRes());
      expect(res._headers["x-vercel-cache"]).toBe(expected);
    }
  });

  it("tracks seen keys by allowQuery (normalizing nxtP prefixes) for pprRoutes and pprCapableRoutes, ignoring undeclared routes", async () => {
    const postponedHandler: NodeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/html", "x-nextjs-postponed": "1" });
      res.end("<p>shell+resume</p>");
    };
    const pprDisp = makeDispatcher(postponedHandler, "/m/[lang]/[id]", {
      pprRoutes: {
        "/m/[lang]/[id]": {
          postponedState: "s",
          fallbackFilePath: "f.html",
          allowQuery: ["nxtPlang"],
        },
      },
      incrementalCacheShared: true,
    });
    const m = (lang: string, id: string) => routeRes("/m/[lang]/[id]", { lang, id });

    const r1 = mockRes();
    await pprDisp.dispatch(mockReq("/m/en/one"), r1, m("en", "one"));
    expect(r1._headers["x-vercel-cache"]).toBe("PRERENDER");
    // Excluded param mutation shares the key -> HIT.
    const r2 = mockRes();
    await pprDisp.dispatch(mockReq("/m/en/two"), r2, m("en", "two"));
    expect(r2._headers["x-vercel-cache"]).toBe("HIT");
    // Partition param mutation (through nxtP prefix) mints a new key -> PRERENDER.
    const r3 = mockRes();
    await pprDisp.dispatch(mockReq("/m/fr/one"), r3, m("fr", "one"));
    expect(r3._headers["x-vercel-cache"]).toBe("PRERENDER");

    // pprCapableRoutes participate too (MISS -> HIT).
    const blockingHandler: NodeHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>blocking</p>");
    };
    const capDisp = makeDispatcher(blockingHandler, "/m/[lang]/[id]", {
      pprCapableRoutes: { "/m/[lang]/[id]": { rootParams: ["lang"], allowQuery: ["nxtPlang"] } },
    });
    const c1 = mockRes();
    await capDisp.dispatch(mockReq("/m/en/one"), c1, m("en", "one"));
    expect(c1._headers["x-vercel-cache"]).toBe("MISS");
    const c2 = mockRes();
    await capDisp.dispatch(mockReq("/m/en/two"), c2, m("en", "two"));
    expect(c2._headers["x-vercel-cache"]).toBe("HIT");

    // Routes without allowQuery never enter the registry.
    const plainDisp = makeDispatcher(blockingHandler);
    await plainDisp.dispatch(mockReq("/route"), mockRes(), routeRes());
    const p2 = mockRes();
    await plainDisp.dispatch(mockReq("/route"), p2, routeRes());
    expect(p2._headers["x-vercel-cache"]).toBe("MISS");
  });
});

describe("harness platform response store (emulatePlatformCache)", () => {
  const m = (lang: string, id: string) => routeRes("/m/[lang]/[id]", { lang, id });

  it("replays fully-keyed tagged entries (including concrete prerenders without routeMatches), skips tag-less responses, and re-renders partial keys", async () => {
    const counter = { n: 0 };
    const taggedHandler: NodeHandler = (_req, res) => {
      counter.n++;
      res.writeHead(200, { "content-type": "text/html", "x-next-cache-tags": "_N_T_/layout" });
      res.end(`<p>render-${counter.n}</p>`);
    };

    // Fully keyed with routeMatches -> replays stored bytes.
    const fullDisp = makeDispatcher(taggedHandler, "/m/[lang]/[id]", {
      pprCapableRoutes: {
        "/m/[lang]/[id]": { rootParams: [], allowQuery: ["nxtPlang", "nxtPid"] },
      },
      emulatePlatformCache: true,
    });
    const r1 = mockRes();
    await fullDisp.dispatch(mockReq("/m/en/one"), r1, m("en", "one"));
    const r2 = mockRes();
    await fullDisp.dispatch(mockReq("/m/en/one"), r2, m("en", "one"));
    expect(r1._body).toBe("<p>render-1</p>");
    expect(r2._body).toBe("<p>render-1</p>");
    expect(r2._headers["x-vercel-cache"]).toBe("HIT");
    expect(counter.n).toBe(1);

    // Concrete prerender siblings (routeMatches: null) still key by their own params.
    counter.n = 0;
    const concreteDisp = makeDispatcher(taggedHandler, "/m/[lang]/[id]", {
      outputIds: ["/m/[lang]/[id]"],
      pprCapableRoutes: {
        "/m/[lang]/[id]": { rootParams: [], allowQuery: ["nxtPlang", "nxtPid"] },
      },
      emulatePlatformCache: true,
    });
    const en = mockRes();
    await concreteDisp.dispatch(mockReq("/m/en/one"), en, routeRes("/m/en/one"));
    const es = mockRes();
    await concreteDisp.dispatch(mockReq("/m/es/one"), es, routeRes("/m/es/one"));
    const enAgain = mockRes();
    await concreteDisp.dispatch(mockReq("/m/en/one"), enAgain, routeRes("/m/en/one"));
    expect(en._body).toBe("<p>render-1</p>");
    expect(es._body).toBe("<p>render-2</p>");
    expect(es._headers["x-vercel-cache"]).not.toBe("HIT");
    expect(enAgain._body).toBe("<p>render-1</p>");
    expect(counter.n).toBe(2);

    // Partial key (id excluded) re-renders while still reporting HIT.
    counter.n = 0;
    const partialDisp = makeDispatcher(taggedHandler, "/m/[lang]/[id]", {
      pprCapableRoutes: { "/m/[lang]/[id]": { rootParams: [], allowQuery: ["nxtPlang"] } },
      emulatePlatformCache: true,
    });
    await partialDisp.dispatch(mockReq("/m/en/one"), mockRes(), m("en", "one"));
    const partial2 = mockRes();
    await partialDisp.dispatch(mockReq("/m/en/two"), partial2, m("en", "two"));
    expect(counter.n).toBe(2);
    expect(partial2._headers["x-vercel-cache"]).toBe("HIT");
    expect(partial2._body).toBe("<p>render-2</p>");

    // Tag-less response (already owned by Next's cache) is never stored.
    counter.n = 0;
    const taglessHandler: NodeHandler = (_req, res) => {
      counter.n++;
      res.writeHead(200, { "content-type": "text/html", "x-nextjs-cache": "HIT" });
      res.end(`<p>render-${counter.n}</p>`);
    };
    const taglessDisp = makeDispatcher(taglessHandler, "/m/[lang]/[id]", {
      pprCapableRoutes: {
        "/m/[lang]/[id]": { rootParams: [], allowQuery: ["nxtPlang", "nxtPid"] },
      },
      emulatePlatformCache: true,
    });
    await taglessDisp.dispatch(mockReq("/m/en/one"), mockRes(), m("en", "one"));
    await taglessDisp.dispatch(mockReq("/m/en/one"), mockRes(), m("en", "one"));
    expect(counter.n).toBe(2);
  });

  it("drops a tag-invalidated stored entry and re-captures the next render", async () => {
    const counter = { n: 0 };
    const handler: NodeHandler = (_req, res) => {
      counter.n++;
      res.writeHead(200, {
        "content-type": "text/html",
        "x-next-cache-tags": "_N_T_/layout,_N_T_/m/en/one",
      });
      res.end(`<p>render-${counter.n}</p>`);
    };
    const invalidated = new Set<string>();
    const isPlatformEntryInvalidated = vi.fn((tags: string[]) =>
      tags.some((tag) => invalidated.has(tag)),
    );
    const d = makeDispatcher(handler, "/m/[lang]/[id]", {
      pprCapableRoutes: {
        "/m/[lang]/[id]": { rootParams: [], allowQuery: ["nxtPlang", "nxtPid"] },
      },
      emulatePlatformCache: true,
      isPlatformEntryInvalidated,
    });
    const serve = async () => {
      const r = mockRes();
      await d.dispatch(mockReq("/m/en/one"), r, m("en", "one"));
      return r;
    };

    expect((await serve())._body).toBe("<p>render-1</p>");
    const replay = await serve();
    expect(replay._body).toBe("<p>render-1</p>");
    expect(replay._headers["x-next-cache-tags"]).toBeUndefined();
    expect(isPlatformEntryInvalidated).toHaveBeenCalledWith(
      ["_N_T_/layout", "_N_T_/m/en/one"],
      expect.any(Number),
    );

    invalidated.add("_N_T_/m/en/one");
    expect((await serve())._body).toBe("<p>render-2</p>");
    invalidated.clear();
    expect((await serve())._body).toBe("<p>render-2</p>");
    expect(counter.n).toBe(2);
  });

  it("never stores a bot render and never replays a metadata-less stored entry to a bot", async () => {
    const makeBotStore = () => {
      const counter = { n: 0 };
      const handler: NodeHandler = (req, res) => {
        counter.n++;
        res.writeHead(200, {
          "content-type": "text/html",
          "x-next-prelude-metadata": "0",
          "x-next-cache-tags": "_N_T_/m/[lang]/[id]",
        });
        res.end(`<p>render-${counter.n} for ${req.headers["user-agent"]}</p>`);
      };
      return {
        counter,
        d: makeDispatcher(handler, "/m/[lang]/[id]", {
          pprCapableRoutes: {
            "/m/[lang]/[id]": { rootParams: [], allowQuery: ["nxtPlang", "nxtPid"] },
          },
          emulatePlatformCache: true,
          isHtmlLimitedBot: (ua: string | undefined) => typeof ua === "string" && /bot/i.test(ua),
        }),
      };
    };

    // Bot first -> not captured; browser gets fresh render-2.
    const firstBot = makeBotStore();
    await firstBot.d.dispatch(
      mockReq("/m/en/one", { "user-agent": "Discordbot" }),
      mockRes(),
      m("en", "one"),
    );
    const browserAfterBot = mockRes();
    await firstBot.d.dispatch(
      mockReq("/m/en/one", { "user-agent": "Mozilla" }),
      browserAfterBot,
      m("en", "one"),
    );
    expect(browserAfterBot._body).toBe("<p>render-2 for Mozilla</p>");

    // Browser first -> captured; bot bypasses metadata-less entry; next browser still gets render-1.
    const firstBrowser = makeBotStore();
    await firstBrowser.d.dispatch(
      mockReq("/m/en/one", { "user-agent": "Mozilla" }),
      mockRes(),
      m("en", "one"),
    );
    const botRes = mockRes();
    await firstBrowser.d.dispatch(
      mockReq("/m/en/one", { "user-agent": "Discordbot" }),
      botRes,
      m("en", "one"),
    );
    expect(botRes._body).toBe("<p>render-2 for Discordbot</p>");
    const browserReplay = mockRes();
    await firstBrowser.d.dispatch(
      mockReq("/m/en/one", { "user-agent": "Mozilla" }),
      browserReplay,
      m("en", "one"),
    );
    expect(browserReplay._body).toBe("<p>render-1 for Mozilla</p>");
    expect(firstBrowser.counter.n).toBe(2);
  });

  it("never byte-replays shell-bearing (pprRoutes) routes or RSC requests", async () => {
    const shellCounter = { n: 0 };
    const shellDisp = makeDispatcher(
      (_req, res) => {
        shellCounter.n++;
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<p>render-${shellCounter.n}</p>`);
      },
      "/m/[lang]/[id]",
      {
        pprRoutes: {
          "/m/[lang]/[id]": {
            postponedState: "s",
            fallbackFilePath: "f.html",
            allowQuery: ["nxtPlang", "nxtPid"],
          },
        },
        incrementalCacheShared: true,
        emulatePlatformCache: true,
      },
    );
    await shellDisp.dispatch(mockReq("/m/en/one"), mockRes(), m("en", "one"));
    const s2 = mockRes();
    await shellDisp.dispatch(mockReq("/m/en/one"), s2, m("en", "one"));
    expect(shellCounter.n).toBe(2);
    expect(s2._body).toBe("<p>render-2</p>");

    const rscCounter = { n: 0 };
    const rscDisp = makeDispatcher(
      (_req, res) => {
        rscCounter.n++;
        res.writeHead(200, { "content-type": "text/x-component" });
        res.end(`flight-${rscCounter.n}`);
      },
      "/m/[lang]/[id]",
      {
        pprCapableRoutes: {
          "/m/[lang]/[id]": { rootParams: [], allowQuery: ["nxtPlang", "nxtPid"] },
        },
        rscConfig: { header: "rsc", suffix: ".rsc" },
        emulatePlatformCache: true,
      },
    );
    await rscDisp.dispatch(mockReq("/m/en/one", { rsc: "1" }), mockRes(), m("en", "one"));
    const rsc2 = mockRes();
    await rscDisp.dispatch(mockReq("/m/en/one", { rsc: "1" }), rsc2, m("en", "one"));
    expect(rscCounter.n).toBe(2);
    expect(rsc2._body).toBe("flight-2");
  });

  // S17 (SECURITY): production posture must never byte-replay or leak Set-Cookie across visitors.
  it("S17: never byte-replays or leaks Set-Cookie in production posture while keeping x-vercel-cache truthful", async () => {
    const counter = { n: 0 };
    const handler: NodeHandler = (_req, res) => {
      counter.n++;
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": `sid=user-${counter.n}`,
        "x-next-cache-tags": "_N_T_/layout",
      });
      res.end(`<p>render-${counter.n}</p>`);
    };

    const prodDisp = makeDispatcher(handler, "/m/[lang]/[id]", {
      pprCapableRoutes: {
        "/m/[lang]/[id]": { rootParams: [], allowQuery: ["nxtPlang", "nxtPid"] },
      },
    });
    const r1 = mockRes();
    await prodDisp.dispatch(mockReq("/m/en/one"), r1, m("en", "one"));
    const r2 = mockRes();
    await prodDisp.dispatch(mockReq("/m/en/one"), r2, m("en", "one"));
    expect(counter.n).toBe(2);
    expect(r2._body).toBe("<p>render-2</p>");
    expect(r2._headers["set-cookie"]).toEqual(["sid=user-2"]);
    expect(r1._headers["x-vercel-cache"]).toBe("MISS");
    expect(r2._headers["x-vercel-cache"]).toBe("HIT");
  });
});
