// Stale-if-error: when an App Router read for a cached entry answers 5xx (a failed blocking or
// on-demand regeneration), the pool serves the last good entry, as Vercel's ISR does
// (revalidation-sync-io, on-demand-prerender-error-boundary). A path with no entry still errors.
import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createDispatcher, staleResponseFromEntry } from "../../src/pool-server/dispatch.js";

const RSC_VARY = "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch";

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

const completeEntry = {
  kind: "APP_PAGE",
  html: "<p>last good</p>",
  rscData: Buffer.from("last-good-flight"),
  headers: { "x-next-cache-tags": "_N_T_/page" },
  status: 200,
};

function dispatcherFor(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  options: Record<string, unknown> = {},
) {
  const readRetainedEntry = vi.fn(async (key: string) =>
    key === "/page" ? { value: completeEntry } : null,
  );
  const dispatcher = createDispatcher({
    handlerLoader: {
      load: vi.fn().mockResolvedValue(handler),
      has: vi.fn((p: string) => p === "/page" || p === "/route"),
      get: vi.fn((p: string) => ({
        runtime: "nodejs",
        type: p === "/route" ? "APP_ROUTE" : "APP_PAGE",
        filePath: "x.js",
      })),
    } as any,
    poolName: "ssr",
    buildId: "test123",
    staticAssets: [],
    readRetainedEntry,
    ...options,
  } as any);
  return { dispatcher, readRetainedEntry };
}

const route = (pathname: string) =>
  ({ kind: "route", pool: "ssr", matchedPathname: pathname, routeMatches: null }) as any;

const failing = (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(500, { "content-type": "text/html" });
  res.end("<p>render failed</p>");
};

describe("staleResponseFromEntry", () => {
  it("serves a complete entry's document or flight data, marked STALE", () => {
    const doc = staleResponseFromEntry(completeEntry, false, RSC_VARY)!;
    expect(doc.status).toBe(200);
    expect(doc.body.toString()).toBe("<p>last good</p>");
    expect(doc.headers["x-nextjs-cache"]).toBe("STALE");
    expect(doc.headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
    expect(doc.headers["x-next-cache-tags"]).toBeUndefined();
    // Document and flight data share the URL: a shared cache must key them apart.
    expect(doc.headers.vary).toBe(RSC_VARY);
    const withStoredVary = staleResponseFromEntry(
      { ...completeEntry, headers: { Vary: "Accept-Language" } },
      false,
      RSC_VARY,
    )!;
    expect(withStoredVary.headers.vary).toBe(`accept-language, ${RSC_VARY}`);
    expect(withStoredVary.headers.Vary).toBeUndefined();
    expect(staleResponseFromEntry(completeEntry, true, RSC_VARY)!.body.toString()).toBe(
      "last-good-flight",
    );
  });

  it("declines a postponed shell, a missing body, and other entry kinds", () => {
    expect(
      staleResponseFromEntry({ ...completeEntry, postponed: "state" }, false, RSC_VARY),
    ).toBeNull();
    expect(
      staleResponseFromEntry({ ...completeEntry, rscData: undefined }, true, RSC_VARY),
    ).toBeNull();
    expect(staleResponseFromEntry({ kind: "PAGES", html: "x" }, false, RSC_VARY)).toBeNull();
    expect(staleResponseFromEntry(null, false, RSC_VARY)).toBeNull();
  });
});

describe("stale-if-error dispatch", () => {
  it("answers a failed regeneration with the last good entry", async () => {
    const { dispatcher, readRetainedEntry } = dispatcherFor(failing);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/page"), res, route("/page"));
    expect(res._status).toBe(200);
    expect(res._body).toBe("<p>last good</p>");
    expect(res._headers["x-nextjs-cache"]).toBe("STALE");
    expect(readRetainedEntry).toHaveBeenCalledWith("/page");
  });

  it("serves the retained flight data to an RSC navigation", async () => {
    const { dispatcher } = dispatcherFor(failing);
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/page", { rsc: "1" }), res, route("/page"));
    expect(res._status).toBe(200);
    expect(res._body).toBe("last-good-flight");
  });

  it("keeps the error for a first render with no entry", async () => {
    const { dispatcher } = dispatcherFor(failing, {
      readRetainedEntry: vi.fn().mockResolvedValue(null),
    });
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/page"), res, route("/page"));
    expect(res._status).toBe(500);
    expect(res._body).toBe("<p>render failed</p>");
  });

  it("can be switched off", async () => {
    const { dispatcher, readRetainedEntry } = dispatcherFor(failing, { serveStaleOnError: false });
    const res = mockRes();
    await dispatcher.dispatch(mockReq("/page"), res, route("/page"));
    expect(res._status).toBe(500);
    expect(readRetainedEntry).not.toHaveBeenCalled();
  });

  // G1 x G2 merge: HTML-limited bots must never be answered from stored HTML whose head lacks
  // their metadata (`x-next-prelude-metadata: 0`). G1 checks it on every stored-HTML serve; G2's
  // stale-if-error replay is one more, and the hook carrying the check merges away silently.
  it("does not replay a metadata-less stored document to an HTML-limited bot", async () => {
    const prelude = {
      ...completeEntry,
      headers: { ...completeEntry.headers, "x-next-prelude-metadata": "0" },
    };
    const isHtmlLimitedBot = (ua: string | undefined) => ua === "Twitterbot";
    const readPrelude = vi.fn(async () => ({ value: prelude }));
    const { dispatcher } = dispatcherFor(failing, {
      isHtmlLimitedBot,
      readRetainedEntry: readPrelude,
    });
    const bot = mockRes();
    await dispatcher.dispatch(
      mockReq("/page", { "user-agent": "Twitterbot" }),
      bot,
      route("/page"),
    );
    expect(bot._status).toBe(500);
    expect(bot._body).toBe("<p>render failed</p>");
    expect(readPrelude).toHaveBeenCalledOnce(); // read, then refused — not skipped

    // A browser still gets the retained document, and so does a bot when the stored head is
    // complete (no prelude marker).
    const browser = mockRes();
    await dispatcher.dispatch(
      mockReq("/page", { "user-agent": "Mozilla/5.0" }),
      browser,
      route("/page"),
    );
    expect(browser._status).toBe(200);
    expect(browser._body).toBe("<p>last good</p>");

    const complete = dispatcherFor(failing, { isHtmlLimitedBot });
    const completeBot = mockRes();
    await complete.dispatcher.dispatch(
      mockReq("/page", { "user-agent": "Twitterbot" }),
      completeBot,
      route("/page"),
    );
    expect(completeBot._status).toBe(200);
    expect(completeBot._body).toBe("<p>last good</p>");
  });

  it("never touches a successful render, a route handler, or a Server Action", async () => {
    const ok = (_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>fresh</p>");
    };
    const fresh = dispatcherFor(ok);
    const res = mockRes();
    await fresh.dispatcher.dispatch(mockReq("/page"), res, route("/page"));
    expect(res._body).toBe("<p>fresh</p>");
    expect(fresh.readRetainedEntry).not.toHaveBeenCalled();

    const routeHandler = dispatcherFor(failing);
    const routeRes = mockRes();
    await routeHandler.dispatcher.dispatch(mockReq("/route"), routeRes, route("/route"));
    expect(routeRes._status).toBe(500);
    expect(routeHandler.readRetainedEntry).not.toHaveBeenCalled();

    const action = dispatcherFor(failing);
    const actionReq = mockReq("/page", { "next-action": "abc" });
    (actionReq as { method: string }).method = "POST";
    const actionRes = mockRes();
    await action.dispatcher.dispatch(actionReq, actionRes, route("/page"));
    expect(actionRes._status).toBe(500);
    expect(action.readRetainedEntry).not.toHaveBeenCalled();
  });
});
