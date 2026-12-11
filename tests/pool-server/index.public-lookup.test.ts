// tests/pool-server/index.public-lookup.test.ts
// Case-insensitive FS middleware bypass and (Next 16.5 basePath + i18n
// default-locale public-file lookup parity).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  buildPublicRoutingPathnames,
  buildStartupFileIndex,
  extractDefaultLocales,
  resolvePublicFileEntry,
} from "../../src/pool-server/static-file-index.js";

import type { RoutingManifest } from "../../src/types.js";

type PublicRoutingFixture = Pick<RoutingManifest, "pathnames" | "poolAssignments" | "buildId"> &
  Partial<Omit<RoutingManifest, "routeGraph">> & {
    routeGraph?: Partial<RoutingManifest["routeGraph"]>;
  };

function writeRoutingManifest(
  configDir: string,
  { routeGraph, ...overrides }: PublicRoutingFixture,
) {
  const manifest: RoutingManifest = {
    routeGraph: {
      beforeMiddleware: [],
      beforeFiles: [],
      afterFiles: [],
      dynamicRoutes: [],
      onMatch: [],
      fallback: [],
      shouldNormalizeNextData: true,
      rsc: { header: "rsc", suffix: ".rsc" },
      ...routeGraph,
    },
    i18n: null,
    basePath: "",
    middleware: null,
    pprRoutes: {},
    nextVersion: "16.5.0",
    ...overrides,
  };
  writeFileSync(path.join(configDir, "routing-manifest.json"), JSON.stringify(manifest));
}

const REPO_ROOT = process.cwd();

delete process.env.VALKEY_URL;
delete process.env.NEXT_ENABLE_ADAPTER;
process.env.NEXT_UNHANDLED_REJECTION_FILTER = "silent";

const { startPoolServer } = await import("../../src/pool-server/index.js");

function usePoolFixture(
  buildId: string,
  writeFixture: (stagedDir: string, configDir: string) => void,
  { trustInternalHeaders = false } = {},
) {
  const events = ["uncaughtException", "unhandledRejection", "SIGTERM", "SIGINT"] as const;
  const env = {
    POOL_NAME: "main",
    NEXT_BUILD_ID: buildId,
    PORT: "0",
    TRUST_INTERNAL_HEADERS: trustInternalHeaders ? "1" : undefined,
  };
  let dir: string;
  let restore = () => {};
  let server: Awaited<ReturnType<typeof startPoolServer>> | undefined;

  beforeAll(async () => {
    const listeners = events.map((event) => ({ event, before: process.listeners(event) }));
    dir = mkdtempSync(path.join(REPO_ROOT, ".smoke-stage-"));
    const configDir = path.join(dir, "config");
    for (const subdir of ["config", "handlers", "public"]) {
      mkdirSync(path.join(dir, subdir));
    }
    writeFileSync(path.join(dir, "package.json"), "{}");
    writeFixture(dir, configDir);

    const previousEnv = Object.entries({ ...env, CONFIG_DIR: configDir }).map(([key, value]) => {
      const previous = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
      return [key, previous] as const;
    });
    restore = () => {
      process.chdir(REPO_ROOT);
      for (const [key, previous] of previousEnv) {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
      for (const { event, before } of listeners) {
        for (const listener of process.listeners(event)) {
          if (!before.includes(listener)) process.removeListener(event, listener);
        }
      }
    };
    process.chdir(dir);
    server = await startPoolServer();
  }, 60_000);

  afterAll(async () => {
    try {
      await server?.close();
    } finally {
      restore();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  return () => `http://127.0.0.1:${(server!.server.address() as AddressInfo).port}`;
}

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("resolvePublicFileEntry unit contract", () => {
  let rootDir: string;

  beforeAll(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "public-lookup-unit-"));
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

  it("matches an encoded filename and rejects malformed escapes", () => {
    const index = buildStartupFileIndex(rootDir);
    const opts = { basePath: "/basepath", defaultLocales: ["en", "nl"] };

    expect(resolvePublicFileEntry(index, "/basepath/hello%20world.txt", opts)?.pathname).toBe(
      "/hello world.txt",
    );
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
  const baseUrl = usePoolFixture(
    "mythos6build",
    (stagedDir, configDir) => {
      mkdirSync(path.join(stagedDir, "public", "admin"));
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
      writeRoutingManifest(configDir, {
        pathnames: ["/ok"],
        buildId: "mythos6build",
        middleware: {
          filePath: path.join(stagedDir, "mw.mjs"),
          runtime: "nodejs",
          matchers: [{ regexp: "^\\/admin(?:\\/|$)" }],
        },
        poolAssignments: { "/ok": "main" },
      });
      // Deliberately empty static-assets.json so public files hit the disk fallback path.
      writeFileSync(path.join(configDir, "static-assets.json"), JSON.stringify([]));
    },
    { trustInternalHeaders: true },
  );

  it("blocks /admin/secret.txt via middleware and 404s case-variant /Admin/secret.txt on Phase 1 and Phase 2", async () => {
    const canonical = await fetch(`${baseUrl()}/admin/secret.txt`);
    expect(canonical.status).toBe(403);
    expect(await canonical.text()).not.toContain("ADMIN-SECRET-FILE");

    for (const variant of ["/Admin/secret.txt", "/ADMIN/SECRET.TXT"]) {
      const p1 = await fetch(`${baseUrl()}${variant}`);
      expect(p1.status, `Phase 1 ${variant}`).toBe(404);
      expect(await p1.text(), `Phase 1 ${variant}`).not.toContain("ADMIN-SECRET-FILE");

      const p2 = await fetch(`${baseUrl()}${variant}`, {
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
    const nestedP1 = await fetch(`${baseUrl()}/admin/Secret.txt`);
    expect(nestedP1.status).toBe(403);
    const nestedP2 = await fetch(`${baseUrl()}/admin/Secret.txt`, {
      headers: {
        "x-output-id": "/admin/Secret.txt",
        "x-mw-evaluated": "skip-nomatch",
      },
    });
    expect(nestedP2.status).toBe(404);
    expect(await nestedP2.text()).not.toContain("ADMIN-SECRET-FILE");

    // Canonical uncovered file still serves normally; wrong-case variant 404s.
    const open = await fetch(`${baseUrl()}/open.txt`);
    expect(open.status).toBe(200);
    expect(await open.text()).toBe("PUBLIC-OPEN");
    const wrongCaseOpen = await fetch(`${baseUrl()}/OPEN.TXT`);
    expect(wrongCaseOpen.status).toBe(404);
  });

  it("never serves case-variant public/admin/secret.png via /_next/image", async () => {
    const canonicalImg = await fetch(`${baseUrl()}/_next/image?url=/admin/secret.png&w=640&q=75`);
    expect(canonicalImg.status).toBe(400);

    const variantImg = await fetch(`${baseUrl()}/_next/image?url=/Admin/secret.png&w=640&q=75`);
    expect(variantImg.status).toBe(400);
    expect(variantImg.headers.get("content-type")).toBeNull();
  });
});

describe("C7: i18n + basePath public-file lookup parity with next start", () => {
  const baseUrl = usePoolFixture("c7build", (stagedDir, configDir) => {
    mkdirSync(path.join(stagedDir, "public", "files", "texts"), { recursive: true });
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
    writeRoutingManifest(configDir, {
      routeGraph: {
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
      },
      pathnames: ["/basepath/api/hello"],
      i18n: {
        locales: ["en", "sv", "nl"],
        defaultLocale: "en",
        domains: [{ domain: "example.nl", defaultLocale: "nl" }],
      },
      buildId: "c7build",
      basePath: "/basepath",
      poolAssignments: { "/basepath/api/hello": "main" },
    });
    writeFileSync(path.join(configDir, "static-assets.json"), JSON.stringify([]));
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
      const res = await fetch(`${baseUrl()}${okPath}`);
      expect(res.status, okPath).toBe(200);
      expect(await res.text(), okPath).toBe("hello from file.txt");
    }

    const nestedDefault = await fetch(`${baseUrl()}/basepath/en/files/texts/doc.txt`);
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
      const res = await fetch(`${baseUrl()}${badPath}`);
      expect(res.status, badPath).toBe(404);
    }
  });

  it("resolves beforeFiles rewrites to public/ files under basePath across all locales", async () => {
    for (const locale of ["", "/en", "/sv", "/nl"]) {
      const res = await fetch(`${baseUrl()}/basepath${locale}/rewrite-files/file.txt`);
      expect(res.status, locale || "(default)").toBe(200);
      expect(await res.text(), locale || "(default)").toBe("hello from file.txt");
    }
  });
});

for (const basePath of ["", "/basepath"]) {
  describe(`N1: i18n public file wins over catch-all page and fallback rewrite (basePath=${basePath || "''"})`, () => {
    const baseUrl = usePoolFixture("i18nca1", (stagedDir, configDir) => {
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
      writeRoutingManifest(configDir, {
        routeGraph: {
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
        poolAssignments: {
          ...Object.fromEntries(pages.map((p) => [p, "main"])),
          [fallbackPath]: "main",
        },
      });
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
    });

    it("serves public/file.txt for default and domain-default locales while non-default hits [...slug]", async () => {
      for (const p of ["/file.txt", "/en/file.txt", "/nl/file.txt"]) {
        const res = await fetch(`${baseUrl()}${basePath}${p}`, { redirect: "manual" });
        expect(res.status, `${basePath}${p}`).toBe(200);
        expect(await res.text(), `${basePath}${p}`).toBe("PUBLIC-FILE");
      }

      const nonDefault = await fetch(`${baseUrl()}${basePath}/sv/file.txt`, {
        redirect: "manual",
      });
      expect(nonDefault.status).toBe(200);
      expect(await nonDefault.text()).toBe("CATCHALL-PAGE");
    });
  });
}

describe("N1 (fallback rewrite without catch-all): i18n public file is not hijacked by fallback rewrite", () => {
  const baseUrl = usePoolFixture("i18nfb1", (stagedDir, configDir) => {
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
    writeRoutingManifest(configDir, {
      routeGraph: {
        fallback: [
          {
            source: "/:path*",
            sourceRegex: "^(?:/(.*))?$",
            destination: "/fallback-hit",
          },
        ],
      },
      pathnames: ["/fallback-hit", "/file.txt"],
      i18n: {
        locales: ["en", "sv", "nl"],
        defaultLocale: "en",
        domains: [{ domain: "example.nl", defaultLocale: "nl" }],
      },
      buildId: "i18nfb1",
      poolAssignments: { "/fallback-hit": "main" },
    });
  });

  it("serves public/file.txt for default and domain-default locales while non-default hits the fallback rewrite", async () => {
    for (const p of ["/file.txt", "/en/file.txt", "/nl/file.txt"]) {
      const res = await fetch(`${baseUrl()}${p}`, { redirect: "manual" });
      expect(res.status, p).toBe(200);
      expect(await res.text(), p).toBe("PUBLIC-FILE");
    }
    const nonDefault = await fetch(`${baseUrl()}/sv/file.txt`, { redirect: "manual" });
    expect(nonDefault.status).toBe(200);
    expect(await nonDefault.text()).toBe("FALLBACK-HIT");
  });
});

describe("N5: basePath app rejects unprefixed public files outside basePath even with unprefixed static-assets.json", () => {
  const baseUrl = usePoolFixture("bpout1", (stagedDir, configDir) => {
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
    writeRoutingManifest(configDir, {
      pathnames: ["/basepath/ok", "/file.txt", "/noext"],
      buildId: "bpout1",
      basePath: "/basepath",
      poolAssignments: { "/basepath/ok": "main" },
    });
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
  });

  it("404s outside basePath and serves inside basePath (including trailing-slash variants)", async () => {
    for (const outside of ["/file.txt", "/noext"]) {
      const res = await fetch(`${baseUrl()}${outside}`, { redirect: "manual" });
      expect(res.status, outside).toBe(404);
    }
    for (const [inside, expected] of [
      ["/basepath/file.txt", "PUBLIC-FILE"],
      ["/basepath/file.txt/", "PUBLIC-FILE"],
      ["/basepath/noext", "NOEXT-FILE"],
      ["/basepath/noext/", "NOEXT-FILE"],
    ] as const) {
      const res = await fetch(`${baseUrl()}${inside}`, { redirect: "manual" });
      expect(res.status, inside).toBe(200);
      expect(await res.text(), inside).toBe(expected);
    }
  });
});
