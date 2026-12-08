// Guard test (review should-fix #3): now that blocking (`fallback: null`, `response: "empty"`)
// template shells (`[locale]/load.{html,meta}`) are staged into pool images, a non-`partialPrefetching`
// Cache Components build must NEVER answer through dispatch's template-shell rung
// (`readSeed(templateKey)`). `buildRoutingManifest` only populates `pprRoutes` when
// `fallback.filePath` is present, so a blocking template has no `pprRoutes` entry and never enters
// the `pprInfo?.postponedState` / `readSeed(templateKey)` branch.
import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { buildRoutingManifest } from "../../src/manifest.js";
import { createDispatcher } from "../../src/pool-server/dispatch.js";

function mockReq(url: string): IncomingMessage {
  return {
    url,
    method: "GET",
    headers: { host: "app.example.com" },
    pipe: vi.fn(),
  } as unknown as IncomingMessage;
}

function mockRes() {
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
    setHeader(key: string, value: string | string[]) {
      res._headers[key.toLowerCase()] = value;
      return res;
    },
    getHeaderNames() {
      return Object.keys(res._headers);
    },
    removeHeader(key: string) {
      delete res._headers[key.toLowerCase()];
    },
    write(chunk: Buffer | string) {
      res._body += chunk.toString();
      return true;
    },
    end(body?: Buffer | string) {
      if (body) res._body += body.toString();
      res._ended = true;
    },
    on: vi.fn(),
    once: vi.fn(),
    emit: vi.fn(),
    headersSent: false,
    writableEnded: false,
    destroyed: false,
  };
  return res as unknown as ServerResponse & typeof res;
}

describe("blocking template staging guard (non-partialPrefetching)", () => {
  it("omits blocking templates from pprRoutes and never reads templateKey via readSeed", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "blocking-template-guard-"));
    try {
      const distDir = path.join(tmpDir, ".next");
      const concreteHtml = path.join(distDir, "server/route-cache/APP_PAGE/HASH/$/en/load.html");
      const templateHtml = path.join(
        distDir,
        "server/route-cache/APP_PAGE/HASH/$/[locale]/load.html",
      );
      mkdirSync(path.dirname(concreteHtml), { recursive: true });
      mkdirSync(path.dirname(templateHtml), { recursive: true });
      writeFileSync(concreteHtml, "<!DOCTYPE html><html><body>en shell</body></html>");
      writeFileSync(templateHtml, "");
      writeFileSync(
        templateHtml.replace(/\.html$/, ".meta"),
        JSON.stringify({
          status: 200,
          postponed: '941:50[["locale",["%%drp:locale:abc%%","d"]]]',
        }),
      );

      const appPageOutput = {
        id: "/[locale]/load",
        filePath: path.join(distDir, "server/app/[locale]/load/page.js"),
        pathname: "/[locale]/load",
        type: "APP_PAGE" as const,
        runtime: "nodejs" as const,
        sourcePage: "/[locale]/load/page",
      };
      const pools = new Map([
        [
          "web",
          {
            name: "web",
            outputs: [appPageOutput],
            config: { routes: ["/**"] },
          },
        ],
      ]);

      const manifest = buildRoutingManifest({
        routing: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: false,
        } as any,
        outputs: {
          pages: [],
          pagesApi: [],
          appPages: [appPageOutput],
          appRoutes: [],
          staticFiles: [],
          prerenders: [
            // Blocking template (no fallback.filePath) — even though its .html/.meta are staged on disk.
            {
              id: "/[locale]/load",
              type: "PRERENDER",
              pathname: "/[locale]/load",
              parentOutputId: "/[locale]/load",
              pprChain: { headers: { "next-resume": "1" } },
              config: { renderingMode: "PARTIALLY_STATIC", allowQuery: ["nxtPlocale"] },
            },
            // Concrete prerender WITH fallback.filePath + postponedState.
            {
              id: "/en/load",
              type: "PRERENDER",
              pathname: "/en/load",
              parentOutputId: "/[locale]/load",
              pprChain: { headers: { "next-resume": "1" } },
              fallback: {
                filePath: concreteHtml,
                postponedState: "3681:[1,{}]",
                initialStatus: 200,
              },
              config: { renderingMode: "PARTIALLY_STATIC", allowQuery: [] },
            },
          ],
        } as any,
        pools: pools as any,
        buildId: "guard-b1",
        basePath: "",
        i18n: null,
        trailingSlash: false,
        nextVersion: "16.5.0",
        projectDir: tmpDir,
        distDir,
        distDirRelative: ".next",
      });

      // Blocking template has no fallback.filePath, so it must NOT appear in pprRoutes.
      expect(manifest.pprRoutes?.["/[locale]/load"]).toBeUndefined();
      expect(manifest.pprRoutes?.["/en/load"]).toBeDefined();

      // Dispatch an un-prerendered locale (`/fr/load`) with partialPrefetching: false.
      // Because `/[locale]/load` is absent from pprRoutes, dispatch must NOT enter the
      // pprInfo branch or call platformCache.readSeed for the staged blocking template.
      const readSeed = vi.fn().mockResolvedValue(null);
      const read = vi.fn().mockResolvedValue(null);
      const readStored = vi.fn().mockResolvedValue(null);
      const invoker = vi.fn(async ({ res }) => {
        res.writeHead(200);
        res.end("handler-ran");
      });

      const dispatcher = createDispatcher({
        handlerLoader: {
          load: vi.fn().mockResolvedValue({}),
          has: vi.fn((p: string) => p === "/[locale]/load"),
          get: vi.fn().mockReturnValue({
            runtime: "nodejs",
            type: "APP_PAGE",
            filePath: ".next/server/app/[locale]/load/page.js",
          }),
        } as any,
        poolName: "web",
        buildId: "guard-b1",
        staticAssets: [],
        pprRoutes: manifest.pprRoutes,
        pprCapableRoutes: manifest.pprCapableRoutes,
        partialPrefetching: false,
        incrementalCacheShared: true,
        platformCache: { read, readStored, readSeed },
        localHandlerInvoker: invoker as any,
      } as any);

      const res = mockRes();
      await dispatcher.dispatch(mockReq("/fr/load"), res, {
        kind: "route",
        pool: "web",
        matchedPathname: "/[locale]/load",
        routeMatches: { locale: "fr" },
      } as any);

      expect(res._status).toBe(200);
      expect(readSeed).not.toHaveBeenCalled();
      expect(invoker).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
