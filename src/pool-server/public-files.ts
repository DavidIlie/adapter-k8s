// src/pool-server/public-files.ts
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export function decodePublicPathname(pathname: string): string | null {
  try {
    // URL.pathname remains percent-encoded. Filesystem lookup must decode exactly once: an image
    // optimizer URL contains `/hello%20world.jpg` after its outer query decoding, and the staged
    // file is literally `public/hello world.jpg`. A second decode would corrupt literal `%20`
    // filenames; resolveWithinRoot remains responsible for rejecting decoded traversal.
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

// @next/routing resolves rewrites against a filesystem pathname set. Next's
// adapter outputs don't enumerate files from public/, so without augmenting the
// set a valid rewrite such as `/files/:path* -> /:path*` is discarded before
// the pool's public-file fast path can serve its destination.
// N50 (review, Low): `entry.isFile()` and `entry.isDirectory()` are BOTH false for a
// symlink (readdirSync does not follow links), so a symlinked entry under public/ was
// invisible to this enumeration. Consequences: the file 404s in production from the pool's
// fast path AND from Phase-2 dispatch (emit/static-assets.ts builds the manifest from this
// list), while `next start` serves it happily (`send` follows links) — a parity gap that
// only shows up after deploy. Resolve links with realpathSync/statSync and require the
// target to stay inside public/, so a link pointing outside (../.env, /etc/passwd) is
// skipped with a warning instead of being published.
// N50 (review, follow-up): containment alone does not make the walk finite. A symlink whose
// target is INSIDE public/ passes the containment check above and can still point at itself or
// at an ancestor — `public/loop -> .` and `public/a/up -> ..` are the two minimal cases — so the
// recursion re-enters the same real directory forever (`/loop/loop/loop/…`) until ENAMETOOLONG or
// a stack overflow aborts the build. `ancestorChain` carries the real path of every directory
// currently on the walk stack: an infinite descent must re-enter one of those (a strictly
// descending chain of DISTINCT real directories is finite on any filesystem), so refusing exactly
// that case is sufficient to terminate. Deliberately NOT a global visited-set: two sibling links
// into the same subtree (`x -> ./sub`, `y -> ./sub`) are legitimate and `next start` serves both
// prefixes, so a visited-set would silently drop the second one's files. A cycle is a repo
// mistake, not an attack, so it is skipped with a warning rather than thrown — failing the whole
// build would be harsher than `next start`, which just serves what it can reach.
export function collectPublicPathnames(projectDir: string): string[] {
  const root = path.join(projectDir, "public");
  if (!existsSync(root)) return [];
  const realRoot = realpathSync(root);
  const pathnames: string[] = [];
  const visit = (dir: string, relativeDir: string, ancestorChain: readonly string[]) => {
    const realDir = ancestorChain[ancestorChain.length - 1]!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const relative = path.join(relativeDir, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      // For a real subdirectory this is exact: `realDir` is already resolved and `entry` is not
      // a link, so no component of the child path can be one either.
      let realChild = path.join(realDir, entry.name);
      if (entry.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = realpathSync(abs);
        } catch {
          continue; // dangling link — nothing to serve
        }
        if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
          console.warn(
            `[adapter-k8s] Skipping public/ symlink "${relative}": its target ` +
              `(${realTarget}) is outside public/. Serving it would publish a file from ` +
              `outside the public directory.`,
          );
          continue;
        }
        const stat = statSync(realTarget);
        isDirectory = stat.isDirectory();
        isFile = stat.isFile();
        realChild = realTarget;
      }
      if (isDirectory) {
        if (ancestorChain.includes(realChild)) {
          console.warn(
            `[adapter-k8s] Skipping cyclic public/ directory symlink "${relative}": its target ` +
              `(${realChild}) is the link's own directory or one of its ancestors, so following ` +
              `it would recurse forever. Files reachable without the cycle are still served.`,
          );
          continue;
        }
        visit(abs, relative, [...ancestorChain, realChild]);
      } else if (isFile) pathnames.push("/" + relative.split(path.sep).join("/"));
    }
  };
  visit(root, "", [realRoot]);
  // Default sort() is code-point order — keep it (NOT localeCompare): this list feeds the
  // emitted static-asset manifest, whose bytes ship inside the image, and ICU collation
  // differs between a small-icu and a full-icu Node (see emit/static-assets.ts N50).
  return pathnames.sort();
}

/**
 * Extract the default locales eligible to prefix `public/` files, matching Next 16.5
 * `packages/next/src/server/lib/router-utils/filesystem.ts` lines 810-821:
 * `i18n.defaultLocale` plus `i18n.domains[].defaultLocale`.
 *
 * Non-default locales are deliberately omitted: `next start` returns 404 (or falls through
 * to dynamic routes) for non-default locale-prefixed public files (pinned by Next's
 * `test/e2e/i18n-support/shared.ts`).
 */
export function extractDefaultLocales(i18n: unknown): string[] {
  if (!i18n || typeof i18n !== "object") return [];
  const cfg = i18n as {
    defaultLocale?: unknown;
    domains?: Array<{ defaultLocale?: unknown }>;
  };
  const locales = new Set<string>();
  if (typeof cfg.defaultLocale === "string" && cfg.defaultLocale.length > 0) {
    locales.add(cfg.defaultLocale);
  }
  if (Array.isArray(cfg.domains)) {
    for (const domain of cfg.domains) {
      if (typeof domain?.defaultLocale === "string" && domain.defaultLocale.length > 0) {
        locales.add(domain.defaultLocale);
      }
    }
  }
  return [...locales];
}

/**
 * Canonical WHATWG URL-encoded pathname for a decoded public file path, matching what
 * `new URL(req.url, base).pathname` produces inside `@next/routing`. Shared by the
 * static-manifest emitter (emit/static-assets.ts) and the pool's basePath rebase of its
 * entries — they key the same files and must not drift.
 *
 * The dispatcher matches manifest pathnames against that form (the routing
 * extension's x-output-id and Phase-1 matchedPathname both preserve the
 * request's percent-encoding), so `public/image probe.svg` must be keyed
 * "/image%20probe.svg" — its decoded filesystem name can never match.
 * The characters the WHATWG parser would *interpret* rather than encode are
 * pre-escaped by hand; the parser then applies the path percent-encode set
 * (space, non-ASCII, …) exactly the way browsers encode the request target,
 * while leaving characters like &, (, ) untouched — encodeURIComponent would
 * over-encode those and mis-key the entry.
 *
 * N50 (review, Medium): the hand-escaped set used to be only %, ? and #, and the
 * comment claimed the parser encoded everything else. It does not — it FOLDS two
 * classes:
 *   - `\` is mapped to `/` (WHATWG special-scheme path parsing), so `public/a\b.svg`
 *     was keyed "/a/b.svg": it either collided with a real `public/a/b.svg` (the emitter's
 *     dedup silently drops one) or made /a/b.svg serve the backslash file;
 *   - tab, CR and LF are STRIPPED before parsing, so `public/a<TAB>b.svg` was keyed
 *     "/ab.svg" — a pathname no request can ever produce, and one that can collide
 *     with a real `public/ab.svg`.
 * Both are legal POSIX filenames. Percent-encode `\` and every C0 control + DEL by
 * hand alongside %, ? and #. (Percent-escapes are emitted uppercase, matching the
 * WHATWG/RFC-3986 canonical form the parser itself produces for the characters it
 * encodes.)
 */
export function canonicalPublicUrlPathname(decodedPathname: string): string {
  const preEscaped = decodedPathname.replace(
    // oxlint-disable-next-line no-control-regex
    /[%?#\\\x00-\x1f\x7f]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"),
  );
  return new URL("http://localhost" + preEscaped).pathname;
}

/**
 * Compute the public-file pathnames that `@next/routing` needs in `routingManifest.pathnames`
 * for BOTH the build-time manifest (`src/manifest.ts`, consumed by `ext_proc` `routing-service`)
 * and the pool's Phase-1 local resolver (`src/pool-server/index.ts`).
 *
 * Why default-locale variants are required under i18n:
 * In `@next/routing` 16.5.0, `matchesPathnameWithLocaleFallback` runs only on dynamic-route
 * destinations — the post-`beforeFiles` filesystem check (`check_fs`) is an EXACT
 * `matchesPathname(url.pathname, pathnames)` lookup, and with i18n enabled `resolveRoutes`
 * rewrites every locale-less request to `${basePath}/${defaultLocale}${pathname}` first.
 * Without `${basePath}/${defaultLocale}${p}` in `pathnames`, `/file.txt`, `/en/file.txt`,
 * and domain-default `/nl/file.txt` miss `check_fs` and are hijacked by catch-all dynamic
 * routes (`[...slug]`) or `fallback` rewrites instead of serving the public file like
 * `next start` (`filesystem.ts:800-821`).
 *
 * Non-default locales are intentionally NOT added (they must fall through to dynamic routes
 * or 404). Non-i18n apps pass `defaultLocales = []` and pay zero locale multiplication.
 * When `basePath` is set, ONLY `${basePath}`-prefixed entries are emitted so paths outside
 * `basePath` (e.g. `/file.txt` under `basePath: "/basepath"`) never match in `@next/routing`.
 */
export function buildPublicRoutingPathnames(
  publicPathnames: readonly string[],
  basePath = "",
  defaultLocales: readonly string[] = [],
): string[] {
  const out = new Set<string>();
  const addVariant = (pathname: string) => {
    out.add(pathname);
    const encoded = canonicalPublicUrlPathname(pathname);
    if (encoded !== pathname) out.add(encoded);
  };
  for (const p of publicPathnames) {
    const basePrefixed = basePath ? `${basePath}${p}` : p;
    addVariant(basePrefixed);
    for (const locale of defaultLocales) {
      addVariant(basePath ? `${basePath}/${locale}${p}` : `/${locale}${p}`);
    }
  }
  return [...out];
}

/**
 * The PUBLIC request pathnames of `public/` files. `next start` serves them under the basePath
 * only (`/docs/file.txt` for `basePath: "/docs"`), the same prefix every other filesystem output
 * carries in the routing pathname set and the static manifest — so @next/routing must see them
 * prefixed too. Unprefixed, a basePath app 404'd every public file, directly and through a
 * rewrite (Next 16.5 e2e i18n-ignore-rewrite-source-locale/rewrites-with-basepath).
 */
export function publicRoutePathnames(projectDir: string, basePath: string): string[] {
  return collectPublicPathnames(projectDir).map((pathname) =>
    basePath ? `${basePath}${pathname}` : pathname,
  );
}
