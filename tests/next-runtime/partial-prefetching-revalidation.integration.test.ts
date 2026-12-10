// Real-Next + real-Valkey/Redis regression for `cacheComponents: true` + `partialPrefetching: true`
// routes whose dynamic layout awaits `params` outside `<Suspense>` (blocking `fallback: null`
// template shell + `"use cache"` component in root layout).
//
// Builds a minimal real Next.js 16.5 app with the compiled adapter (`dist/index.js`), runs the
// staged `pool-server.cjs` against a private-port `redis-server`/`valkey-server`, and asserts:
//   - blocking template `.html`/`.meta` are staged into the pool context;
//   - hard tag invalidation (`revalidateTag('nav', { expire: 0 })`) and root layout invalidation
//     (`revalidatePath('/', 'layout')`) return 200 with a FRESH `nav-<ts>` value on the VERY FIRST
//     response (never 500 `NEXT_STATIC_GEN_BAILOUT` and never replaying stale build-time RDC data);
//   - concrete path invalidation (`revalidatePath('/en/load')`) and soft tag invalidation
//     (`revalidateTag('nav', 'max')`) return 200 with zero bailout errors.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const adapterDistEntry = path.join(repoRoot, "dist/index.js");
const nextBin = path.join(repoRoot, "node_modules/.bin/next");

function findBinary(names: string[]): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

const redisBinary = findBinary(["valkey-server", "redis-server"]);
const canRun =
  existsSync(adapterDistEntry) &&
  existsSync(nextBin) &&
  existsSync(path.join(repoRoot, "node_modules/react")) &&
  Boolean(redisBinary);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address();
      probe.close(() => {
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("failed to allocate port"));
      });
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function commonAncestorDir(a: string, b: string): string {
  const partsA = path.resolve(a).split(path.sep);
  const partsB = path.resolve(b).split(path.sep);
  const common: string[] = [];
  for (let i = 0; i < Math.min(partsA.length, partsB.length); i++) {
    if (partsA[i] !== partsB[i]) break;
    common.push(partsA[i]!);
  }
  return common.length > 1 ? common.join(path.sep) : path.sep;
}

function findStagedTemplateFiles(stagedDir: string): string[] {
  const routeCacheAppPage = path.join(stagedDir, ".next/server/route-cache/APP_PAGE");
  if (!existsSync(routeCacheAppPage)) return [];
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(path.relative(routeCacheAppPage, full));
    }
  };
  walk(routeCacheAppPage);
  return found.sort();
}

describe.skipIf(!canRun)(
  "partialPrefetching blocking template + hard/layout revalidation (real Next + Redis)",
  () => {
    let appDir: string;
    let failFlagPath = "";
    let redisProc: ChildProcess | undefined;
    let poolProc: ChildProcess | undefined;
    let poolPort = 0;
    let stagedDir = "";
    const poolLogs: string[] = [];

    beforeAll(async () => {
      appDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-dynbail-"));
      failFlagPath = path.join(appDir, "force-layout-fail.flag");
      const redisPort = await freePort();
      poolPort = await freePort();
      const valkeyUrl = `redis://127.0.0.1:${redisPort}`;

      const writeAppFile = (rel: string, content: string): void => {
        const abs = path.join(appDir, rel);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, content);
      };

      writeAppFile(
        "package.json",
        JSON.stringify({
          name: "dynbail-repro-integration",
          private: true,
          type: "module",
          dependencies: { next: "16.5.0", react: "19.2.7", "react-dom": "19.2.7" },
        }),
      );
      const realNodeModules = realpathSync(path.join(repoRoot, "node_modules"));
      // Create a real `node_modules` directory (and real `@scope` dirs) with per-package symlinks
      // so `stageFile` never dereferences the entire repo `node_modules` (which contains host
      // dev binaries like buf/esbuild/oxlint) when tracing individual runtime files.
      const appNodeModules = path.join(appDir, "node_modules");
      mkdirSync(appNodeModules, { recursive: true });
      for (const entry of readdirSync(realNodeModules, { withFileTypes: true })) {
        if (entry.name === ".bin") {
          symlinkSync(path.join(realNodeModules, ".bin"), path.join(appNodeModules, ".bin"));
        } else if (entry.name.startsWith("@")) {
          const scopeSrc = path.join(realNodeModules, entry.name);
          const scopeDst = path.join(appNodeModules, entry.name);
          mkdirSync(scopeDst, { recursive: true });
          for (const sub of readdirSync(scopeSrc)) {
            symlinkSync(path.join(scopeSrc, sub), path.join(scopeDst, sub));
          }
        } else {
          symlinkSync(
            path.join(realNodeModules, entry.name),
            path.join(appNodeModules, entry.name),
          );
        }
      }
      const turbopackRoot = commonAncestorDir(realpathSync(appDir), realNodeModules);

      writeAppFile(
        "next.config.mjs",
        `export default {\n` +
          `  adapterPath: ${JSON.stringify(adapterDistEntry)},\n` +
          `  cacheComponents: true,\n` +
          `  partialPrefetching: true,\n` +
          `  turbopack: { root: ${JSON.stringify(turbopackRoot)} },\n` +
          `};\n`,
      );
      writeAppFile(
        "adapter.config.mjs",
        `import {\n` +
          `  createK8sAdapter,\n` +
          `  defineTarget,\n` +
          `  kubernetesCluster,\n` +
          `  manualExposure,\n` +
          `  portableRouting,\n` +
          `} from ${JSON.stringify(adapterDistEntry)};\n` +
          `export default createK8sAdapter({\n` +
          `  defaultPool: "ssr",\n` +
          `  pools: { ssr: { routes: ["/**"] } },\n` +
          `  cache: { enabled: true, provider: "valkey", url: ${JSON.stringify(valkeyUrl)} },\n` +
          `  target: defineTarget({\n` +
          `    cluster: kubernetesCluster({\n` +
          `      access: { kind: "kubeconfig-context", context: "local" },\n` +
          `      identity: { kind: "unverified", requireExplicitConfirmation: true },\n` +
          `    }),\n` +
          `    exposure: manualExposure({ hosts: [{ hostname: "example.invalid", tls: { enabled: false } }] }),\n` +
          `    routing: portableRouting(),\n` +
          `  }),\n` +
          `});\n`,
      );

      // Minimal repro app: root layout renders a `"use cache"` Nav tagged "nav";
      // [locale]/layout awaits `params` outside <Suspense> (blocking fallback: null template);
      // [locale]/load/page is dynamic via connection() behind loading.jsx.
      writeAppFile(
        "app/nav.js",
        `import { cacheTag } from "next/cache";\n` +
          `export async function getNav() {\n` +
          `  "use cache";\n` +
          `  cacheTag("nav");\n` +
          `  return \`nav-\${Date.now()}-\${Math.random().toString(36).slice(2, 8)}\`;\n` +
          `}\n`,
      );
      writeAppFile(
        "app/layout.jsx",
        `import { getNav } from "./nav";\n` +
          `async function Nav() {\n` +
          `  const v = await getNav();\n` +
          `  return <nav id="nav">{v}</nav>;\n` +
          `}\n` +
          `export default function RootLayout({ children }) {\n` +
          `  return (\n` +
          `    <html lang="en">\n` +
          `      <body>\n` +
          `        <Nav />\n` +
          `        {children}\n` +
          `      </body>\n` +
          `    </html>\n` +
          `  );\n` +
          `}\n`,
      );
      writeAppFile(
        "app/[locale]/layout.jsx",
        `import { existsSync } from "node:fs";\n` +
          `export function generateStaticParams() {\n` +
          `  return [{ locale: "en" }, { locale: "ro" }, { locale: "es" }];\n` +
          `}\n` +
          `export default async function LocaleLayout({ children, params }) {\n` +
          `  const { locale } = await params;\n` +
          `  const flag = process.env.FORCE_LAYOUT_FAIL_FILE;\n` +
          `  if (flag && existsSync(flag)) {\n` +
          `    throw new Error("forced-layout-failure");\n` +
          `  }\n` +
          `  return <div id="locale" data-locale={locale}>{children}</div>;\n` +
          `}\n`,
      );
      writeAppFile(
        "app/[locale]/load/loading.jsx",
        `export default function Loading() {\n  return <p id="loading">loading</p>;\n}\n`,
      );
      writeAppFile(
        "app/[locale]/load/page.jsx",
        `import { connection } from "next/server";\n` +
          `export default async function LoadPage() {\n` +
          `  await connection();\n` +
          `  return <main id="page">{\`page-\${Date.now()}\`}</main>;\n` +
          `}\n`,
      );
      writeAppFile(
        "app/api/revalidate/route.js",
        `import { revalidatePath, revalidateTag } from "next/cache";\n` +
          `export async function GET(req) {\n` +
          `  const u = new URL(req.url);\n` +
          `  const p = u.searchParams.get("path");\n` +
          `  const type = u.searchParams.get("type") || undefined;\n` +
          `  const tag = u.searchParams.get("tag");\n` +
          `  const hard = u.searchParams.get("hard") === "1";\n` +
          `  if (p) revalidatePath(p, type);\n` +
          `  if (tag) revalidateTag(tag, hard ? { expire: 0 } : "max");\n` +
          `  return Response.json({ ok: true, path: p, type, tag, hard });\n` +
          `}\n`,
      );

      execFileSync(nextBin, ["build"], {
        cwd: appDir,
        env: {
          ...process.env,
          IMAGE_REGISTRY: "localhost/dynbail-test",
          NEXT_TELEMETRY_DISABLED: "1",
          VALKEY_URL: valkeyUrl,
        },
        stdio: "pipe",
      });

      const poolRoot = path.join(appDir, ".k8s-adapter/output/pools/ssr");
      const legacyCtx = path.join(poolRoot, "context");
      if (existsSync(legacyCtx)) {
        stagedDir = legacyCtx;
      } else {
        // Single-pool layered-pool-v1 layout splits dependencies/, content/, fetch-cache/.
        // Assemble the merged runtime view that the Dockerfile COPY steps produce in /app.
        stagedDir = path.join(poolRoot, "merged-test-runtime");
        rmSync(stagedDir, { recursive: true, force: true });
        mkdirSync(stagedDir, { recursive: true });
        for (const layer of ["dependencies", "content", "fetch-cache"]) {
          const layerDir = path.join(poolRoot, layer);
          if (existsSync(layerDir)) cpSync(layerDir, stagedDir, { recursive: true });
        }
      }

      redisProc = spawn(
        redisBinary!,
        ["--port", String(redisPort), "--save", "", "--appendonly", "no", "--bind", "127.0.0.1"],
        { stdio: "ignore" },
      );
      await sleep(300);

      poolProc = spawn(process.execPath, ["pool-server.cjs"], {
        cwd: stagedDir,
        env: {
          ...process.env,
          NODE_ENV: "production",
          POOL_NAME: "ssr",
          NEXT_BUILD_ID: "dynbail-test-build",
          CONFIG_DIR: path.join(stagedDir, "config"),
          PORT: String(poolPort),
          VALKEY_URL: valkeyUrl,
          FORCE_LAYOUT_FAIL_FILE: failFlagPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      poolProc.stdout?.on("data", (d) => poolLogs.push(d.toString()));
      poolProc.stderr?.on("data", (d) => poolLogs.push(d.toString()));

      let ready = false;
      for (let i = 0; i < 60; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${poolPort}/healthz`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          /* starting */
        }
        await sleep(200);
      }
      if (!ready) {
        throw new Error(`pool-server did not become ready:\n${poolLogs.join("")}`);
      }
    }, 90_000);

    afterAll(async () => {
      if (poolProc && !poolProc.killed) {
        poolProc.kill("SIGTERM");
        await new Promise((r) => poolProc!.once("exit", r));
      }
      if (redisProc && !redisProc.killed) {
        redisProc.kill("SIGTERM");
        await new Promise((r) => redisProc!.once("exit", r));
      }
      if (appDir) rmSync(appDir, { recursive: true, force: true });
    });

    async function fetchLoad(
      locale = "en",
      headers?: Record<string, string>,
    ): Promise<{ status: number; nav: string; page: string }> {
      const res = await fetch(
        `http://127.0.0.1:${poolPort}/${locale}/load`,
        headers ? { headers } : undefined,
      );
      const body = await res.text();
      const nav = /nav-[0-9]+-[a-z0-9]+/.exec(body)?.[0] ?? "";
      const page = /page-[0-9]+/.exec(body)?.[0] ?? "";
      return { status: res.status, nav, page };
    }

    it("stages blocking templates, serves fresh HTML and RSC navs, and never pins expired or tagless entries on failure", async () => {
      // 0. Blocking template .html + .meta must be staged into the pool route-cache directory.
      const stagedRouteCache = findStagedTemplateFiles(stagedDir);
      expect(stagedRouteCache.some((p) => p.endsWith("/$/[locale]/load.html"))).toBe(true);
      expect(stagedRouteCache.some((p) => p.endsWith("/$/[locale]/load.meta"))).toBe(true);

      // 1a. Concrete miss (un-prerendered locale "de") -> served via staged blocking template.
      const unprerendered = await fetchLoad("de");
      expect(unprerendered.status).toBe(200);
      expect(unprerendered.nav).toMatch(/^nav-/);
      expect(unprerendered.page).toMatch(/^page-/);

      // 1b. Cold build-seed concrete loads -> 200 with build-time nav value.
      const initialEn = await fetchLoad("en");
      const initialRo = await fetchLoad("ro");
      const initialEs = await fetchLoad("es");
      for (const r of [initialEn, initialRo, initialEs]) {
        expect(r.status).toBe(200);
        expect(r.nav).toMatch(/^nav-/);
        expect(r.page).toMatch(/^page-/);
      }

      // 2. Soft tag invalidation (`revalidateTag('nav', 'max')`) BEFORE any hard expiry:
      //    - concrete `/en/load` and cold un-prerendered `/fr/load` return 200 (empty fallback
      //      template soft-stale carve-out prevents background template bailout);
      //    - M2a (pre-existing soft-path tagless pinning): a failed regeneration of build-seed
      //      `/es/load` after soft `revalidateTag` retains the seed in Valkey WITH its tags
      //      intact, so a subsequent `revalidatePath('/es/load')` invalidates it cleanly.
      await sleep(20);
      const revSoft = await fetch(`http://127.0.0.1:${poolPort}/api/revalidate?tag=nav`);
      expect(revSoft.status).toBe(200);
      await sleep(50);
      const afterSoftEn = await fetchLoad("en");
      expect(afterSoftEn.status).toBe(200);
      const afterSoftCold = await fetchLoad("fr");
      expect(afterSoftCold.status).toBe(200);
      expect(afterSoftCold.page).toMatch(/^page-/);
      // Let `/en/load`'s background refresh populate a newer `getNav()` value in `"use cache"`.
      await sleep(250);

      writeFileSync(failFlagPath, "1");
      try {
        const failedSoftEs = await fetchLoad("es");
        expect(failedSoftEs.status).toBe(500);
      } finally {
        rmSync(failFlagPath, { force: true });
      }
      await sleep(50);
      const revSoftEsPath = await fetch(
        `http://127.0.0.1:${poolPort}/api/revalidate?path=/es/load`,
      );
      expect(revSoftEsPath.status).toBe(200);
      await sleep(50);
      const recoveredSoftEs = await fetchLoad("es");
      expect(recoveredSoftEs.status).toBe(200);
      expect(recoveredSoftEs.nav).toMatch(/^nav-/);
      expect(recoveredSoftEs.nav).not.toBe(initialEs.nav);

      // 3. Hard tag invalidation (`revalidateTag('nav', { expire: 0 })`) -> VERY FIRST HTML
      //    response must be 200 with a NEW nav value (no 500 bailout, no stale build-time RDC).
      const beforeHardHtml = await fetchLoad("en");
      expect(beforeHardHtml.status).toBe(200);
      await sleep(20);
      const revHardHtml = await fetch(`http://127.0.0.1:${poolPort}/api/revalidate?tag=nav&hard=1`);
      expect(revHardHtml.status).toBe(200);
      await sleep(50);

      const afterHardTagHtml = await fetchLoad("en");
      expect(afterHardTagHtml.status).toBe(200);
      expect(afterHardTagHtml.nav).toMatch(/^nav-/);
      expect(afterHardTagHtml.nav).not.toBe(beforeHardHtml.nav);
      expect(afterHardTagHtml.nav).not.toBe(initialEn.nav);

      // 4. Root layout invalidation (`revalidatePath('/', 'layout')`) -> VERY FIRST HTML response
      //    must be 200 with a NEW nav value.
      await sleep(20);
      const revLayoutHtml = await fetch(
        `http://127.0.0.1:${poolPort}/api/revalidate?path=/&type=layout`,
      );
      expect(revLayoutHtml.status).toBe(200);
      await sleep(50);

      const afterLayoutHtml = await fetchLoad("en");
      expect(afterLayoutHtml.status).toBe(200);
      expect(afterLayoutHtml.nav).toMatch(/^nav-/);
      expect(afterLayoutHtml.nav).not.toBe(afterHardTagHtml.nav);

      // 5. M1: Dynamic RSC navigations (`RSC: 1`) after hard tag and root-layout invalidations
      //    must return a NEW nav on the VERY FIRST response (never reusing expired RDC).
      await sleep(20);
      const revHardRsc = await fetch(`http://127.0.0.1:${poolPort}/api/revalidate?tag=nav&hard=1`);
      expect(revHardRsc.status).toBe(200);
      await sleep(50);

      const firstRscAfterHard = await fetchLoad("en", { rsc: "1" });
      expect(firstRscAfterHard.status).toBe(200);
      expect(firstRscAfterHard.nav).toMatch(/^nav-/);
      expect(firstRscAfterHard.nav).not.toBe(afterLayoutHtml.nav);
      // Allow the background prerender scheduled by the dynamic RSC miss to settle.
      await sleep(250);

      const beforeLayoutRsc = await fetchLoad("en");
      expect(beforeLayoutRsc.status).toBe(200);
      await sleep(20);
      const revLayoutRsc = await fetch(
        `http://127.0.0.1:${poolPort}/api/revalidate?path=/&type=layout`,
      );
      expect(revLayoutRsc.status).toBe(200);
      await sleep(50);

      const firstRscAfterLayout = await fetchLoad("en", { rsc: "1" });
      expect(firstRscAfterLayout.status).toBe(200);
      expect(firstRscAfterLayout.nav).toMatch(/^nav-/);
      expect(firstRscAfterLayout.nav).not.toBe(beforeLayoutRsc.nav);
      await sleep(250);

      // 6. M2b: Forced failure after hard invalidation must NOT launder the expired entry back
      //    into Valkey as fresh — tested on BOTH a build-seed route (`/ro/load`, never stored
      //    yet) and a stored runtime entry (`/en/load`). After recovery, the very first request
      //    (without a second invalidation) returns fresh nav, and subsequent `revalidatePath`
      //    still invalidates both entries cleanly.
      const beforeHardFailEn = await fetchLoad("en");
      expect(beforeHardFailEn.status).toBe(200);
      writeFileSync(failFlagPath, "1");
      try {
        await sleep(20);
        const revHardFail = await fetch(
          `http://127.0.0.1:${poolPort}/api/revalidate?tag=nav&hard=1`,
        );
        expect(revHardFail.status).toBe(200);
        await sleep(50);

        const failedRo = await fetchLoad("ro");
        expect(failedRo.status).toBe(500);
        const failedEn = await fetchLoad("en");
        expect(failedEn.status).toBe(500);
      } finally {
        rmSync(failFlagPath, { force: true });
      }
      await sleep(50);

      const recoveredRo = await fetchLoad("ro");
      expect(recoveredRo.status).toBe(200);
      expect(recoveredRo.nav).toMatch(/^nav-/);
      expect(recoveredRo.nav).not.toBe(initialRo.nav);

      const recoveredEn = await fetchLoad("en");
      expect(recoveredEn.status).toBe(200);
      expect(recoveredEn.nav).toMatch(/^nav-/);
      expect(recoveredEn.nav).not.toBe(beforeHardFailEn.nav);

      // Subsequent concrete path invalidation still takes effect (non-empty tags in Valkey).
      await sleep(20);
      const revEnPath = await fetch(`http://127.0.0.1:${poolPort}/api/revalidate?path=/en/load`);
      expect(revEnPath.status).toBe(200);
      await sleep(50);
      const afterEnPath = await fetchLoad("en");
      expect(afterEnPath.status).toBe(200);
      expect(afterEnPath.page).toMatch(/^page-/);

      const allLogs = poolLogs.join("");
      expect(allLogs).not.toContain("NEXT_STATIC_GEN_BAILOUT");
      expect(allLogs).not.toContain("blocking-prerender-dynamic");
    }, 30_000);
  },
);
