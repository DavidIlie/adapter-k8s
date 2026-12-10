// src/pool-server/static-file-index.ts
// P4: Startup index + bounded small-file memory cache + async stat/stream serving for
// immutable build static files (.next/static) and public/ files. Keeps synchronous
// filesystem calls completely off the request hot path and enforces exact, case-sensitive
// pathname matching against the startup inventory.
import {
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream";
import { ifNoneMatchMatches, staticAssetEtag, staticAssetEtagForFileAsync } from "./http-cache.js";
import {
  buildPublicRoutingPathnames,
  canonicalPublicUrlPathname,
  decodePublicPathname,
  extractDefaultLocales,
} from "./public-files.js";

export { buildPublicRoutingPathnames, canonicalPublicUrlPathname, extractDefaultLocales };

/** Default maximum individual file size eligible for the in-memory small-file cache (64 KiB). */
export const DEFAULT_STATIC_CACHE_MAX_FILE_BYTES = 64 * 1024;
/** Default total byte cap for the in-memory small-file LRU cache (16 MiB). */
export const DEFAULT_STATIC_CACHE_MAX_BYTES = 16 * 1024 * 1024;

export interface IndexedFileEntry {
  /** Exact POSIX pathname starting with "/" (e.g. "/chunks/main.js" or "/hello.txt"). */
  readonly pathname: string;
  /** Absolute path on disk, verified contained inside root at startup. */
  readonly filePath: string;
  /** File byte size observed at startup. */
  readonly size: number;
  /** File mtimeMs observed at startup. */
  readonly mtimeMs: number;
  /** Strong SHA-1 ETag memoized once computed for (size, mtimeMs). */
  etag?: string;
}

export interface StartupFileIndex {
  readonly root: string;
  readonly realRoot: string | null;
  readonly byPathname: ReadonlyMap<string, IndexedFileEntry>;
  /** Code-point sorted POSIX pathnames (matching collectPublicPathnames). */
  readonly pathnames: readonly string[];
  get(pathname: string): IndexedFileEntry | undefined;
}

/**
 * Walk `rootDir` once at startup and record every regular file reachable within `rootDir`.
 *
 * Follows symlinks ONLY when their realpath stays inside `realRoot` (S30 / N50), and skips
 * cyclic directory symlinks using the active `ancestorChain` while still permitting sibling
 * links into the same subtree (N50 follow-up). Directories themselves are never indexed.
 *
 * Snapshot semantics: matches `next start`'s immutable boot-time `publicFolderItems` /
 * `nextStaticFolderItems` inventory (deployed container images are immutable; under local
 * `emulate` against a mutable working tree, restart after adding/replacing static files or
 * symlinks because symlink containment and small-file LRU bytes are captured at boot).
 */
export function buildStartupFileIndex(
  rootDir: string,
  options: { label?: string } = {},
): StartupFileIndex {
  const root = path.resolve(rootDir);
  const label = options.label ?? `${path.basename(root)}/`;
  const byPathname = new Map<string, IndexedFileEntry>();
  if (!existsSync(root)) {
    return {
      root,
      realRoot: null,
      byPathname,
      pathnames: [],
      get: (pathname) => byPathname.get(pathname),
    };
  }

  const realRoot = realpathSync(root);
  const pathnames: string[] = [];

  const visit = (dir: string, relativeDir: string, ancestorChain: readonly string[]) => {
    const realDir = ancestorChain[ancestorChain.length - 1]!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const relative = path.join(relativeDir, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      let realChild = path.join(realDir, entry.name);
      let fileStat: { size: number; mtimeMs: number } | undefined;

      if (entry.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = realpathSync(abs);
        } catch {
          continue; // dangling link — nothing to serve
        }
        if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
          console.warn(
            `[adapter-k8s] Skipping ${label} symlink "${relative}": its target ` +
              `(${realTarget}) is outside ${label}. Serving it would publish a file from ` +
              `outside the ${label} directory.`,
          );
          continue;
        }
        let targetStat: ReturnType<typeof statSync>;
        try {
          targetStat = statSync(realTarget);
        } catch {
          continue;
        }
        isDirectory = targetStat.isDirectory();
        isFile = targetStat.isFile();
        realChild = realTarget;
        if (isFile) {
          fileStat = { size: targetStat.size, mtimeMs: targetStat.mtimeMs };
        }
      }

      if (isDirectory) {
        if (ancestorChain.includes(realChild)) {
          console.warn(
            `[adapter-k8s] Skipping cyclic ${label} directory symlink "${relative}": its target ` +
              `(${realChild}) is the link's own directory or one of its ancestors, so following ` +
              `it would recurse forever. Files reachable without the cycle are still served.`,
          );
          continue;
        }
        visit(abs, relative, [...ancestorChain, realChild]);
      } else if (isFile) {
        if (!fileStat) {
          try {
            const st = statSync(abs);
            if (!st.isFile()) continue;
            fileStat = { size: st.size, mtimeMs: st.mtimeMs };
          } catch {
            continue;
          }
        }
        const pathname = "/" + relative.split(path.sep).join("/");
        pathnames.push(pathname);
        byPathname.set(pathname, {
          pathname,
          filePath: abs,
          size: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
        });
      }
    }
  };

  visit(root, "", [realRoot]);
  // Default code-point sort (never localeCompare) so output stays locale/ICU-independent.
  pathnames.sort();

  return {
    root,
    realRoot,
    byPathname,
    pathnames,
    get: (pathname) => byPathname.get(pathname),
  };
}

/**
 * Index an explicit list of files — the static manifest's `/_next/static/*` entries that live
 * OUTSIDE `<distDir>/static`, which the directory walk above never sees. A static export
 * ships its chunks as `out/_next/static/*` and lists them in static-assets.json (G3, "Serve
 * exported chunks from the manifest"); before the startup index, the pool resolved them from
 * the manifest on every request.
 *
 * Containment (S30), per file, to the SAME kind of root the directory walk uses — a
 * `.../_next/static` directory — not merely the working directory:
 *  - `skipUnder` (the walk's `<distDir>/static`) is the walk's tree: never offered here. The walk
 *    refuses an escaping symlink in it; re-admitting the manifest's listing of that same file
 *    under a wider root served `.next/server/*` bundles.
 *  - Every other file's root is its `filePath` minus the requested path, and must end in
 *    `_next/static` (`out/_next/static`, `.k8s-adapter/relocated-next-export/_next/static`).
 *    Its realpath must stay inside that root's realpath, so a symlink out of an export's chunk
 *    tree into the rest of the app is refused like one out of `.next/static`; and the root's
 *    realpath must stay inside `rootDir` (the pool's working directory).
 *
 * Boot cost: one realpath per distinct directory (cached) and one lstat per file; only a file that
 * is itself a symlink pays its own realpath. `filePath` stays the lexical path, like the directory
 * walk's, so the middle-cache lookup (keyed by `path.resolve(cwd, entry.filePath)`) still matches.
 */
export function buildListedFileIndex(
  rootDir: string,
  files: ReadonlyArray<{ pathname: string; filePath: string }>,
  options: { label?: string; skipUnder?: string } = {},
): StartupFileIndex {
  const root = path.resolve(rootDir);
  const label = options.label ?? `${path.basename(root)}/`;
  const skipUnder = options.skipUnder === undefined ? undefined : path.resolve(options.skipUnder);
  const byPathname = new Map<string, IndexedFileEntry>();
  const realDirs = new Map<string, string | null>();
  const realDir = (dir: string): string | null => {
    let real = realDirs.get(dir);
    if (real === undefined) {
      try {
        real = realpathSync.native(dir);
      } catch {
        real = null;
      }
      realDirs.set(dir, real);
    }
    return real;
  };
  const refuse = (pathname: string, why: string) =>
    console.warn(`[adapter-k8s] Skipping ${label} "${pathname}": ${why}`);
  const realRoot = realDir(root);
  for (const file of realRoot ? files : []) {
    if (byPathname.has(file.pathname)) continue;
    const abs = resolveLexicallyWithinRoot(root, file.filePath);
    if (!abs) continue;
    if (skipUnder !== undefined && (abs === skipUnder || abs.startsWith(skipUnder + path.sep))) {
      continue; // the directory walk owns this tree, including what it refused
    }
    const staticRoot = listedStaticRoot(abs, file.pathname);
    if (staticRoot === undefined) {
      refuse(file.pathname, `its file (${abs}) is not under a _next/static directory.`);
      continue;
    }
    const realStaticRoot = realDir(staticRoot);
    const realParent = realDir(path.dirname(abs));
    if (!realStaticRoot || !realParent) continue; // listed but absent — 404 as before
    if (!realStaticRoot.startsWith(realRoot + path.sep)) {
      refuse(file.pathname, `its directory (${realStaticRoot}) is outside ${root}.`);
      continue;
    }
    let realTarget: string;
    let stat: ReturnType<typeof statSync>;
    try {
      stat = lstatSync(abs);
      if (stat.isSymbolicLink()) {
        realTarget = realpathSync.native(abs);
        stat = statSync(realTarget);
      } else {
        realTarget = path.join(realParent, path.basename(abs));
      }
    } catch {
      continue; // listed but absent (or a dangling link) — 404 as before
    }
    if (!realTarget.startsWith(realStaticRoot + path.sep)) {
      refuse(
        file.pathname,
        `its file (${realTarget}) is outside ${staticRoot}. Serving it would publish a file ` +
          `from outside the static asset directory.`,
      );
      continue;
    }
    if (!stat.isFile()) continue;
    byPathname.set(file.pathname, {
      pathname: file.pathname,
      filePath: abs,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  }
  // Default code-point sort (never localeCompare), as above.
  const pathnames = [...byPathname.keys()].sort();
  return {
    root,
    realRoot,
    byPathname,
    pathnames,
    get: (pathname) => byPathname.get(pathname),
  };
}

/**
 * The `_next/static` directory a listed file is served from: its absolute path minus the
 * requested path (`/chunks/a.js`, raw or single-decoded), which must leave a directory named
 * `static` inside one named `_next`. Anything else is not a static chunk tree.
 */
function listedStaticRoot(abs: string, relPathname: string): string | undefined {
  const decoded = decodePublicPathname(relPathname);
  for (const rel of decoded && decoded !== relPathname ? [relPathname, decoded] : [relPathname]) {
    const suffix = rel.split("/").join(path.sep);
    if (!rel.startsWith("/") || rel === "/" || !abs.endsWith(suffix)) continue;
    const candidate = abs.slice(0, -suffix.length);
    if (
      path.basename(candidate) === "static" &&
      path.basename(path.dirname(candidate)) === "_next"
    ) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Look up a `/_next/static/*` relative path in the startup static file index.
 *
 * Matches the literal wire path first, then the single-decoded form (e.g.
 * `/chunks/pages/%5Bslug%5D.js` -> `/chunks/pages/[slug].js`), strictly case-sensitively
 * against the verified startup inventory. Never touches the filesystem or follows traversal.
 */
export function lookupStaticFile(
  index: StartupFileIndex,
  relPath: string,
): IndexedFileEntry | undefined {
  let rawKey = relPath.startsWith("/") ? relPath : `/${relPath}`;
  // Match Next 16.5 `router-utils/filesystem.ts` lines 758-760: strip a single trailing slash
  // before static-folder lookup (directories are never indexed, so `/_next/static/chunks/` still 404s).
  if (rawKey !== "/" && rawKey.endsWith("/")) {
    rawKey = rawKey.slice(0, -1);
  }
  const exact = index.get(rawKey);
  if (exact) return exact;
  const decoded = decodePublicPathname(rawKey);
  if (decoded && decoded !== rawKey) {
    return index.get(decoded);
  }
  return undefined;
}

export interface PublicFileLookupOptions {
  /** Configured Next.js basePath (e.g. "/docs"), or "" when unset. */
  basePath?: string;
  /**
   * Default locales whose leading path segment may be stripped when probing `public/`
   * (`i18n.defaultLocale` and `i18n.domains[].defaultLocale`, matched case-insensitively on the
   * locale segment only per Next's `normalizeLocalePath`).
   */
  defaultLocales?: readonly string[];
  /**
   * When true (default), require `requestPathname` to sit under `basePath` whenever `basePath` is
   * non-empty (matching Next 16.5 `filesystem.ts` lines 741-748). Set false when the caller has
   * already stripped `basePath` (e.g. `/_next/image`).
   */
  requireBasePath?: boolean;
  /**
   * Set true when `requestPathname` has already been percent-decoded once (e.g. `/_next/image`'s
   * `urlParam.pathname`) to prevent double-decoding literal `%` characters in filenames.
   */
  alreadyDecoded?: boolean;
}

/**
 * Resolve a public-file request strictly against the startup `publicFileIndex`.
 *
 * - Case sensitivity: lookups hit the case-sensitive startup `Map` only (never `existsSync` on disk),
 *   so `/Admin/secret.txt` never matches `public/admin/secret.txt` on a case-insensitive
 *   filesystem (macOS APFS) and cannot bypass a case-sensitive middleware matcher.
 * - C7 / Next 16.5 parity: strips `basePath` (requiring it when `basePath` is set and
 *   `requireBasePath !== false`) and strips a leading default-locale segment (`defaultLocale` or
 *   `domains[].defaultLocale`, matched case-insensitively per `normalizeLocalePath`), while never
 *   stripping non-default locales. The remaining file pathname is always matched strictly
 *   case-sensitively against the startup index.
 */
export function resolvePublicFileEntry(
  index: StartupFileIndex,
  requestPathname: string,
  options: PublicFileLookupOptions = {},
): IndexedFileEntry | undefined {
  const decoded = options.alreadyDecoded ? requestPathname : decodePublicPathname(requestPathname);
  if (!decoded) return undefined;

  const basePath = options.basePath ?? "";
  let candidate = decoded;
  if (basePath) {
    const hasBasePath = decoded === basePath || decoded.startsWith(`${basePath}/`);
    if (hasBasePath) {
      candidate = decoded === basePath ? "/" : decoded.slice(basePath.length);
    } else if (options.requireBasePath !== false) {
      return undefined;
    }
  }
  // Match Next 16.5 `router-utils/filesystem.ts` lines 758-760: strip a single trailing slash
  // before probing `publicFolderItems` (e.g. `/file.txt/` via trailingSlash: true or invokePath).
  if (candidate !== "/" && candidate.endsWith("/")) {
    candidate = candidate.slice(0, -1);
  }

  const direct = index.get(candidate);
  if (direct) return direct;

  const defaultLocales = options.defaultLocales;
  if (defaultLocales && defaultLocales.length > 0) {
    const segments = candidate.split("/", 2);
    const firstSegment = segments[1];
    if (firstSegment) {
      const lowerSegment = firstSegment.toLowerCase();
      if (defaultLocales.some((locale) => locale.toLowerCase() === lowerSegment)) {
        const stripped = candidate.slice(firstSegment.length + 1) || "/";
        return index.get(stripped);
      }
    }
  }

  return undefined;
}

/**
 * Purely lexical containment check (zero filesystem syscalls). Returns the resolved path when it
 * stays within `root`, or `null` when `relPath` attempts to escape `root` (e.g. `..%2f..%2f`).
 */
export function resolveLexicallyWithinRoot(root: string, relPath: string): string | null {
  const rel = relPath.startsWith("/") ? relPath : `/${relPath}`;
  const resolved = path.resolve(root, `.${rel}`);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

/**
 * Asynchronous S30 containment check: lexical root check followed by `fs.promises.realpath`
 * verification against `realRoot`. Returns `null` when the path escapes or does not exist.
 */
export async function resolveWithinRootAsync(
  root: string,
  relPath: string,
  realRoot: string | null,
): Promise<string | null> {
  const resolved = resolveLexicallyWithinRoot(root, relPath);
  if (!resolved || !realRoot) return null;
  try {
    const realTarget = await fsPromises.realpath(resolved);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

export interface CachedSmallFile {
  readonly buffer: Buffer;
  readonly etag: string;
  readonly size: number;
}

export interface SmallFileCacheOptions {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  /** Optional reader seam for tests; defaults to `fs.promises.readFile`. */
  readFile?: (filePath: string) => Promise<Buffer>;
}

/**
 * Bounded LRU in-memory cache for small immutable build/public files.
 *
 * Entries are keyed by path with no mtime validation or expiry — correctness relies on the
 * production container's `readOnlyRootFilesystem: true` invariant (or immutable build assets).
 * Callers serving writable prerender artifacts (e.g. `NEXT_ENABLE_ADAPTER` or writable local
 * directories where Next's filesystem cache rewrites `.html`/`.rsc`/segment files in place)
 * must bypass this cache.
 *
 * Files at or below `maxFileBytes` are read asynchronously once (single-flight deduplicated
 * across concurrent cold requests), hashed for their strong SHA-1 ETag, and served from memory
 * with zero filesystem syscalls on subsequent hits. Larger files bypass this cache entirely
 * and use async stat + streaming so a large media asset never evicts small JS/CSS chunks.
 */
export function createSmallFileCache(options: SmallFileCacheOptions = {}) {
  const maxFileBytes = Math.max(0, options.maxFileBytes ?? DEFAULT_STATIC_CACHE_MAX_FILE_BYTES);
  const maxTotalBytes = Math.max(0, options.maxTotalBytes ?? DEFAULT_STATIC_CACHE_MAX_BYTES);
  const readFileFn = options.readFile ?? ((filePath: string) => fsPromises.readFile(filePath));
  const entries = new Map<string, CachedSmallFile>();
  const pending = new Map<string, Promise<CachedSmallFile | null>>();
  let currentBytes = 0;

  const insert = (key: string, item: CachedSmallFile): void => {
    if (maxTotalBytes <= 0 || item.size > maxFileBytes || item.size > maxTotalBytes) return;
    const existing = entries.get(key);
    if (existing) {
      currentBytes -= existing.size;
      entries.delete(key);
    }
    while (currentBytes + item.size > maxTotalBytes && entries.size > 0) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = entries.get(oldestKey)!;
      entries.delete(oldestKey);
      currentBytes -= oldest.size;
    }
    if (currentBytes + item.size <= maxTotalBytes) {
      entries.set(key, item);
      currentBytes += item.size;
    }
  };

  const loadPath = async (
    filePath: string,
    onLoaded?: (item: CachedSmallFile) => void,
  ): Promise<CachedSmallFile | null> => {
    const cached = entries.get(filePath);
    if (cached) {
      // Touch LRU order.
      entries.delete(filePath);
      entries.set(filePath, cached);
      return cached;
    }
    const inflight = pending.get(filePath);
    if (inflight) return inflight;

    const load = (async (): Promise<CachedSmallFile | null> => {
      let buffer: Buffer;
      try {
        buffer = await readFileFn(filePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
        throw err;
      }
      const etag = staticAssetEtag(buffer);
      const item: CachedSmallFile = { buffer, etag, size: buffer.length };
      onLoaded?.(item);
      insert(filePath, item);
      return item;
    })();

    pending.set(filePath, load);
    try {
      return await load;
    } finally {
      if (pending.get(filePath) === load) pending.delete(filePath);
    }
  };

  return {
    maxFileBytes,
    maxTotalBytes,
    /** Synchronous LRU hit lookup (zero I/O, zero Promise allocation on warm hits). */
    peek(filePath: string): CachedSmallFile | undefined {
      const cached = entries.get(filePath);
      if (cached) {
        entries.delete(filePath);
        entries.set(filePath, cached);
      }
      return cached;
    },
    getOrLoadPath(filePath: string): Promise<CachedSmallFile | null> {
      return loadPath(filePath);
    },
    getOrLoad(entry: IndexedFileEntry): Promise<CachedSmallFile | null> {
      return loadPath(entry.filePath, (item) => {
        entry.etag = item.etag;
      });
    },
    stats() {
      return {
        entries: entries.size,
        bytes: currentBytes,
        pending: pending.size,
        maxFileBytes,
        maxTotalBytes,
      };
    },
  };
}

export type SmallFileCache = ReturnType<typeof createSmallFileCache>;

export type ByteRangeDecision =
  | { kind: "none" }
  | { kind: "ignore" }
  | { kind: "unsatisfiable" }
  | { kind: "satisfiable"; start: number; end: number };

/**
 * Parse an HTTP `Range` request header for a representation of `size` bytes, matching Next 16.5's
 * bundled `next/dist/compiled/send` (`range-parser` with `{ combine: true }`).
 *
 * Pinned empirically against `next/dist/compiled/send` (see `tests/pool-server/static-file-index.test.ts`):
 * - Only `/^ *bytes=/` headers trigger range parsing; other units (e.g. `items=0-1`) return
 *   `ignore` (plain 200).
 * - Adjacent or overlapping byte ranges (`bytes=0-1,2-3`, `bytes=0-5,3-8`) coalesce; when a
 *   single combined range survives, returns `satisfiable` (206 Partial Content).
 * - Disjoint multi-ranges (`bytes=0-1,5-6`) return `ignore` (plain 200).
 * - Invalid/unsatisfiable `bytes=` specs with no surviving valid range (`bytes=5-2`, `bytes=abc`,
 *   `bytes=-`, `bytes=-0`, past-end ranges, or any `bytes=` range on a 0-byte file) return
 *   `unsatisfiable` (416 with `Content-Range: bytes *\/<size>`).
 */
export function parseByteRange(
  rangeHeader: string | string[] | undefined,
  size: number,
): ByteRangeDecision {
  const raw = Array.isArray(rangeHeader) ? rangeHeader.join(", ") : rangeHeader;
  if (!raw) return { kind: "none" };
  if (!/^ *bytes=/.test(raw)) return { kind: "ignore" };

  const eq = raw.indexOf("=");
  const specs = raw.slice(eq + 1).split(",");
  const parsed: Array<{ start: number; end: number }> = [];

  for (const part of specs) {
    const pieces = part.split("-");
    let start = Number.parseInt(pieces[0] ?? "", 10);
    let end = Number.parseInt(pieces[1] ?? "", 10);
    if (Number.isNaN(start)) {
      start = size - end;
      end = size - 1;
    } else if (Number.isNaN(end)) {
      end = size - 1;
    }
    if (end > size - 1) {
      end = size - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start < 0) {
      continue;
    }
    parsed.push({ start, end });
  }

  if (parsed.length === 0) return { kind: "unsatisfiable" };

  // Coalesce overlapping and adjacent ranges (matching range-parser's `combine: true`).
  const ordered = parsed.slice().sort((a, b) => a.start - b.start);
  const combined: Array<{ start: number; end: number }> = [ordered[0]!];
  for (let i = 1; i < ordered.length; i++) {
    const cur = ordered[i]!;
    const prev = combined[combined.length - 1]!;
    if (cur.start > prev.end + 1) {
      combined.push(cur);
    } else if (cur.end > prev.end) {
      prev.end = cur.end;
    }
  }

  if (combined.length === 1) {
    return { kind: "satisfiable", start: combined[0]!.start, end: combined[0]!.end };
  }
  return { kind: "ignore" };
}

/**
 * Evaluate HTTP `If-Range` against the selected representation's ETag.
 *
 * Matches `next/dist/compiled/send` (`isRangeFresh`): an absent or empty `If-Range` header is
 * treated as fresh (`true`). Non-empty values require a strong quoted ETag match (RFC 9110
 * §13.1.5): weak entity-tags (`W/"..."`), mismatched ETags, or HTTP-date values (static
 * responses intentionally omit `Last-Modified` so OCI layer timestamps do not act as validators)
 * return `false`, causing the caller to ignore `Range` and serve the full 200 response.
 */
export function ifRangeMatches(
  ifRangeHeader: string | string[] | undefined,
  etag: string | null | undefined,
): boolean {
  if (ifRangeHeader === undefined) return true;
  const raw = (Array.isArray(ifRangeHeader) ? ifRangeHeader[0] : ifRangeHeader)?.trim() ?? "";
  if (!raw) return true;
  if (!raw.startsWith('"')) return false;
  if (!etag) return false;
  const normalizedEtag = etag.trim();
  if (!normalizedEtag.startsWith('"')) return false;
  return raw === normalizedEtag;
}

function findHeaderKeyCaseInsensitive(
  headers: Record<string, string | string[]>,
  lowerName: string,
): string | undefined {
  return Object.keys(headers).find((key) => key.toLowerCase() === lowerName);
}

function deleteHeadersCaseInsensitive(
  headers: Record<string, string | string[]>,
  lowerNames: ReadonlySet<string>,
): void {
  for (const key of Object.keys(headers)) {
    if (lowerNames.has(key.toLowerCase())) {
      delete headers[key];
    }
  }
}

const HEADERS_REPLACED_ON_416 = new Set([
  "accept-ranges",
  "cache-control",
  "cache-tag",
  "content-length",
  "content-range",
  "content-type",
]);

/**
 * Whether a `static-assets.json` entry is eligible for HTTP byte-range serving
 * (`Accept-Ranges: bytes`, `206`, `416`), matching `next start`:
 *
 * Next serves ONLY `/_next/static/*` and `public/` files through `send` (which supports byte
 * ranges). Prerendered pages (`prerender: true`) AND auto-static Pages Router HTML / non-prerender
 * `STATIC_FILE` build outputs (e.g. `.next/server/pages/about.html`, `.rsc`, metadata routes) are
 * served through Next's render path (`base-server.ts`) without `Accept-Ranges` or `206`/`416`, so
 * gating by `!asset.prerender` alone is insufficient — restrict ranges strictly to `public/` and
 * `/_next/static/*` origins, plus every file of a static export (`staticExport`), which has no
 * render path at all.
 */
export function isByteRangeEligibleStaticAsset(
  asset: {
    pathname: string;
    filePath: string;
    prerender?: boolean;
    staticExport?: boolean;
    status?: number;
  },
  basePath = "",
): boolean {
  if (asset.prerender) return false;
  // An error document (an export's 404.html / 500.html) answers with its status, never a 206.
  if (asset.status !== undefined && asset.status !== 200) return false;
  // A static export has no render path; every file is served as a static host serves it,
  // including its copies of public/ files listed as `out/<file>` (integration review F2).
  if (asset.staticExport) return true;
  const relFile = asset.filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (relFile.startsWith("public/")) return true;
  if (relFile.startsWith(".next/static/")) return true;
  const unprefixedPath =
    basePath && asset.pathname.startsWith(`${basePath}/`)
      ? asset.pathname.slice(basePath.length)
      : asset.pathname;
  return unprefixedPath.startsWith("/_next/static/");
}

export interface SendStaticFileResponseOptions {
  filePath: string;
  size: number;
  etag: string | null;
  headers: Record<string, string | string[]>;
  /** Status code for the full representation (default 200). Non-200 never serves ranges. */
  status?: number;
  /**
   * Whether to advertise `Accept-Ranges: bytes` and honour `Range` headers (default `true`).
   * Set to `false` for prerendered pages / ISR seeds / RSC variants — `next start` only serves
   * byte ranges for true static files (`public/` and `/_next/static/*`), never rendered pages.
   */
  allowRanges?: boolean;
  /** Cached bytes (from the small-file LRU) to serve 200/206 without disk I/O. */
  cachedBuffer?: Buffer | null;
  /**
   * When `cachedBuffer` is absent and a full 200 body is at or below this threshold, read it
   * asynchronously with `fs.promises.readFile` before `res.end(buf)`.
   */
  streamThresholdBytes?: number;
  /** Headers added only on non-304 success responses (200/206), e.g. `x-vercel-cache: HIT`. */
  extraSuccessHeaders?: Record<string, string>;
}

/**
 * N4: Shared static-file responder used by all three static serve sites (`/_next/static/*`,
 * `servePublicFileFromDisk`, and `dispatch.ts`'s static-asset manifest path).
 *
 * Evaluates `If-None-Match` (304), advertises `Accept-Ranges: bytes` on true static 200-class
 * responses (when `allowRanges !== false`), honours `bytes=` ranges with `next/dist/compiled/send`
 * parity (`206 Partial Content` + `Content-Range`, zero-copy buffer slice or
 * `createReadStream({start,end})`), answers unsatisfiable/invalid `bytes=` ranges with `416` +
 * `Content-Range: bytes *\/<size>` while preserving security headers and stamping a non-cacheable
 * `Cache-Control`, and serves a plain 200 for disjoint multi-range or non-`bytes` `Range` headers.
 */
export async function sendStaticFileResponse(
  req: IncomingMessage,
  res: ServerResponse,
  options: SendStaticFileResponseOptions,
): Promise<void> {
  const {
    filePath,
    size,
    etag,
    headers,
    status = 200,
    allowRanges = true,
    cachedBuffer = null,
    streamThresholdBytes,
    extraSuccessHeaders,
  } = options;

  const responseHeaders: Record<string, string | string[]> = { ...headers };
  const etagKey = findHeaderKeyCaseInsensitive(responseHeaders, "etag");
  const effectiveEtag =
    etagKey !== undefined
      ? Array.isArray(responseHeaders[etagKey])
        ? responseHeaders[etagKey]!.join(", ")
        : (responseHeaders[etagKey] as string)
      : etag;

  let acceptRangesAllowed = allowRanges && status === 200;
  if (acceptRangesAllowed) {
    const existingAcceptRangesKey = findHeaderKeyCaseInsensitive(responseHeaders, "accept-ranges");
    if (existingAcceptRangesKey === undefined) {
      responseHeaders["accept-ranges"] = "bytes";
    } else {
      const existingVal = responseHeaders[existingAcceptRangesKey]!;
      const normalized = (Array.isArray(existingVal) ? existingVal.join(",") : existingVal)
        .trim()
        .toLowerCase();
      if (normalized === "none") {
        acceptRangesAllowed = false;
      }
    }
  }

  if (effectiveEtag && ifNoneMatchMatches(req.headers["if-none-match"], effectiveEtag)) {
    res.writeHead(304, responseHeaders);
    res.end();
    return;
  }

  if (extraSuccessHeaders) {
    Object.assign(responseHeaders, extraSuccessHeaders);
  }

  const rangeDecision: ByteRangeDecision =
    acceptRangesAllowed &&
    (req.method === "GET" || req.method === "HEAD") &&
    req.headers["range"] !== undefined &&
    ifRangeMatches(req.headers["if-range"], effectiveEtag)
      ? parseByteRange(req.headers["range"], size)
      : { kind: "none" };

  if (rangeDecision.kind === "unsatisfiable") {
    // Preserve non-body headers (notably next.config headers() security headers such as
    // X-Frame-Options / CSP merged by servePublicFileFromDisk or dispatch.ts), strip any
    // CDN cache-tag, and stamp Next's uncacheable error Cache-Control + text/plain Content-Type.
    const headers416: Record<string, string | string[]> = { ...responseHeaders };
    deleteHeadersCaseInsensitive(headers416, HEADERS_REPLACED_ON_416);
    headers416["accept-ranges"] = "bytes";
    headers416["cache-control"] = "private, no-cache, no-store, max-age=0, must-revalidate";
    headers416["content-type"] = "text/plain; charset=utf-8";
    headers416["content-range"] = `bytes */${size}`;
    headers416["content-length"] = "0";
    if (effectiveEtag && !findHeaderKeyCaseInsensitive(headers416, "etag")) {
      headers416["etag"] = effectiveEtag;
    }
    res.writeHead(416, headers416);
    res.end();
    return;
  }

  if (rangeDecision.kind === "satisfiable") {
    const { start, end } = rangeDecision;
    const contentLength = end - start + 1;
    const existingClKey = findHeaderKeyCaseInsensitive(responseHeaders, "content-length");
    if (existingClKey && existingClKey !== "content-length") delete responseHeaders[existingClKey];
    const existingCrKey = findHeaderKeyCaseInsensitive(responseHeaders, "content-range");
    if (existingCrKey && existingCrKey !== "content-range") delete responseHeaders[existingCrKey];
    responseHeaders["content-range"] = `bytes ${start}-${end}/${size}`;
    responseHeaders["content-length"] = String(contentLength);
    res.writeHead(206, responseHeaders);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    if (cachedBuffer !== null) {
      res.end(cachedBuffer.subarray(start, end + 1));
      return;
    }
    pipeline(createReadStream(filePath, { start, end }), res, () => undefined);
    return;
  }

  const existingClKey = findHeaderKeyCaseInsensitive(responseHeaders, "content-length");
  if (existingClKey && existingClKey !== "content-length") delete responseHeaders[existingClKey];

  if (
    req.method !== "HEAD" &&
    cachedBuffer === null &&
    size > 0 &&
    streamThresholdBytes !== undefined &&
    size <= streamThresholdBytes
  ) {
    const content = await fsPromises.readFile(filePath);
    responseHeaders["content-length"] = String(content.length);
    res.writeHead(status, responseHeaders);
    res.end(content);
    return;
  }

  responseHeaders["content-length"] = String(size);
  res.writeHead(status, responseHeaders);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  if (cachedBuffer !== null) {
    res.end(cachedBuffer);
    return;
  }
  if (size === 0) {
    res.end();
    return;
  }
  pipeline(createReadStream(filePath), res, () => undefined);
}

export interface ServeIndexedFileOptions {
  smallFileCache: SmallFileCache;
  baseHeaders: Record<string, string | string[]>;
  transformHeaders?: (
    headers: Record<string, string | string[]>,
  ) => Record<string, string | string[]>;
}

/**
 * Serve an already-indexed static or public file asynchronously (GET/HEAD only — caller must
 * apply the 405 method gate first). Returns `false` if the file disappeared on disk.
 */
export async function serveIndexedFile(
  req: IncomingMessage,
  res: ServerResponse,
  entry: IndexedFileEntry,
  options: ServeIndexedFileOptions,
): Promise<boolean> {
  const { smallFileCache, baseHeaders, transformHeaders } = options;

  let etag: string | null = null;
  let size: number;
  let cachedBuffer: Buffer | null = null;

  if (entry.size <= smallFileCache.maxFileBytes) {
    const loaded = await smallFileCache.getOrLoad(entry);
    if (!loaded) return false;
    etag = loaded.etag;
    size = loaded.size;
    cachedBuffer = loaded.buffer;
  } else {
    let stat: Awaited<ReturnType<typeof fsPromises.stat>>;
    try {
      stat = await fsPromises.stat(entry.filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw err;
    }
    if (!stat.isFile()) return false;
    size = stat.size;
    if (entry.etag && stat.size === entry.size && stat.mtimeMs === entry.mtimeMs) {
      etag = entry.etag;
    } else {
      etag = await staticAssetEtagForFileAsync(entry.filePath, stat);
      if (etag !== null && stat.size === entry.size && stat.mtimeMs === entry.mtimeMs) {
        entry.etag = etag;
      }
    }
  }

  let responseHeaders: Record<string, string | string[]> = {
    ...baseHeaders,
    ...(etag !== null ? { etag } : {}),
  };
  if (transformHeaders) {
    responseHeaders = transformHeaders(responseHeaders);
  }

  await sendStaticFileResponse(req, res, {
    filePath: entry.filePath,
    size,
    etag,
    headers: responseHeaders,
    cachedBuffer,
  });
  return true;
}
