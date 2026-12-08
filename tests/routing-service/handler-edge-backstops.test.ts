// R2 N1 / N6 / E1: inputs the ext_proc tier cannot represent or should not buffer are handed to the
// pool untrusted (it re-runs middleware and streams) instead of failing the request, while malformed
// request targets/authorities still return 400 ahead of the N1 header hand-off.
import { afterEach, describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import {
  createRequestHandler,
  MIDDLEWARE_BODY_EDGE_LIMIT,
  readBoundedMiddlewareBody,
} from "../../src/routing-service/handler.js";
import { createProcessHandler } from "../../src/routing-service/server.js";
import { ProcessingRequestSchema } from "../../src/routing-service/protos/envoy/service/ext_proc/v3/external_processor_pb.js";
import { EDGE_STRIPPED_REQUEST_HEADERS } from "../../src/routing-common.js";

const savedSecret = process.env.INTERNAL_HEADER_SECRET;

afterEach(() => {
  if (savedSecret === undefined) delete process.env.INTERNAL_HEADER_SECRET;
  else process.env.INTERNAL_HEADER_SECRET = savedSecret;
});

function manifest(): any {
  return {
    routeGraph: {
      beforeMiddleware: [],
      beforeFiles: [],
      afterFiles: [],
      onMatch: [],
      fallback: [],
      dynamicRoutes: [],
      shouldNormalizeNextData: false,
    },
    pathnames: ["/"],
    i18n: null,
    buildId: "b1",
    basePath: "",
    trailingSlash: false,
    middleware: {
      filePath: "mw.js",
      runtime: "nodejs",
      matchers: [{ regexp: "^/.*$", originalSource: "/:path*" }],
    },
    poolAssignments: { "/": "default" },
    pprRoutes: {},
    pprStatePrerenders: {},
    pprCapableRoutes: {},
    nextVersion: "16.3.8",
  };
}

function hdrs(path: string, extra: [string, Buffer][] = []) {
  return [
    { key: ":method", rawValue: Buffer.from("GET") },
    { key: ":path", rawValue: Buffer.from(path) },
    { key: ":authority", rawValue: Buffer.from("app.test") },
    { key: ":scheme", rawValue: Buffer.from("https") },
    ...extra.map(([key, rawValue]) => ({ key, rawValue })),
  ];
}

/** The untrusted hand-off: no dispatch verdict set, the whole internal vocabulary removed. */
function expectUntrustedHandOff(res: any) {
  const mutation = res.requestHeaders?.response?.headerMutation;
  expect(res.immediateResponse).toBeUndefined();
  expect(mutation?.setHeaders ?? []).toEqual([]);
  expect([...(mutation?.removeHeaders ?? [])].sort()).toEqual(
    [...EDGE_STRIPPED_REQUEST_HEADERS].sort(),
  );
}

const pass = async () => new Response(null, { headers: { "x-middleware-next": "1" } });

describe("N1: header values outside Latin-1", () => {
  it.each([
    ["cookie", "name=日本"],
    ["cookie", "theme=🌙"],
    ["x-user-name", "Иван"],
  ])("hands %s=%s to the pool instead of throwing", async (key, value) => {
    process.env.INTERNAL_HEADER_SECRET = "s3cret";
    const handle = createRequestHandler(manifest(), { handler: pass } as any);
    expectUntrustedHandOff(await handle(hdrs("/", [[key, Buffer.from(value, "utf8")]])));
  });

  it("hands an invalid-UTF-8 byte to the pool too", async () => {
    process.env.INTERNAL_HEADER_SECRET = "s3cret";
    const handle = createRequestHandler(manifest(), { handler: pass } as any);
    expectUntrustedHandOff(await handle(hdrs("/", [["cookie", Buffer.from([0x61, 0x3d, 0xe9])]])));
  });

  it("still resolves an ASCII request at the edge", async () => {
    process.env.INTERNAL_HEADER_SECRET = "s3cret";
    const handle = createRequestHandler(manifest(), { handler: pass } as any);
    const res: any = await handle(hdrs("/", [["cookie", Buffer.from("name=david")]]));
    expect(res.requestHeaders?.response?.headerMutation?.setHeaders?.length).toBeGreaterThan(0);
  });

  it("returns 400 (not untrusted hand-off or 500) when both authority is unparsable and a header is non-Latin-1 (E1)", async () => {
    process.env.INTERNAL_HEADER_SECRET = "s3cret";
    const handle = createRequestHandler(manifest(), { handler: pass } as any);

    // Exact E1 repro: `:authority` raw = `caf\xE9.example`, `x-forwarded-host` raw = `\xE9vil.com`.
    const resAfter = await handle([
      { key: ":method", rawValue: Buffer.from("GET") },
      { key: ":path", rawValue: Buffer.from("/x") },
      {
        key: ":authority",
        rawValue: Buffer.from([0x63, 0x61, 0x66, 0xe9, ...Buffer.from(".example")]),
      },
      { key: ":scheme", rawValue: Buffer.from("https") },
      { key: "x-forwarded-host", rawValue: Buffer.from([0xe9, ...Buffer.from("vil.com")]) },
    ]);
    expect(resAfter.immediateResponse?.status?.code).toBe(400);

    // Same regardless of header order: non-Latin-1 header arrives BEFORE `:authority` and `:path`.
    const resBefore = await handle([
      { key: "cookie", rawValue: Buffer.from("name=日本", "utf8") },
      { key: "x-forwarded-host", rawValue: Buffer.from([0xe9, ...Buffer.from("vil.com")]) },
      { key: ":method", rawValue: Buffer.from("GET") },
      { key: ":path", rawValue: Buffer.from("/x") },
      { key: ":authority", rawValue: Buffer.from("evil.com/injected") },
      { key: ":scheme", rawValue: Buffer.from("https") },
    ]);
    expect(resBefore.immediateResponse?.status?.code).toBe(400);

    // When `:authority` IS valid after an earlier non-Latin-1 header, N1 still hands off untrusted.
    const validAfter = await handle([
      { key: "cookie", rawValue: Buffer.from("name=日本", "utf8") },
      { key: ":method", rawValue: Buffer.from("GET") },
      { key: ":path", rawValue: Buffer.from("/") },
      { key: ":authority", rawValue: Buffer.from("app.test") },
      { key: ":scheme", rawValue: Buffer.from("https") },
    ]);
    expectUntrustedHandOff(validAfter);
  });
});

describe("N6: middleware-authored bodies", () => {
  it("keeps a small body as an immediate response", async () => {
    process.env.INTERNAL_HEADER_SECRET = "s3cret";
    const mw = async () => new Response("denied", { status: 403 });
    const handle = createRequestHandler(manifest(), { handler: mw } as any);
    const res: any = await handle(hdrs("/x"));
    expect(res.immediateResponse?.status?.code).toBe(403);
    expect(Buffer.from(res.immediateResponse.body).toString()).toBe("denied");
  });

  it("hands an oversized streamed body to the pool and cancels it", async () => {
    process.env.INTERNAL_HEADER_SECRET = "s3cret";
    let cancelled = false;
    let pulled = 0;
    const chunk = new Uint8Array(256 * 1024);
    const mw = async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            pulled++;
            c.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    const handle = createRequestHandler(manifest(), { handler: mw } as any);
    expectUntrustedHandOff(await handle(hdrs("/download")));
    // Cancellation propagates to the source asynchronously.
    await new Promise((r) => setTimeout(r, 20));
    expect(cancelled).toBe(true);
    expect(pulled * chunk.byteLength).toBeLessThanOrEqual(
      MIDDLEWARE_BODY_EDGE_LIMIT + 3 * chunk.byteLength,
    );
  });

  it("hands a declared-oversize body off without reading it", async () => {
    const res = new Response(new Uint8Array(8), {
      headers: { "content-length": String(MIDDLEWARE_BODY_EDGE_LIMIT + 1) },
    });
    expect(await readBoundedMiddlewareBody(res)).toBeUndefined();
  });

  it("hands a never-ending stream (SSE) to the pool before the request budget, not a 500", async () => {
    process.env.INTERNAL_HEADER_SECRET = "s3cret";
    const enc = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;
    const sse = async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode("data: hello\n\n"));
            timer = setInterval(() => c.enqueue(enc.encode("data: tick\n\n")), 20);
          },
          cancel() {
            clearInterval(timer);
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const timeoutMs = 2000;
    const handle = createRequestHandler(manifest(), { handler: sse } as any, { timeoutMs });
    const run = createProcessHandler(handle as any, false, timeoutMs);
    const req = create(ProcessingRequestSchema, {
      request: { case: "requestHeaders", value: { headers: { headers: hdrs("/events") } } },
    });
    const out: any[] = [];
    for await (const r of run(
      (async function* () {
        yield req;
      })(),
    ))
      out.push(r);
    clearInterval(timer);
    expect(out[0].response.case).toBe("requestHeaders");
    expect(out[0].response.value?.status?.code).not.toBe(500);
  });

  it("gives up early when the request is shed", async () => {
    const controller = new AbortController();
    const res = new Response(new ReadableStream({ start() {} }));
    const pending = readBoundedMiddlewareBody(res, controller.signal, 1024, 10_000);
    controller.abort();
    expect(await pending).toBeUndefined();
  });
});
