// tests/pool-server/index.public-lookup.test.ts
// Case-insensitive FS middleware bypass and (Next 16.5 basePath + i18n
// default-locale public-file lookup parity).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  buildPublicRoutingPathnames,
  buildStartupFileIndex,
  extractDefaultLocales,
  resolvePublicFileEntry,
} from "../../src/pool-server/static-file-index.js";

const REPO_ROOT = process.cwd();

delete process.env.VALKEY_URL;
delete process.env.NEXT_ENABLE_ADAPTER;
process.env.NEXT_UNHANDLED_REJECTION_FILTER = "silent";

const { startPoolServer } = await import("../../src/pool-server/index.js");

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("resolvePublicFileEntry unit contract", () => {
  let rootDir: string;

  beforeAll(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "public-lookup-unit-"));
    mkdirSync(path.join(rootDir, "admin"), { recursive: true });
    writeFileSync(path.join(rootDir, "file.txt"), "ok");
    writeFileSync(path.join(rootDir, "admin", "secret.txt"), "secret");
    writeFileSync(path.join(rootDir, "hello world.txt"), "space");
  });

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("extracts i18n.defaultLocale and domain defaultLocales only (never non-default locales)", () => {
    expect(extractDefaultLocales(null)).toEqual([]);
    expect(
      extractDefaultLocales({
        locales: ["en", "sv", "nl", "fr"],
        defaultLocale: "en",
        domains: [
          { domain: "example.nl", defaultLocale: "nl" },
          { domain: "example.com", defaultLocale: "en" },
        ],
      }),
    ).toEqual(["en", "nl"]);
  });

  it("matches public filenames strictly case-sensitively and never strips non-default locales", () => {
    const index = buildStartupFileIndex(rootDir);
    const opts = { basePath: "/basepath", defaultLocales: ["en", "nl"] };

    expect(resolvePublicFileEntry(index, "/basepath/file.txt", opts)?.pathname).toBe("/file.txt");
    expect(resolvePublicFileEntry(index, "/basepath/file.txt/", opts)?.pathname).toBe("/file.txt");
    expect(resolvePublicFileEntry(index, "/basepath/en/file.txt", opts)?.pathname).toBe(
      "/file.txt",
    );
    expect(resolvePublicFileEntry(index, "/basepath/en/file.txt/", opts)?.pathname).toBe(
      "/file.txt",
    );
    expect(resolvePublicFileEntry(index, "/basepath/EN/file.txt", opts)?.pathname).toBe(
      "/file.txt",
    );
    expect(resolvePublicFileEntry(index, "/basepath/nl/file.txt", opts)?.pathname).toBe(
      "/file.txt",
    );
    expect(resolvePublicFileEntry(index, "/basepath/hello%20world.txt", opts)?.pathname).toBe(
      "/hello world.txt",
    );

    // Non-default locale MUST NOT be stripped (Next 16.5 filesystem.ts:810-821).
    expect(resolvePublicFileEntry(index, "/basepath/sv/file.txt", opts)).toBeUndefined();
    expect(resolvePublicFileEntry(index, "/basepath/sv/file.txt/", opts)).toBeUndefined();
    // Missing basePath MUST NOT match (Next 16.5 filesystem.ts:741).
    expect(resolvePublicFileEntry(index, "/file.txt", opts)).toBeUndefined();
    // Case-variant filenames MUST NOT match.
    expect(resolvePublicFileEntry(index, "/basepath/FILE.TXT", opts)).toBeUndefined();
    expect(resolvePublicFileEntry(index, "/basepath/en/FILE.TXT", opts)).toBeUndefined();
    expect(resolvePublicFileEntry(index, "/basepath/Admin/secret.txt", opts)).toBeUndefined();
    // Malformed percent escape returns undefined.
    expect(resolvePublicFileEntry(index, "/basepath/%zz.txt", opts)).toBeUndefined();
  });

  it("buildPublicRoutingPathnames adds default-locale variants only when i18n is configured and omits unprefixed paths under basePath", () => {
    // Non-i18n: zero locale multiplication.
    expect(buildPublicRoutingPathnames(["/file.txt", "/hello world.txt"], "/basepath")).toEqual([
      "/basepath/file.txt",
      "/basepath/hello world.txt",
      "/basepath/hello%20world.txt",
    ]);

    // With i18n default + domain default locales: emits basePath + default-locale variants only.
    const names = buildPublicRoutingPathnames(["/file.txt", "/hello world.txt"], "/basepath", [
      "en",
      "nl",
    ]);
    expect(names).toContain("/basepath/file.txt");
    expect(names).toContain("/basepath/en/file.txt");
    expect(names).toContain("/basepath/nl/file.txt");
    expect(names).toContain("/basepath/hello%20world.txt");
    expect(names).toContain("/basepath/en/hello%20world.txt");
    expect(names).not.toContain("/file.txt");
    expect(names).not.toContain("/basepath/sv/file.txt");
  });
});

describe("case-variant public paths cannot bypass middleware", () => {
  let stagedDir: string;
  let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;
  let port: number;
  const envKeys = ["POOL_NAME", "NEXT_BUILD_ID", "PORT", "CONFIG_DIR", "TRUST_INTERNAL_HEADERS"];
  let savedEnv: Record<string, string | undefined>;
  let listenersBefore: Record<string, Function[]>;

  beforeAll(async () => {
    savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    listenersBefore = {
      uncaughtException: process.listeners("uncaughtException") as Function[],
      unhandledRejection: process.listeners("unhandledRejection") as Function[],
      SIGTERM: process.listeners("SIGTERM") as Function[],
      SIGINT: process.listeners("SIGINT") as Function[],
    };

    stagedDir = mkdtempSync(path.join(REPO_ROOT, ".smoke-stage-"));
    const configDir = path.join(stagedDir, "config");
    mkdirSync(path.join(stagedDir, "public", "admin"), { recursive: true });
    mkdirSync(path.join(stagedDir, "handlers"), { recursive: true });
    mkdirSync(configDir, { recursive: true });

    writeFileSync(path.join(stagedDir, "package.json"), "{}");
    writeFileSync(path.join(stagedDir, "public", "admin", "secret.txt"), "ADMIN-SECRET-FILE");
    writeFileSync(path.join(stagedDir, "public", "admin", "secret.png"), TINY_PNG);
    writeFileSync(path.join(stagedDir, "public", "open.txt"), "PUBLIC-OPEN");
    writeFileSync(
      path.join(stagedDir, "handlers", "ok.mjs"),
      `export function handler(req, res) { res.writeHead(200); res.end("ok"); }\n`,
    );
    writeFileSync(
      path.join(stagedDir, "mw.mjs"),
      `export function proxy(request) {
        return new Response("Denied by middleware", { status: 403 });
      }\n`,
    );
    writeFileSync(
      path.join(configDir, "pool-manifest-main.json"),
      JSON.stringify({
        buildId: "mythos6build",
        poolName: "main",
        outputs: {
          "/ok": { id: "/ok", filePath: "handlers/ok.mjs", pathname: "/ok", type: "PAGES" },
        },
      }),
    );
    writeFileSync(
      path.join(configDir, "routing-manifest.json"),
      JSON.stringify({
        routeGraph: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: true,
          rsc: { header: "rsc", suffix: ".rsc" },
        },
        pathnames: ["/ok"],
        i18n: null,
        buildId: "mythos6build",
        basePath: "",
        middleware: {
          filePath: path.join(stagedDir, "mw.mjs"),
          runtime: "nodejs",
          matchers: [{ regexp: "^\\/admin(?:\\/|$)" }],
        },
        poolAssignments: { "/ok": "main" },
        pprRoutes: {},
        nextVersion: "16.5.0",
      }),
    );
    // Deliberately empty static-assets.json so public files hit the disk fallback path.
    writeFileSync(path.join(configDir, "static-assets.json"), JSON.stringify([]));

    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const freePort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = "mythos6build";
    process.env.PORT = String(freePort);
    process.env.CONFIG_DIR = configDir;
    process.env.TRUST_INTERNAL_HEADERS = "1";
    process.chdir(stagedDir);
    server = await startPoolServer();
    port = freePort;
  }, 60_000);

  afterAll(async () => {
    await server?.close().catch(() => undefined);
    process.chdir(REPO_ROOT);
    rmSync(stagedDir, { recursive: true, force: true });
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    for (const [event, before] of Object.entries(listenersBefore)) {
      for (const l of process.listeners(event as "SIGTERM")) {
        if (!before.includes(l as Function)) process.removeListener(event as "SIGTERM", l as never);
      }
    }
  });

  it("blocks /admin/secret.txt via middleware and 404s case-variant /Admin/secret.txt on Phase 1 and Phase 2", async () => {
    const canonical = await fetch(`http://127.0.0.1:${port}/admin/secret.txt`);
    expect(canonical.status).toBe(403);
    expect(await canonical.text()).not.toContain("ADMIN-SECRET-FILE");

    for (const variant of ["/Admin/secret.txt", "/ADMIN/SECRET.TXT"]) {
      const p1 = await fetch(`http://127.0.0.1:${port}${variant}`);
      expect(p1.status, `Phase 1 ${variant}`).toBe(404);
      expect(await p1.text(), `Phase 1 ${variant}`).not.toContain("ADMIN-SECRET-FILE");

      const p2 = await fetch(`http://127.0.0.1:${port}${variant}`, {
        headers: {
          "x-output-id": variant,
          "x-mw-evaluated": "skip-nomatch",
        },
      });
      expect(p2.status, `Phase 2 ${variant}`).toBe(404);
      expect(await p2.text(), `Phase 2 ${variant}`).not.toContain("ADMIN-SECRET-FILE");
    }

    // `/admin/Secret.txt` still matches `^/admin/` on Phase 1 (403 from middleware), and even
    // if an edge verdict skipped middleware on Phase 2, the startup index refuses the case mismatch.
    const nestedP1 = await fetch(`http://127.0.0.1:${port}/admin/Secret.txt`);
    expect(nestedP1.status).toBe(403);
    const nestedP2 = await fetch(`http://127.0.0.1:${port}/admin/Secret.txt`, {
      headers: {
        "x-output-id": "/admin/Secret.txt",
        "x-mw-evaluated": "skip-nomatch",
      },
    });
    expect(nestedP2.status).toBe(404);
    expect(await nestedP2.text()).not.toContain("ADMIN-SECRET-FILE");

    // Canonical uncovered file still serves normally; wrong-case variant 404s.
    const open = await fetch(`http://127.0.0.1:${port}/open.txt`);
    expect(open.status).toBe(200);
    expect(await open.text()).toBe("PUBLIC-OPEN");
    const wrongCaseOpen = await fetch(`http://127.0.0.1:${port}/OPEN.TXT`);
    expect(wrongCaseOpen.status).toBe(404);
  });

  it("never serves case-variant public/admin/secret.png via /_next/image", async () => {
    const canonicalImg = await fetch(
      `http://127.0.0.1:${port}/_next/image?url=/admin/secret.png&w=640&q=75`,
    );
    expect(canonicalImg.status).toBe(400);

    const variantImg = await fetch(
      `http://127.0.0.1:${port}/_next/image?url=/Admin/secret.png&w=640&q=75`,
    );
    expect(variantImg.status).toBe(400);
    expect(variantImg.headers.get("content-type")).toBeNull();
  });
});

describe("C7: i18n + basePath public-file lookup parity with next start", () => {
  let stagedDir: string;
  let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;
  let port: number;
  const envKeys = ["POOL_NAME", "NEXT_BUILD_ID", "PORT", "CONFIG_DIR"];
  let savedEnv: Record<string, string | undefined>;
  let listenersBefore: Record<string, Function[]>;

  beforeAll(async () => {
    savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    listenersBefore = {
      uncaughtException: process.listeners("uncaughtException") as Function[],
      unhandledRejection: process.listeners("unhandledRejection") as Function[],
      SIGTERM: process.listeners("SIGTERM") as Function[],
      SIGINT: process.listeners("SIGINT") as Function[],
    };

    stagedDir = mkdtempSync(path.join(REPO_ROOT, ".smoke-stage-"));
    const configDir = path.join(stagedDir, "config");
    mkdirSync(path.join(stagedDir, "public", "files", "texts"), { recursive: true });
    mkdirSync(path.join(stagedDir, "handlers"), { recursive: true });
    mkdirSync(configDir, { recursive: true });

    writeFileSync(path.join(stagedDir, "package.json"), "{}");
    writeFileSync(path.join(stagedDir, "public", "file.txt"), "hello from file.txt");
    writeFileSync(
      path.join(stagedDir, "public", "files", "texts", "doc.txt"),
      "hello from doc.txt",
    );
    writeFileSync(
      path.join(stagedDir, "handlers", "api-hello.mjs"),
      `export function handler(req, res) { res.writeHead(200); res.end("hello from api"); }\n`,
    );
    writeFileSync(
      path.join(configDir, "pool-manifest-main.json"),
      JSON.stringify({
        buildId: "c7build",
        poolName: "main",
        outputs: {
          "/basepath/api/hello": {
            id: "/basepath/api/hello",
            filePath: "handlers/api-hello.mjs",
            pathname: "/basepath/api/hello",
            type: "PAGES_API",
          },
        },
      }),
    );
    writeFileSync(
      path.join(configDir, "routing-manifest.json"),
      JSON.stringify({
        routeGraph: {
          beforeMiddleware: [],
          // Matches Next 16.5's compiled beforeFiles rewrite for
          // test/e2e/i18n-ignore-rewrite-source-locale/rewrites-with-basepath.test.ts:
          // `{ source: '/:locale/rewrite-files/:path*', destination: '/:path*', locale: false }`
          beforeFiles: [
            {
              source: "/basepath/:locale/rewrite-files/:path*",
              sourceRegex:
                "^\\/basepath(?:\\/([^\\/]+?))\\/rewrite-files(?:\\/((?:[^\\/]+?)(?:\\/(?:[^\\/]+?))*))?(?:\\/)?$",
              destination: "/basepath/$2",
            },
          ],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: true,
          rsc: { header: "rsc", suffix: ".rsc" },
        },
        pathnames: ["/basepath/api/hello"],
        i18n: {
          locales: ["en", "sv", "nl"],
          defaultLocale: "en",
          domains: [{ domain: "example.nl", defaultLocale: "nl" }],
        },
        buildId: "c7build",
        basePath: "/basepath",
        middleware: null,
        poolAssignments: { "/basepath/api/hello": "main" },
        pprRoutes: {},
        nextVersion: "16.5.0",
      }),
    );
    writeFileSync(path.join(configDir, "static-assets.json"), JSON.stringify([]));

    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = "c7build";
    process.env.PORT = "0";
    process.env.CONFIG_DIR = configDir;
    process.chdir(stagedDir);
    server = await startPoolServer();
    port = (server.server.address() as AddressInfo).port;
  }, 60_000);

  afterAll(async () => {
    await server?.close().catch(() => undefined);
    process.chdir(REPO_ROOT);
    rmSync(stagedDir, { recursive: true, force: true });
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    for (const [event, before] of Object.entries(listenersBefore)) {
      for (const l of process.listeners(event as "SIGTERM")) {
        if (!before.includes(l as Function)) process.removeListener(event as "SIGTERM", l as never);
      }
    }
  });

  it("serves public files under basePath and default locales, and 404s non-default locales or missing basePath", async () => {
    for (const okPath of [
      "/basepath/file.txt",
      "/basepath/file.txt/",
      "/basepath/en/file.txt",
      "/basepath/en/file.txt/",
      "/basepath/EN/file.txt",
      "/basepath/nl/file.txt",
    ]) {
      const res = await fetch(`http://127.0.0.1:${port}${okPath}`);
      expect(res.status, okPath).toBe(200);
      expect(await res.text(), okPath).toBe("hello from file.txt");
    }

    const nestedDefault = await fetch(`http://127.0.0.1:${port}/basepath/en/files/texts/doc.txt`);
    expect(nestedDefault.status).toBe(200);
    expect(await nestedDefault.text()).toBe("hello from doc.txt");

    // Non-default locale ("sv"), missing basePath, and wrong filename casing all 404.
    for (const badPath of [
      "/basepath/sv/file.txt",
      "/basepath/sv/file.txt/",
      "/basepath/sv/files/texts/doc.txt",
      "/file.txt",
      "/en/file.txt",
      "/basepath/FILE.TXT",
      "/basepath/en/FILE.TXT",
    ]) {
      const res = await fetch(`http://127.0.0.1:${port}${badPath}`);
      expect(res.status, badPath).toBe(404);
    }
  });

  it("resolves beforeFiles rewrites to public/ files under basePath across all locales", async () => {
    for (const locale of ["", "/en", "/sv", "/nl"]) {
      const res = await fetch(`http://127.0.0.1:${port}/basepath${locale}/rewrite-files/file.txt`);
      expect(res.status, locale || "(default)").toBe(200);
      expect(await res.text(), locale || "(default)").toBe("hello from file.txt");
    }
  });
});

for (const basePath of ["", "/basepath"]) {
  describe(`N1: i18n public file wins over catch-all page and fallback rewrite (basePath=${basePath || "''"})`, () => {
    let stagedDir: string;
    let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;
    let port: number;
    const envKeys = ["POOL_NAME", "NEXT_BUILD_ID", "PORT", "CONFIG_DIR"];
    let savedEnv: Record<string, string | undefined>;
    let listenersBefore: Record<string, Function[]>;

    beforeAll(async () => {
      savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
      listenersBefore = {
        uncaughtException: process.listeners("uncaughtException") as Function[],
        unhandledRejection: process.listeners("unhandledRejection") as Function[],
        SIGTERM: process.listeners("SIGTERM") as Function[],
        SIGINT: process.listeners("SIGINT") as Function[],
      };

      stagedDir = mkdtempSync(path.join(REPO_ROOT, ".smoke-i18n-catchall-"));
      const configDir = path.join(stagedDir, "config");
      mkdirSync(path.join(stagedDir, "public"), { recursive: true });
      mkdirSync(path.join(stagedDir, "handlers"), { recursive: true });
      mkdirSync(configDir, { recursive: true });

      writeFileSync(path.join(stagedDir, "package.json"), "{}");
      writeFileSync(path.join(stagedDir, "public", "file.txt"), "PUBLIC-FILE");
      writeFileSync(
        path.join(stagedDir, "handlers", "catchall.mjs"),
        `export function handler(req, res) { res.writeHead(200, {"content-type":"text/plain"}); res.end("CATCHALL-PAGE"); }\n`,
      );
      writeFileSync(
        path.join(stagedDir, "handlers", "fallback.mjs"),
        `export function handler(req, res) { res.writeHead(200, {"content-type":"text/plain"}); res.end("FALLBACK-REWRITE"); }\n`,
      );

      const bp = basePath.replace(/\//g, "\\/");
      const pages = ["en", "sv", "nl"].map((l) => `${basePath}/${l}/[...slug]`);
      const fallbackPath = `${basePath}/fallback-hit`;
      const outputs: Record<string, unknown> = Object.fromEntries(
        pages.map((p) => [
          p,
          { id: p, filePath: "handlers/catchall.mjs", pathname: p, type: "PAGES" },
        ]),
      );
      outputs[fallbackPath] = {
        id: fallbackPath,
        filePath: "handlers/fallback.mjs",
        pathname: fallbackPath,
        type: "PAGES",
      };

      writeFileSync(
        path.join(configDir, "pool-manifest-main.json"),
        JSON.stringify({ buildId: "i18nca1", poolName: "main", outputs }),
      );
      writeFileSync(
        path.join(configDir, "routing-manifest.json"),
        JSON.stringify({
          routeGraph: {
            beforeMiddleware: [],
            beforeFiles: [],
            afterFiles: [],
            onMatch: [],
            dynamicRoutes: [
              {
                source: `${basePath}/:nextLocale/[...slug]`,
                sourceRegex: `^${bp}[/]?(?<nextLocale>[^/]{1,})/(?<nxtPslug>.+?)(?:/)?$`,
                destination: `${basePath}/$nextLocale/[...slug]?nxtPslug=$nxtPslug`,
              },
            ],
            fallback: [
              {
                source: `${basePath}/:path*`,
                sourceRegex: `^${bp}(?:/(.*))?$`,
                destination: fallbackPath,
              },
            ],
            shouldNormalizeNextData: true,
            rsc: { header: "rsc", suffix: ".rsc" },
          },
          // Production shape: unprefixed public entry (as older manifests had) + page outputs
          pathnames: [...pages, fallbackPath, "/file.txt"].sort(),
          i18n: {
            locales: ["en", "sv", "nl"],
            defaultLocale: "en",
            domains: [{ domain: "example.nl", defaultLocale: "nl" }],
          },
          buildId: "i18nca1",
          basePath,
          middleware: null,
          poolAssignments: {
            ...Object.fromEntries(pages.map((p) => [p, "main"])),
            [fallbackPath]: "main",
          },
          pprRoutes: {},
          nextVersion: "16.5.0",
        }),
      );
      // Production shape: emit/static-assets.ts keys public files unprefixed
      writeFileSync(
        path.join(configDir, "static-assets.json"),
        JSON.stringify([
          {
            pathname: "/file.txt",
            filePath: "public/file.txt",
            cacheControl: "public, max-age=0, must-revalidate",
          },
        ]),
      );

      process.env.POOL_NAME = "main";
      process.env.NEXT_BUILD_ID = "i18nca1";
      process.env.PORT = "0";
      process.env.CONFIG_DIR = configDir;
      process.chdir(stagedDir);
      server = await startPoolServer();
      port = (server.server.address() as AddressInfo).port;
    }, 60_000);

    afterAll(async () => {
      await server?.close().catch(() => undefined);
      process.chdir(REPO_ROOT);
      rmSync(stagedDir, { recursive: true, force: true });
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      for (const [event, before] of Object.entries(listenersBefore)) {
        for (const l of process.listeners(event as "SIGTERM")) {
          if (!before.includes(l as Function))
            process.removeListener(event as "SIGTERM", l as never);
        }
      }
    });

    it("serves public/file.txt for default and domain-default locales while non-default hits [...slug]", async () => {
      for (const p of ["/file.txt", "/en/file.txt", "/nl/file.txt"]) {
        const res = await fetch(`http://127.0.0.1:${port}${basePath}${p}`, { redirect: "manual" });
        expect(res.status, `${basePath}${p}`).toBe(200);
        expect(await res.text(), `${basePath}${p}`).toBe("PUBLIC-FILE");
      }

      const nonDefault = await fetch(`http://127.0.0.1:${port}${basePath}/sv/file.txt`, {
        redirect: "manual",
      });
      expect(nonDefault.status).toBe(200);
      expect(await nonDefault.text()).toBe("CATCHALL-PAGE");
    });
  });
}

describe("N1 (fallback rewrite without catch-all): i18n public file is not hijacked by fallback rewrite", () => {
  let stagedDir: string;
  let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;
  let port: number;
  const envKeys = ["POOL_NAME", "NEXT_BUILD_ID", "PORT", "CONFIG_DIR"];
  let savedEnv: Record<string, string | undefined>;
  let listenersBefore: Record<string, Function[]>;

  beforeAll(async () => {
    savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    listenersBefore = {
      uncaughtException: process.listeners("uncaughtException") as Function[],
      unhandledRejection: process.listeners("unhandledRejection") as Function[],
      SIGTERM: process.listeners("SIGTERM") as Function[],
      SIGINT: process.listeners("SIGINT") as Function[],
    };

    stagedDir = mkdtempSync(path.join(REPO_ROOT, ".smoke-i18n-fallback-"));
    const configDir = path.join(stagedDir, "config");
    mkdirSync(path.join(stagedDir, "public"), { recursive: true });
    mkdirSync(path.join(stagedDir, "handlers"), { recursive: true });
    mkdirSync(configDir, { recursive: true });

    writeFileSync(path.join(stagedDir, "package.json"), "{}");
    writeFileSync(path.join(stagedDir, "public", "file.txt"), "PUBLIC-FILE");
    writeFileSync(
      path.join(stagedDir, "handlers", "fallback.mjs"),
      `export function handler(req, res) { res.writeHead(200, {"content-type":"text/plain"}); res.end("FALLBACK-HIT"); }\n`,
    );
    writeFileSync(
      path.join(configDir, "pool-manifest-main.json"),
      JSON.stringify({
        buildId: "i18nfb1",
        poolName: "main",
        outputs: {
          "/fallback-hit": {
            id: "/fallback-hit",
            filePath: "handlers/fallback.mjs",
            pathname: "/fallback-hit",
            type: "PAGES",
          },
        },
      }),
    );
    writeFileSync(
      path.join(configDir, "routing-manifest.json"),
      JSON.stringify({
        routeGraph: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [
            {
              source: "/:path*",
              sourceRegex: "^(?:/(.*))?$",
              destination: "/fallback-hit",
            },
          ],
          shouldNormalizeNextData: true,
          rsc: { header: "rsc", suffix: ".rsc" },
        },
        pathnames: ["/fallback-hit", "/file.txt"],
        i18n: {
          locales: ["en", "sv", "nl"],
          defaultLocale: "en",
          domains: [{ domain: "example.nl", defaultLocale: "nl" }],
        },
        buildId: "i18nfb1",
        basePath: "",
        middleware: null,
        poolAssignments: { "/fallback-hit": "main" },
        pprRoutes: {},
        nextVersion: "16.5.0",
      }),
    );

    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = "i18nfb1";
    process.env.PORT = "0";
    process.env.CONFIG_DIR = configDir;
    process.chdir(stagedDir);
    server = await startPoolServer();
    port = (server.server.address() as AddressInfo).port;
  }, 60_000);

  afterAll(async () => {
    await server?.close().catch(() => undefined);
    process.chdir(REPO_ROOT);
    rmSync(stagedDir, { recursive: true, force: true });
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    for (const [event, before] of Object.entries(listenersBefore)) {
      for (const l of process.listeners(event as "SIGTERM")) {
        if (!before.includes(l as Function)) process.removeListener(event as "SIGTERM", l as never);
      }
    }
  });

  it("serves public/file.txt for default and domain-default locales while non-default hits the fallback rewrite", async () => {
    for (const p of ["/file.txt", "/en/file.txt", "/nl/file.txt"]) {
      const res = await fetch(`http://127.0.0.1:${port}${p}`, { redirect: "manual" });
      expect(res.status, p).toBe(200);
      expect(await res.text(), p).toBe("PUBLIC-FILE");
    }
    const nonDefault = await fetch(`http://127.0.0.1:${port}/sv/file.txt`, { redirect: "manual" });
    expect(nonDefault.status).toBe(200);
    expect(await nonDefault.text()).toBe("FALLBACK-HIT");
  });
});

describe("N5: basePath app rejects unprefixed public files outside basePath even with unprefixed static-assets.json", () => {
  let stagedDir: string;
  let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;
  let port: number;
  const envKeys = ["POOL_NAME", "NEXT_BUILD_ID", "PORT", "CONFIG_DIR"];
  let savedEnv: Record<string, string | undefined>;
  let listenersBefore: Record<string, Function[]>;

  beforeAll(async () => {
    savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    listenersBefore = {
      uncaughtException: process.listeners("uncaughtException") as Function[],
      unhandledRejection: process.listeners("unhandledRejection") as Function[],
      SIGTERM: process.listeners("SIGTERM") as Function[],
      SIGINT: process.listeners("SIGINT") as Function[],
    };

    stagedDir = mkdtempSync(path.join(REPO_ROOT, ".smoke-bp-outside-"));
    const configDir = path.join(stagedDir, "config");
    mkdirSync(path.join(stagedDir, "public"), { recursive: true });
    mkdirSync(path.join(stagedDir, "handlers"), { recursive: true });
    mkdirSync(configDir, { recursive: true });

    writeFileSync(path.join(stagedDir, "package.json"), "{}");
    writeFileSync(path.join(stagedDir, "public", "file.txt"), "PUBLIC-FILE");
    writeFileSync(path.join(stagedDir, "public", "noext"), "NOEXT-FILE");
    writeFileSync(
      path.join(stagedDir, "handlers", "ok.mjs"),
      `export function handler(req, res) { res.writeHead(200); res.end("ok"); }\n`,
    );
    writeFileSync(
      path.join(configDir, "pool-manifest-main.json"),
      JSON.stringify({
        buildId: "bpout1",
        poolName: "main",
        outputs: {
          "/basepath/ok": {
            id: "/basepath/ok",
            filePath: "handlers/ok.mjs",
            pathname: "/basepath/ok",
            type: "PAGES",
          },
        },
      }),
    );
    // Production shape with legacy unprefixed pathnames + unprefixed static-assets.json
    writeFileSync(
      path.join(configDir, "routing-manifest.json"),
      JSON.stringify({
        routeGraph: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: true,
          rsc: { header: "rsc", suffix: ".rsc" },
        },
        pathnames: ["/basepath/ok", "/file.txt", "/noext"],
        i18n: null,
        buildId: "bpout1",
        basePath: "/basepath",
        middleware: null,
        poolAssignments: { "/basepath/ok": "main" },
        pprRoutes: {},
        nextVersion: "16.5.0",
      }),
    );
    writeFileSync(
      path.join(configDir, "static-assets.json"),
      JSON.stringify([
        {
          pathname: "/file.txt",
          filePath: "public/file.txt",
          cacheControl: "public, max-age=0, must-revalidate",
        },
        {
          pathname: "/noext",
          filePath: "public/noext",
          cacheControl: "public, max-age=0, must-revalidate",
        },
      ]),
    );

    process.env.POOL_NAME = "main";
    process.env.NEXT_BUILD_ID = "bpout1";
    process.env.PORT = "0";
    process.env.CONFIG_DIR = configDir;
    process.chdir(stagedDir);
    server = await startPoolServer();
    port = (server.server.address() as AddressInfo).port;
  }, 60_000);

  afterAll(async () => {
    await server?.close().catch(() => undefined);
    process.chdir(REPO_ROOT);
    rmSync(stagedDir, { recursive: true, force: true });
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    for (const [event, before] of Object.entries(listenersBefore)) {
      for (const l of process.listeners(event as "SIGTERM")) {
        if (!before.includes(l as Function)) process.removeListener(event as "SIGTERM", l as never);
      }
    }
  });

  it("404s outside basePath and serves inside basePath (including trailing-slash variants)", async () => {
    for (const outside of ["/file.txt", "/noext"]) {
      const res = await fetch(`http://127.0.0.1:${port}${outside}`, { redirect: "manual" });
      expect(res.status, outside).toBe(404);
    }
    for (const [inside, expected] of [
      ["/basepath/file.txt", "PUBLIC-FILE"],
      ["/basepath/file.txt/", "PUBLIC-FILE"],
      ["/basepath/noext", "NOEXT-FILE"],
      ["/basepath/noext/", "NOEXT-FILE"],
    ] as const) {
      const res = await fetch(`http://127.0.0.1:${port}${inside}`, { redirect: "manual" });
      expect(res.status, inside).toBe(200);
      expect(await res.text(), inside).toBe(expected);
    }
  });
});
