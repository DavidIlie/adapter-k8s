import { resolveRoutes, responseToMiddlewareResult } from "@next/routing";
import { createRetentionReader } from "../retention.js";
import type { RoutingManifest } from "../types.js";
import { invokeNodeMiddleware } from "../next-runtime/middleware-entrypoint.js";
import { enforceGoProxyTerminalResult, type GoProxyInvoker } from "../next-runtime/go-proxy.js";
import { resolveNextDistDir } from "../next-runtime/dist-dir.js";
import type { ProcessingResponse, HeaderValue } from "./ext-proc-types.js";
import {
  buildImmediateResponse,
  buildHeaderMutationResponse,
  type HeaderMutationEntry,
} from "./response-builders.js";
import {
  applyRewriteSignalHeaders,
  computeRewriteInvocation,
  computeRewriteSignalHeaders,
  errorDocumentStatus,
  evaluateBeforeMiddlewarePhase,
  isSameDeploymentRewrite,
  resolveRoutesWithProvenance,
  type RoutingEngine,
  fitsPoolHeaderBudget,
  getRscConfig,
  grantsSharedCacheFreshness,
  isRscRequest,
  lookupPool,
  manifestNextConfig,
  matchesMiddleware,
  middlewareAuthoredRedirect,
  normalizeResolvedRedirect,
  parseRequestUrl,
  prepareRequest,
  resolveOutputPathname,
  resolveRscOutput,
  rscCacheBustingUnvalidated,
  sanitizeRouteMatches,
  serializeHeaderMap,
  coalesceWireHeaderBytes,
  computeDispatchProof,
  type ProofFieldValue,
  buildProofHeaderNames,
  EDGE_STRIPPED_REQUEST_HEADERS,
  EDGE_STRIPPED_REQUEST_HEADERS_SET,
  isForwardableMiddlewareResponseHeader,
  INTERNAL_DISPATCH_HEADERS_SET,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_FORWARDED_HOST_HEADER,
  PROOF_COVERED_CONTEXT_HEADERS,
  resolveForwardedHost,
  resolveForwardedProtocol,
  routeGraphUsesPreviewPlaceholder,
  validatedForwardedProtocolValue,
  validatedHostToken,
} from "../routing-common.js";

type LoadedModule = Record<string, unknown>;

const EMPTY_BUFFER = Buffer.alloc(0);
const SLASH_BUFFER = Buffer.from("/", "latin1");
const NOOP_INVOKE_MIDDLEWARE = async () => ({});
// Placeholder stream passed into resolveRoutesWithProvenance; `routingEngine` substitutes a fresh
// closed ReadableStream before invoking `@next/routing`.
const INERT_REQUEST_BODY = null as unknown as ReadableStream<Uint8Array>;

function makeClosedRequestBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.close();
    },
  });
}

/** The `x-mw-evaluated` vocabulary (routing-common.ts MW_EVALUATED_TRUSTED recognizes the
 * first three; `error` deliberately does not authorize the pool to skip middleware). */
type MwEvaluated = "ran" | "skip-nomatch" | "none" | "error";

/** N6: the largest middleware-authored body this tier buffers into an immediate response. */
export const MIDDLEWARE_BODY_EDGE_LIMIT = 1024 * 1024;
/** N6: how long this tier waits for a middleware-authored body to END before handing off. */
export const MIDDLEWARE_BODY_EDGE_DEADLINE_MS = 1000;

/**
 * Read a middleware-authored body into memory only if it is small and finishes promptly.
 * Returns undefined (after cancelling the stream) when it exceeds MIDDLEWARE_BODY_EDGE_LIMIT, does
 * not end within MIDDLEWARE_BODY_EDGE_DEADLINE_MS, or the request is shed; the caller then hands
 * the request to the pool, which streams it.
 */
export async function readBoundedMiddlewareBody(
  res: Response,
  shedSignal?: AbortSignal | null,
  limit = MIDDLEWARE_BODY_EDGE_LIMIT,
  deadlineMs = MIDDLEWARE_BODY_EDGE_DEADLINE_MS,
): Promise<Uint8Array | undefined> {
  if (!res.body) return new Uint8Array(0);
  const declared = Number(res.headers.get("content-length"));
  const reader = res.body.getReader();
  if (Number.isFinite(declared) && declared > limit) {
    void reader.cancel().catch(() => {});
    return undefined;
  }
  if (shedSignal?.aborted) {
    void reader.cancel().catch(() => {});
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const expired = new Promise<"expired">((resolve) => {
    const finish = () => resolve("expired");
    timer = setTimeout(finish, deadlineMs);
    if (shedSignal) {
      onAbort = finish;
      shedSignal.addEventListener("abort", finish, { once: true });
    }
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), expired]);
      if (next === "expired") {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(next.value);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (shedSignal && onAbort) shedSignal.removeEventListener("abort", onAbort);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Abort-shaped errors raised by the request-shed signal: AbortSignal.timeout()
// aborts with a DOMException named "TimeoutError", a manual controller.abort()
// yields "AbortError", and middleware (e.g. a fetch wrapper) may re-wrap either —
// so also check `cause` one level deep for the same shapes.
function isAbortError(err: unknown): boolean {
  const hasAbortName = (e: unknown): boolean =>
    typeof e === "object" &&
    e !== null &&
    ((e as { name?: unknown }).name === "AbortError" ||
      (e instanceof DOMException && e.name === "TimeoutError"));
  return hasAbortName(err) || hasAbortName((err as { cause?: unknown } | null | undefined)?.cause);
}

// Does a Cookie header carry a cookie with this exact name (any value)?
function hasCookie(cookieHeader: string | null, name: string): boolean {
  if (!cookieHeader) return false;
  let start = 0;
  while (start <= cookieHeader.length) {
    const semi = cookieHeader.indexOf(";", start);
    const end = semi === -1 ? cookieHeader.length : semi;
    const eq = cookieHeader.indexOf("=", start);
    const keyEnd = eq === -1 || eq > end ? end : eq;
    if (cookieHeader.slice(start, keyEnd).trim() === name) return true;
    if (semi === -1) break;
    start = semi + 1;
  }
  return false;
}

// The resolved response headers (next.config `headers()` + middleware response headers) and the
// middleware's final REQUEST header set are both carried as one JSON internal header each. The
// pool applies the former to the RESPONSE (dispatch.ts merges resolvedHeaders via a writeHead
// wrapper) and the latter over `req.headers`. Emitting either as individual request-header
// mutations — as this handler used to for the response set — both drops them (they never reach
// the response) and leaks their values into the upstream request under their real names.
// The wire shape is the SHARED serializeHeaderMap (routing-common.ts), which the pool's
// parseResolvedHeaders reads back.

// N18 (SECURITY). Almost every response is authored by a pool, which owns the forced-cache
// verdict (pool-server/index.ts + cache-policy.ts) and therefore enforces the RSC
// `_rsc`-validation invariant for the whole dataplane. Two response classes never touch a pool:
// a middleware-authored body and a rule/middleware redirect, both returned from here as ext_proc
// IMMEDIATE responses with their headers copied verbatim from the middleware `Response` /
// next.config `headers()` verdict. Those headers can carry a shared-cacheable Cache-Control, so
// an unvalidated RSC request could still mint a storable entry. Downgrade it here.
//
// Narrow on purpose: only a Cache-Control that actually grants a shared cache an unrevalidated
// window is replaced. We do NOT stamp `no-store` onto responses that had no Cache-Control —
// Cloud CDN runs USE_ORIGIN_HEADERS (it stores nothing without an explicit directive), so adding
// a header there would change observable behavior for zero security gain. Never 307s: same
// fail-safe reasoning as routing-common.ts `rscCacheBustingUnvalidated`.
function withRscCacheBustingGuard(
  headers: Record<string, string>,
  unvalidatedRscRequest: boolean,
): Record<string, string> {
  if (!unvalidatedRscRequest) return headers;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== "cache-control") continue;
    if (grantsSharedCacheFreshness(headers[key]!)) headers[key] = "no-store";
  }
  return headers;
}

/**
 * S4 (SECURITY). The middleware-covered cache invariant, applied to the responses THIS tier
 * authors — the same rule the pool enforces in cache-policy.ts, which this tier was missing.
 *
 * A middleware-authored body or a middleware/rule redirect is by definition a
 * middleware-covered response, and the extension is POST-cache on the GXLB
 * (docs/superpowers/plans/gcp-edge-compute-cdn-findings.md). So any positive shared-cache
 * freshness on it hands Cloud CDN a window in which it serves that response to OTHER users
 * without the callout running at all: a cookie-dependent middleware response with
 * `public, s-maxage=600` and no Set-Cookie became a 600-second cross-user leak. The pool
 * refuses exactly this via explicitCacheControlWins → grantsSharedCacheFreshness; the two
 * tiers must not disagree about the same invariant.
 *
 * `no-cache` (not `no-store`), matching the pool's forced default for a middleware-covered
 * route: it keeps the response storable-but-revalidated, so every use still reaches the
 * extension, while staying as close as possible to what the app asked for. Values that
 * already force revalidation or uncacheability (`no-store`, `no-cache`, `private`,
 * `max-age=0`) do not grant freshness and are kept verbatim — including the `no-store` the
 * RSC guard above may have just stamped. A response with NO Cache-Control is left alone:
 * Cloud CDN runs USE_ORIGIN_HEADERS and stores nothing without an explicit directive, so
 * adding a header there would change observable behavior for zero security gain.
 */
function withMiddlewareCachePolicy(headers: Record<string, string>): Record<string, string> {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== "cache-control") continue;
    if (grantsSharedCacheFreshness(headers[key]!)) headers[key] = "no-cache";
  }
  return headers;
}

/**
 * Collect the dispatch-proof-covered subset of `mutations`, normalizing header names to lowercase
 * so a future mixed-case `setDispatch` key can never silently drop out of the signed transcript.
 */
export function collectCoveredDispatchMutations(
  mutations: readonly HeaderMutationEntry[],
): Record<string, ProofFieldValue> {
  const covered: Record<string, ProofFieldValue> = {};
  for (let i = 0; i < mutations.length; i++) {
    const m = mutations[i]!;
    // A0-DP-2: a mutation value is a JS string this tier authored, and Envoy carries it in
    // the proto3 `string` field of HeaderValue — so the octets that reach the pool are its
    // UTF-8 encoding, which is exactly what a `string` ProofFieldValue means. (These are the
    // values that made the divergence reachable with ordinary traffic: `x-invoke-query`
    // carries percent-DECODED query values and `x-mw-request-headers` carries whatever
    // middleware set, both via plain JSON.stringify, which does not \u-escape non-ASCII.)
    const lowerKey = m.key.toLowerCase();
    if (INTERNAL_DISPATCH_HEADERS_SET.has(lowerKey)) {
      covered[lowerKey] = m.value;
    }
  }
  return covered;
}

export interface RequestHandlerOptions {
  timeoutMs?: number;
  /** Optional route-resolver override for unit tests; production always uses CompiledRoutingIndex. */
  resolveRoutes?: typeof resolveRoutes;
  /**
   * Trust an incoming `x-forwarded-host` from a proxy/CDN in front of the cluster ingress.
   * Defaults to `ADAPTER_K8S_TRUST_FORWARDED_HOST` when set, else `manifest.trustForwardedHost === true`.
   */
  trustForwardedHost?: boolean;
  /**
   * Runner for a `proxy.go` build (`manifest.middleware.runtime === "go"`). Required for such a
   * manifest: the handler refuses to be created without it.
   */
  goProxy?: GoProxyInvoker;
}

export function createRequestHandler(
  manifest: RoutingManifest,
  middlewareModule: LoadedModule | null,
  opts?: RequestHandlerOptions,
) {
  // Shared secret authenticating the internal dispatch headers to the pool. Present in GKE
  // (injected from a Secret); absent in emulate/tests, where the pool trusts nothing over the
  // wire and re-resolves locally. Read once — the deployment env is fixed for the process.
  const internalSecret = process.env.INTERNAL_HEADER_SECRET || undefined;
  const retentionFile = process.env.ADAPTER_K8S_RETENTION_FILE || undefined;
  const retainedBuild =
    retentionFile && internalSecret
      ? createRetentionReader({
          buildId: manifest.buildId,
          secret: internalSecret,
          file: retentionFile,
        })
      : undefined;
  // The build-derived request headers the dispatch proof must bind (see buildProofHeaderNames):
  // the middleware-matcher inputs, because `matchesMiddleware` below derives the `x-mw-evaluated`
  // verdict from them (so a proof that left them unbound could be lifted from a `skip-nomatch`
  // request onto one the matcher DOES cover), and the RSC negotiation headers, because they pick
  // the `x-output-id` variant the pool dispatches. Derived once from the build's manifest — the
  // pool derives the identical list from its copy of the same manifest.
  const proofHeaderNames = buildProofHeaderNames(manifest);
  const proofWireHeaderNames: readonly string[] = [
    ...PROOF_COVERED_CONTEXT_HEADERS,
    ...proofHeaderNames,
  ];
  const proofWireHeaderNamesSet = new Set<string>(proofWireHeaderNames);
  const rscConfig = getRscConfig(manifest);
  const nextConfig = manifestNextConfig(manifest);
  const i18nLocales = (manifest.i18n as { locales?: string[] } | null | undefined)?.locales;
  const runtimeDistDir = resolveNextDistDir(process.cwd(), manifest.distDir).absolute;
  const poolOnlyEdgeMiddleware = manifest.middleware?.runtime === "edge";
  // A `proxy.go` build has no module to import: the proxy is a separate executable. Refuse to
  // build a handler that would route such a manifest with nothing to run — every request would
  // otherwise resolve as if the app had no proxy and carry a trusted verdict to the pool.
  const goProxy = manifest.middleware?.runtime === "go" ? opts?.goProxy : undefined;
  if (manifest.middleware?.runtime === "go" && !goProxy) {
    throw new Error(
      'Routing manifest declares a Go proxy (middleware.runtime "go") but no Go proxy runner ' +
        "was provided. Refusing to route without the proxy the build requires.",
    );
  }
  const hasMiddlewareRunner = goProxy !== undefined || middlewareModule !== null;
  // P1. Routes gated on the (redacted) preview id — Next's `fallback: false` draft-mode routes —
  // cannot be evaluated here; see routeGraphUsesPreviewPlaceholder.
  const draftModeRoutesNeedPool = routeGraphUsesPreviewPlaceholder(manifest.routeGraph);
  // Per-request budget mirrored from the server's withTimeout shed — when it fires,
  // this signal aborts so middleware awaiting a slow upstream is actually cancelled
  // instead of racing a shed response it can no longer influence. 0 disables.
  const timeoutMs = opts?.timeoutMs ?? 0;
  const resolveRoutesFn = opts?.resolveRoutes ?? resolveRoutes;
  const trustForwardedHost =
    opts?.trustForwardedHost ??
    (process.env.ADAPTER_K8S_TRUST_FORWARDED_HOST !== undefined
      ? process.env.ADAPTER_K8S_TRUST_FORWARDED_HOST === "1"
      : manifest.trustForwardedHost === true);
  const routingEngine: RoutingEngine = (params, extraPathnames) =>
    resolveRoutesFn({
      ...params,
      requestBody: makeClosedRequestBody(),
      pathnames: extraPathnames?.length
        ? [...params.pathnames, ...extraPathnames]
        : params.pathnames,
    });

  return async function handleRequest(
    requestHeaders: HeaderValue[],
    // Internal (trailing-slash retry only): the shed signal of the ORIGINAL request,
    // so the retry spends the remaining budget instead of minting a fresh full window
    // while the server-side withTimeout keeps the original clock.
    inheritedShedSignal?: AbortSignal,
    // Internal (trailing-slash retry only). N40: middleware ALREADY ran in the first pass —
    // it is the same request with the same verdict, so re-invoking it violates Next's
    // single-pass middleware contract (duplicated Set-Cookie, duplicated waitUntil/after()
    // side effects, doubled latency inside the ext_proc budget, and a second consume of the
    // same body stream). pool-server/resolve.ts refuses for exactly this reason
    // (`middlewareAlreadyRan`); this tier used to re-enter blind. The first pass's
    // `x-mw-evaluated` verdict rides along so the retry stamps what was actually determined
    // instead of the pessimistic `error`, which would just move the double execution to the
    // pool.
    //
    // N40b (SECURITY). So do the first pass's MUTATED REQUEST HEADERS. Inheriting the verdict
    // without them reintroduced exactly the bypass N40 closed, on this one path: the retried
    // response stamped a trusted `x-mw-evaluated: ran` while `middlewareRequestHeaders` was
    // re-initialized to undefined, so the pool skipped its own middleware AND kept the ORIGINAL
    // client headers — an auth middleware's header deletion / credential injection silently
    // undone by a trailing-slash retry. The verdict and the header set are two halves of one
    // fact and must travel together.
    retry?: {
      middlewareAlreadyRan: true;
      mwEvaluated: MwEvaluated;
      middlewareRequestHeaders?: Headers | undefined;
      // N40c (SECURITY/AVAILABILITY). The `:path` of the ORIGINAL request — the target the POOL
      // will actually see. See `wireTarget` below: the retry recursion resolves against a
      // REWRITTEN `:path`, but nothing ever mutates `:path` on the wire, so the dispatch proof
      // must be signed with this value and not with the recursion's own view of the target.
      // OCTETS, not a string (A0-DP-2): this is a proof input, and the two tiers decode the
      // target's bytes differently (Envoy raw_value is UTF-8, the pool's `req.url` is latin1).
      wireTarget: Buffer;
    },
  ): Promise<ProcessingResponse> {
    // Single pass over `requestHeaders`:
    //  1. Extract pseudo-headers (`:path`, `:method`, `:scheme`, `:authority`) and wire bytes.
    //  2. Populate the sanitized Fetch `Headers` (excluding pseudo-headers and every entry in
    //     EDGE_STRIPPED_REQUEST_HEADERS_SET so spoofed dispatch/control/revalidation headers
    //     never reach resolveRoutes or middleware).
    //  3. Capture raw wire octets (A0-DP-2) for `host` (authority fallback) and every proof-covered
    //     context/matcher header in one pass — zero follow-up linear scans.
    //  4. Accumulate `survivingClientHeaderBytes` for the pool header-budget guard (N40b): every
    //     key in EDGE_STRIPPED_REQUEST_HEADERS is always either overwritten by `mutations` or
    //     listed in `removeHeaders`, so all other incoming headers survive intact.
    const headers = new Headers();
    let unrepresentableHeader = false;
    let rawPath: string | undefined;
    let rawPathBytes: Buffer | undefined;
    let seenPath = false;
    let methodStr: string | undefined;
    let seenMethod = false;
    let schemeStr: string | undefined;
    let seenScheme = false;
    let authorityPseudoBytes: Buffer | undefined;
    let seenAuthority = false;
    let firstHostBytes: Buffer | undefined;
    let rawForwardedHost: string[] | undefined;
    let rawForwardedProto: string[] | undefined;
    let survivingClientHeaderBytes = 0;
    let proofWireSingle: Map<string, Buffer> | undefined;
    let proofWireMulti: Map<string, Buffer[]> | undefined;

    for (let i = 0; i < requestHeaders.length; i++) {
      const h = requestHeaders[i]!;
      const key = h.key;
      const isPseudo = key.charCodeAt(0) === 0x3a; /* : */
      const hasNonEmptyValue = Boolean(h.value);
      const valBytes =
        h.value !== undefined
          ? Buffer.byteLength(h.value, "utf8")
          : h.rawValue !== undefined
            ? h.rawValue.length
            : 0;

      if (isPseudo) {
        survivingClientHeaderBytes += Buffer.byteLength(key, "utf8") + valBytes + 4;
        if (!seenPath && key === ":path") {
          seenPath = true;
          if (hasNonEmptyValue) {
            rawPath = h.value;
            rawPathBytes = h.rawValue ?? Buffer.from(h.value!, "utf8");
          } else if (h.rawValue) {
            rawPath = h.rawValue.toString("utf-8");
            rawPathBytes = h.rawValue;
          }
        } else if (!seenMethod && key === ":method") {
          seenMethod = true;
          if (hasNonEmptyValue) methodStr = h.value;
          else if (h.rawValue) methodStr = h.rawValue.toString("utf-8");
        } else if (!seenScheme && key === ":scheme") {
          seenScheme = true;
          if (hasNonEmptyValue) schemeStr = h.value;
          else if (h.rawValue) schemeStr = h.rawValue.toString("utf-8");
        } else if (!seenAuthority && key === ":authority") {
          seenAuthority = true;
          if (h.rawValue) authorityPseudoBytes = h.rawValue;
          else if (hasNonEmptyValue) authorityPseudoBytes = Buffer.from(h.value!, "utf8");
        }
        continue;
      }

      const lowerKey = key.toLowerCase();

      // Capture raw wire octets (A0-DP-2) for `host` (singleton in Node's parser: first wins)
      // and any proof-covered wire header before string decoding.
      if (lowerKey === "host" && firstHostBytes === undefined) {
        firstHostBytes =
          h.rawValue ?? (hasNonEmptyValue ? Buffer.from(h.value!, "utf8") : EMPTY_BUFFER);
      }
      if (internalSecret && proofWireHeaderNamesSet.has(lowerKey)) {
        const wireBuf =
          h.rawValue ?? (hasNonEmptyValue ? Buffer.from(h.value!, "utf8") : EMPTY_BUFFER);
        if (proofWireMulti?.has(lowerKey)) {
          proofWireMulti.get(lowerKey)!.push(wireBuf);
        } else if (proofWireSingle?.has(lowerKey)) {
          proofWireMulti ??= new Map();
          proofWireMulti.set(lowerKey, [proofWireSingle.get(lowerKey)!, wireBuf]);
        } else {
          proofWireSingle ??= new Map();
          proofWireSingle.set(lowerKey, wireBuf);
        }
      }

      // Ingress hygiene: strip the whole internal dispatch vocabulary, credentials, private
      // Next controls, and revalidation headers before anything sees them.
      if (EDGE_STRIPPED_REQUEST_HEADERS_SET.has(lowerKey)) continue;

      // Capture raw forwarding headers separately so in-memory `headers` receives the normalized
      // values below instead of raw client values. Still count their wire bytes in
      // `survivingClientHeaderBytes`: this tier never mutates or removes `X-Forwarded-*` on egress
      // (GKE Service Extensions traffic callouts prohibit manipulating `X-Forwarded*` headers), so
      // these incoming wire bytes survive to the pool and count toward Node's 16 KiB header limit.
      if (lowerKey === "x-forwarded-host" || lowerKey === "x-forwarded-proto") {
        survivingClientHeaderBytes += Buffer.byteLength(key, "utf8") + valBytes + 4;
        const strVal =
          h.value !== undefined
            ? h.value
            : h.rawValue !== undefined
              ? h.rawValue.toString("utf-8")
              : "";
        if (lowerKey === "x-forwarded-host") {
          (rawForwardedHost ??= []).push(strVal);
        } else {
          (rawForwardedProto ??= []).push(strVal);
        }
        continue;
      }

      if (!unrepresentableHeader) {
        const strVal =
          h.value !== undefined
            ? h.value
            : h.rawValue !== undefined
              ? h.rawValue.toString("utf-8")
              : "";
        try {
          headers.append(key, strVal);
        } catch {
          // N1 (R2) + E1: `Headers` accepts only ByteStrings (<= U+00FF), so raw UTF-8 cookies
          // (`Cookie: name=日本`, `theme=🌙`) or invalid UTF-8 octets throw. Record the flag
          // and keep scanning so `:path`/`:authority`/`host` are still extracted for the 400
          // target validation below; valid-target requests then hand off to the pool untrusted
          // instead of throwing 500.
          unrepresentableHeader = true;
        }
      }
      survivingClientHeaderBytes += Buffer.byteLength(key, "utf8") + valBytes + 4;
    }

    const resolvedRawPath = rawPath ?? "/";
    // N40c (SECURITY/AVAILABILITY). The request target the POOL will read back as `req.url`, and
    // therefore the only target the dispatch proof may be signed with.
    //
    // It is NOT always `resolvedRawPath`. The trailing-slash/i18n retry below recurses into this
    // handler with a header list whose `:path` is replaced by the retried (locale-prefixed) URL, so
    // the recursion resolves the real target — but the mutation response deliberately never mutates
    // `:path` (the public target is preserved for the client; the rewrite travels in
    // `x-invoke-path`), so Envoy forwards the ORIGINAL target upstream. Signing the recursion's
    // own `:path` therefore produced a transcript the pool could never reproduce: EVERY retried
    // request failed verification, the pool silently stripped the dispatch vocabulary and
    // re-resolved locally, and middleware ran a second time — the exact double execution the
    // retry's `middlewareAlreadyRan` plumbing (N40) exists to prevent, on every i18n build whose
    // root resolves through the internal 308 artifact.
    const wireTarget = retry?.wireTarget ?? rawPathBytes ?? SLASH_BUFFER;
    const method = methodStr ?? "GET";
    // Raw authority, absence preserved: the dispatch proof covers it (the pool reads the same
    // value as `Host`, which Envoy writes from `:authority`), and ABSENT is a distinct covered
    // value from any present one. `:authority` is the HTTP/2-normalized form Envoy hands ext_proc;
    // the `host` fallback is for a caller that only sets the HTTP/1.1 spelling. The proof is
    // signed from the OCTETS (A0-DP-2); the decoded string below is what routing parses.
    const rawAuthorityBytes = authorityPseudoBytes ?? firstHostBytes;
    const rawAuthority = rawAuthorityBytes?.toString("utf-8");
    const authority = rawAuthority ?? "localhost";
    // N10/N40 (SECURITY). Both tiers parse the request target through the SHARED
    // parseRequestUrl: the authority comes from `:authority`/Host and NEVER from the target
    // (so `//evil.example/x` stays a PATH and the shared repeated-slash 308 normalizes it),
    // and an authority that is not a bare host — `evil.com/foo`, `user@evil` — is REJECTED
    // instead of being spliced in verbatim. This tier used to interpolate `:authority`
    // straight into a template string, so attacker path segments reached detectDomainLocale,
    // `has: { type: "host" }` matcher gating and the redirect same-origin test. Envoy should
    // reject such an `:authority` upstream — this is defense-in-depth, and the parity is what
    // routing-common.ts exists for.
    let url: URL;
    try {
      url = parseRequestUrl(resolvedRawPath, authority);
    } catch {
      // A malformed authority is the client's own protocol error, not a 500. Matches the
      // pool's 400 for the same input (pool-server/index.ts). Evaluated BEFORE the N1
      // unrepresentable-header hand-off below (E1) so a bad target always answers 400.
      return buildImmediateResponse(400, { "content-type": "text/plain; charset=utf-8" });
    }

    // Shared forwarding-header boundary (routing-common.ts):
    //   • Default (`trustForwardedHost: false`): normalize in-memory `x-forwarded-host` from
    //     `:authority` so edge routing, middleware, and edge redirects never see a spoofed client
    //     `x-forwarded-host`. `X-Forwarded-*` headers are NOT mutated on egress (GKE Service
    //     Extensions traffic callouts prohibit manipulating `X-Forwarded*`); the pool trust
    //     boundary always enforces the wire `x-forwarded-host` rewrite on every request (including
    //     all hand-off paths below).
    //   • Opt-in (`trustForwardedHost: true`): honor a valid leftmost `x-forwarded-host` from an
    //     outer trusted proxy/CDN, falling back to `:authority` if absent or malformed. When the
    //     effective host differs from `:authority`, carry it to the pool inside the dispatch proof
    //     via `INTERNAL_FORWARDED_HOST_HEADER`.
    //   • Scheme: only populate in-memory
    //     `x-forwarded-proto` when the wire actually carried a valid LB witness. Never synthesize
    //     `x-forwarded-proto` from `:scheme` into `headers` — `headers` flows into edge middleware
    //     and `x-mw-request-headers` (which is signed into the dispatch proof and applied at the
    //     pool), so inventing it here would make the pool observe a protocol the wire never
    //     carried while non-middleware requests derive their scheme from the pool's own socket.
    //     `:scheme` still informs the edge's own `url.protocol` for immediate edge redirects.
    const wireForwardedProto = validatedForwardedProtocolValue(rawForwardedProto);
    const effectiveScheme =
      wireForwardedProto ??
      resolveForwardedProtocol({ forwardedProto: undefined, fallbackScheme: schemeStr }) ??
      "https";
    const canonicalAuthority = validatedHostToken(rawAuthority, wireForwardedProto);
    const effectiveHost = resolveForwardedHost({
      host: rawAuthority,
      forwardedHost: rawForwardedHost,
      trustForwardedHost,
      protocol: wireForwardedProto,
    });
    url = parseRequestUrl(resolvedRawPath, effectiveHost ?? authority, effectiveScheme);
    // The in-memory header must carry the token the POOL will derive. Without a wire witness the
    // pool falls back to `http` (poolRequestProtocol) and strips `:80`; canonicalize under the same
    // scheme here so edge middleware and the pool never see `app.example.com:80` vs
    // `app.example.com` for one request. The edge URL
    // above keeps the unstripped token.
    const headerHost =
      wireForwardedProto !== undefined
        ? effectiveHost
        : resolveForwardedHost({
            host: rawAuthority,
            forwardedHost: rawForwardedHost,
            trustForwardedHost,
            protocol: "http",
          });
    if (headerHost !== undefined) {
      headers.set("x-forwarded-host", headerHost);
    }
    if (wireForwardedProto !== undefined) {
      headers.set("x-forwarded-proto", wireForwardedProto);
    }

    // N1 (R2): `Headers` accepts only ByteStrings, but a browser sends non-ASCII cookie values as
    // raw UTF-8 (`Cookie: name=日本`, `theme=🌙`) and Envoy forwards those octets in `raw_value`.
    // Decoded as UTF-8 they exceed U+00FF and `headers.append` throws; with middleware the tier is
    // fail-closed, so that browser got a 500 on EVERY request while `next start` (and our own pool,
    // which decodes header octets as latin1) served it. Hand such requests to the pool untrusted
    // instead — the same backstop as body-carrying and over-budget requests: the pool runs the
    // complete resolution, middleware included. Switching this decode to latin1 is NOT the fix:
    // `x-mw-request-headers` is re-encoded as UTF-8 on egress, so values would arrive double-encoded.
    if (unrepresentableHeader) {
      return buildHeaderMutationResponse([], [...EDGE_STRIPPED_REQUEST_HEADERS]);
    }

    // A retained request must be resolved with that build's middleware and route table.
    // Clear every verdict so the stable origin performs the authenticated retention hop.
    if (
      retainedBuild &&
      (await retainedBuild(
        url,
        method,
        headers.get("x-deployment-id") ?? undefined,
        headers.get("next-action") ?? undefined,
      ))
    ) {
      return buildHeaderMutationResponse([], [...EDGE_STRIPPED_REQUEST_HEADERS]);
    }

    // Edge middleware requires Next's sandbox, which only the pool runtime owns today. Do not
    // import the edge bundle as a Node module and do not stamp `none`: clear the whole internal
    // vocabulary and let the pool perform the complete resolution with its sandbox.
    if (poolOnlyEdgeMiddleware) {
      return buildHeaderMutationResponse([], [...EDGE_STRIPPED_REQUEST_HEADERS]);
    }

    // P1. A request presenting the draft-mode cookie may match a route this build gates on the
    // preview id (`fallback: false` pages render ungenerated paths in draft mode). This tier never
    // holds the id — the manifest carries an unmatchable placeholder instead — so resolving here
    // would route a legitimate draft request as if it were not one, and stamp that verdict as
    // trusted. Hand it to the pool untrusted, exactly like the edge-middleware case above: the pool
    // restores the id from its image, validates the cookie, and runs middleware itself. Requests
    // presenting the cookie (valid or not) skip edge resolution and pay one resolution in the pool.
    if (draftModeRoutesNeedPool && hasCookie(headers.get("cookie"), "__prerender_bypass")) {
      return buildHeaderMutationResponse([], [...EDGE_STRIPPED_REQUEST_HEADERS]);
    }

    // N18 (SECURITY): does this request's `_rsc` authenticate its RSC headers? Read off the
    // ORIGINAL public URL and the client's own headers, before prepareRequest can rewrite either.
    // Only consulted for the immediate responses this tier authors itself (see
    // withRscCacheBustingGuard); pool-bound requests are enforced by the pool, which is the tier
    // that owns Cache-Control and is the only one every request reaches.
    const unvalidatedRscRequest =
      (method === "GET" || method === "HEAD") &&
      rscCacheBustingUnvalidated({
        header: (name) => headers.get(name) ?? undefined,
        searchParams: url.searchParams,
        rsc: rscConfig,
      });

    // Shared request normalization (decode-400, slash-collapse 308, locale
    // prefixing) — one sequence with the pool resolver (routing-common.ts).
    const prep = prepareRequest(url, headers, manifest);
    if (prep.kind === "error") {
      return buildImmediateResponse(prep.status, { "content-type": "text/plain; charset=utf-8" });
    }
    if (prep.kind === "redirect") {
      return buildImmediateResponse(prep.status, { location: prep.url.toString() });
    }
    const resolveUrl = prep.url;
    // Fallback pathname for dispatch when resolution yields none. NEVER the raw
    // :path — that includes the query string, so "?x=1" would leak into the
    // x-output-id/x-upstream-pool derivation. resolveUrl is the prepared
    // (locale-prefixed) URL, matching the pool resolver's url.pathname fallback.
    const fallbackPathname = resolveUrl.pathname;

    // x-nextjs-data is a client hint, not proof of a data request — Next only
    // honors it after the URL matches the build-scoped /_next/data protocol.
    // Mirrors the pool resolver (resolve.ts): drop it for non-data requests.
    if (prep.isDataRequest) headers.set("x-nextjs-data", "1");
    else headers.delete("x-nextjs-data");

    // The shed signal handed to middleware: aborts when the per-request budget
    // expires (server.ts's withTimeout shed uses the same budget), so middleware
    // awaiting a slow upstream is actually cancelled instead of racing a shed
    // response it can no longer influence. Lazily constructed only when middleware
    // actually runs (`retainedBuild` is memory-cached, so pre-middleware work is
    // sub-millisecond and non-middleware/skip-nomatch requests allocate no timer).
    let shedSignal: AbortSignal | undefined = inheritedShedSignal;
    const getShedSignal = (): AbortSignal | undefined =>
      (shedSignal ??= timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined);

    // Body-capable requests (non-GET/HEAD) with middleware are NOT resolved at the edge: the
    // header-phase ext_proc callout never sees the request body, so body-reading middleware
    // would decide on an empty body. Instead we hand off to the pool's Phase-1 resolver, which
    // has the real buffered body. Crucially we do NOT just pass through — we CLEAR every
    // internal dispatch header (no secret, so the pool wouldn't trust them anyway, but this is
    // the first line of defense) so a client can't smuggle a spoofed x-output-id past the
    // extension and have the pool dispatch straight to a handler, bypassing middleware auth.
    // No secret is added, so the pool treats the request as untrusted → runs Phase 1.
    if (hasMiddlewareRunner && method !== "GET" && method !== "HEAD") {
      return buildHeaderMutationResponse([], [...EDGE_STRIPPED_REQUEST_HEADERS]);
    }

    let middlewareResponse: Response | undefined;
    let middlewareRewriteStatus: number | undefined;
    // N40 (SECURITY). Captures the mutated request headers from responseToMiddlewareResult —
    // the x-middleware-override-headers / x-middleware-request-* / x-middleware-set-cookie
    // verdict resolved into one authoritative REPLACEMENT set. Transported to the pool as
    // `x-mw-request-headers` (secret-gated) so Phase 2 installs it the same way Phase 1 does.
    // N40b: SEEDED FROM THE RETRY, whose first pass already produced this set — see the `retry`
    // parameter. It is not re-derivable on that path (middleware deliberately does not run
    // again), so dropping it here is a silent bypass, not a missed optimization.
    let middlewareRequestHeaders: Headers | undefined = retry?.middlewareRequestHeaders;
    // Fail CLOSED on middleware throw — see pool-server/resolve.ts. A crashing
    // middleware must 500, not silently emit trusted dispatch headers that let
    // the request bypass the auth/redirects/rewrites middleware implements.
    let middlewareThrew = false;
    // Positive record of what the middleware STAGE actually did, stamped to `x-mw-evaluated`
    // so the pool can trust the skip instead of inferring "middleware ran" from the presence
    // of routing headers. Pessimistic default `error` while middleware is configured but not
    // yet confirmed to have run (so the pool re-evaluates); `none` when there is no middleware.
    let mwEvaluated: MwEvaluated = retry?.mwEvaluated ?? (manifest.middleware ? "error" : "none");
    // The before-Proxy phase (headers()/redirects()), evaluated only when middleware is about to
    // run — routing-common.ts evaluateBeforeMiddlewarePhase, shared with the pool resolver. A
    // terminal config redirect leaves `mwEvaluated` at its pessimistic value: the request is
    // answered here by the redirect, and anything that did reach the pool would be re-resolved.
    let beforeMiddlewareHeaders: Headers | undefined;

    const invokeMiddleware: Parameters<typeof resolveRoutes>[0]["invokeMiddleware"] =
      hasMiddlewareRunner
        ? async (ctx) => {
            try {
              // N40: the trailing-slash retry is a CONTINUATION of a request whose middleware
              // verdict is already in hand. Refuse to re-invoke — same position and same
              // reasoning as pool-server/resolve.ts's `middlewareAlreadyRan` guard, ahead of
              // the matcher check so `mwEvaluated` keeps the inherited verdict.
              if (retry?.middlewareAlreadyRan) return {};
              // Honor the middleware `matcher` config (parity with the pool
              // resolver) — skip middleware for requests it doesn't match.
              if (!matchesMiddleware(manifest.middleware?.matchers, ctx.url, ctx.headers)) {
                mwEvaluated = "skip-nomatch";
                return {};
              }
              const phase = await evaluateBeforeMiddlewarePhase(resolveUrl, headers, manifest);
              beforeMiddlewareHeaders = phase.resolvedHeaders;
              if (phase.terminalRedirect) return {};

              const activeSignal = getShedSignal();
              let response: Response;
              if (goProxy) {
                // `proxy.go` normalizes the URL itself, exactly once, so it gets the target the
                // client sent — the same octets the pool will see as `req.url` — and not
                // `ctx.url`, which this tier has already prepared. Host and scheme are the
                // resolver's own, so a relative destination the proxy resolves comes back
                // same-origin with `ctx.url`. A throw (dead process, refused connection,
                // timeout) lands in the catch below: 500, never an unevaluated pass-through.
                response = await goProxy.invoke({
                  method,
                  rawRequestTarget: wireTarget.toString("latin1"),
                  headers: ctx.headers,
                  host: ctx.url.host,
                  proto: ctx.url.protocol.slice(0, -1),
                  signal: activeSignal ?? null,
                });
              } else {
                const invoked = await invokeNodeMiddleware(middlewareModule, {
                  url: ctx.url,
                  headers: ctx.headers,
                  method,
                  requestBody:
                    ctx.requestBody === INERT_REQUEST_BODY
                      ? makeClosedRequestBody()
                      : ctx.requestBody,
                  // The same shed signal reaches generated/direct Request.signal and the request
                  // object consumed by web-adapter/legacy wrappers. A fresh never-aborted signal
                  // here previously let timed-out middleware keep running detached.
                  signal: activeSignal ?? null,
                  nextConfig,
                  distDir: runtimeDistDir,
                  logBackgroundError(error) {
                    console.error("[routing-service] middleware background work failed:", error);
                  },
                });

                // Preserve the existing fail-safe for an unknown module shape: `mwEvaluated`
                // remains its pessimistic `error` value, which is not a trusted skip verdict, so
                // the pool discards the edge dispatch and runs full local resolution.
                if (invoked.kind === "unsupported") return {};
                // A recognized callable with an unrecognized result is not a successful
                // middleware evaluation. Throw into the existing genuine-error policy; never stamp
                // it as `ran` and never fall through to a second callable.
                if (invoked.kind === "invalid-result") throw invoked.error;
                response = invoked.response;
              }

              mwEvaluated = "ran";
              middlewareResponse = response;
              if (response.headers.has("x-middleware-rewrite") && response.status !== 200)
                middlewareRewriteStatus = response.status;
              // N40 (SECURITY). responseToMiddlewareResult MUTATES the Headers it is handed
              // into the middleware's FINAL request-header set (applying
              // x-middleware-override-headers / x-middleware-request-* /
              // x-middleware-set-cookie). This tier used to construct that object inline and
              // throw it away, so `NextResponse.next({ request: { headers } })` was a total
              // no-op at the edge — and because we still stamp `x-mw-evaluated: ran`, the
              // pool skipped its own middleware and the client's spoofed header reached the
              // handler unmodified. Capture it and transport it below (x-mw-request-headers),
              // exactly as pool-server/resolve.ts does for Phase 1.
              const reqHeaders = new Headers(ctx.headers);
              // N6 (R2): hand it a BODYLESS copy. responseToMiddlewareResult reads only status
              // and headers, but `.clone()` tees the body: the unread branch buffered a second
              // copy of every chunk this tier read and kept the source alive after we cancelled
              // ours, so an oversized/streaming middleware body could never be released.
              const mwResult = responseToMiddlewareResult(
                new Response(null, {
                  status: response.status,
                  statusText: response.statusText,
                  headers: new Headers(response.headers),
                }),
                reqHeaders,
                ctx.url,
              );
              middlewareRequestHeaders = reqHeaders;
              return goProxy ? enforceGoProxyTerminalResult(response, mwResult) : mwResult;
            } catch (err) {
              // Shed-abort ≠ middleware crash. When the per-request budget expires,
              // the shed signal aborts signal-aware middleware and the rejection must
              // be answered by the SERVER's configured fail-open/fail-closed policy
              // (createProcessHandler in server.ts), not the unconditional fail-closed
              // 500 below — that one exists for genuine middleware crashes (auth must
              // not be bypassed). Rethrow: resolveRoutes awaits invokeMiddleware bare,
              // so this rejects the handleRequest promise the server observes.
              // Previously the abort was classified as a crash, making `failOpen: true`
              // a no-op for signal-aware middleware exceeding timeoutMs.
              if (isAbortError(err) || shedSignal?.aborted) throw err;
              console.error("[routing-service] Middleware execution failed:", err);
              middlewareThrew = true;
              return { bodySent: true };
            }
          }
        : NOOP_INVOKE_MIDDLEWARE;

    const { result: resolution, provenance } = await resolveRoutesWithProvenance(
      {
        url: resolveUrl,
        buildId: manifest.buildId,
        basePath: manifest.basePath,
        // The compiled engine never reads it; the middleware wrapper above swaps this inert
        // placeholder for a closed stream, and the test override gets a real one.
        requestBody: INERT_REQUEST_BODY,
        headers,
        pathnames: manifest.pathnames,
        i18n: (manifest.i18n || undefined) as any,
        routes: manifest.routeGraph,
        // The shared Node runtime seam owns shape discrimination and the measured load-bearing
        // invocation order. The pool's edge sandbox remains separate because this service only
        // executes Node middleware.
        invokeMiddleware,
      },
      routingEngine,
    );

    if (middlewareThrew) {
      return buildImmediateResponse(500, { "content-type": "text/plain; charset=utf-8" });
    }

    // Redirects (rule/detection + Location-in-resolvedHeaders) — shared
    // normalization with the pool resolver. Forward resolvedHeaders (middleware
    // Set-Cookie, custom redirect headers) so the edge matches the pool phase.
    const redirect = normalizeResolvedRedirect(resolution, prep, manifest, {
      // N40: a plain `NextResponse.next()` is NOT a middleware-authored redirect — the shared
      // discriminator requires a `location` header. Passing `middlewareResponse != null` made
      // the N15 request-query carry inert for every app with middleware.
      middlewareAuthored: middlewareAuthoredRedirect(middlewareResponse),
    });
    if (redirect) {
      if (redirect.kind === "retry") {
        // Spurious internal trailing-slash redirect — resolve the real target.
        const retried = requestHeaders.map((h) =>
          h.key === ":path"
            ? { ...h, value: redirect.retryUrl.pathname + redirect.retryUrl.search }
            : h,
        );
        // Carry the ORIGINAL shed signal into the retry: the server-side withTimeout
        // (server.ts) keeps the first request's clock across this recursion, so a
        // fresh AbortSignal.timeout here would give the retried middleware a full
        // new budget that outlives the shed response. And carry the middleware verdict, so
        // the retry does NOT run middleware a second time (see the `retry` parameter) —
        // TOGETHER WITH the request headers that pass mutated (N40b), or the retried response
        // pairs a trusted `x-mw-evaluated: ran` with the client's own headers.
        // N40c: and carry the ORIGINAL wire target, which is what the pool will see as `req.url`
        // — the recursion's own `:path` is the retried one and exists only to steer resolution.
        return handleRequest(retried, shedSignal, {
          middlewareAlreadyRan: true,
          mwEvaluated,
          middlewareRequestHeaders,
          wireTarget,
        });
      }
      const responseHeaders: Record<string, string> = {};
      const setCookies = redirect.resolvedHeaders?.getSetCookie?.() ?? [];
      if (redirect.resolvedHeaders) {
        for (const [key, value] of redirect.resolvedHeaders.entries()) {
          const k = key.toLowerCase();
          if (k === "location" || k === "set-cookie") continue;
          if (!isForwardableMiddlewareResponseHeader(k)) continue;
          responseHeaders[key] = value;
        }
      }
      // N15: no RSC special-case — `next start` answers RSC redirects with the real 3xx and the
      // App Router flight client follows it (fetch-server-response.ts reads response.redirected).
      // `x-nextjs-redirect` is a PAGES-router protocol (written under isNextDataRequest, read by
      // shared/lib/router/router.ts); emitting it for App Router stranded the flight client,
      // which then fell back to a document load. Same-origin Locations are relativized so both
      // tiers match (the pool already relativizes via middlewareRedirectLocation) and so the
      // shape matches `next start`, which reports a RELATIVE path for same-origin targets.
      const sameOrigin = redirect.url.origin === url.origin;
      const location = sameOrigin
        ? redirect.url.pathname + redirect.url.search + redirect.url.hash
        : redirect.url.toString();
      responseHeaders["location"] = location;
      if (redirect.status === 308) responseHeaders["Refresh"] = `0;url=${location}`;
      return buildImmediateResponse(
        redirect.status,
        // S4: this redirect is a middleware/rule verdict, so it may never carry
        // shared-cache freshness — a cached 3xx is served without the callout running.
        withMiddlewareCachePolicy(withRscCacheBustingGuard(responseHeaders, unvalidatedRscRequest)),
        undefined,
        setCookies,
      );
    }

    if (resolution.middlewareResponded && middlewareResponse != null) {
      const mwRes = middlewareResponse as Response;
      // N6 (R2): a middleware-authored body becomes ONE ImmediateResponse, so this tier has to hold
      // all of it. Unbounded, a 48 MiB `return fetch(origin)` sat in the routing pod's memory per
      // concurrent request, and a streaming body (SSE proxied through middleware) never ended, so
      // the request budget shed it as a 500. The pool tier streams the same response, as
      // `next start` does. Read at most MIDDLEWARE_BODY_EDGE_LIMIT bytes within
      // MIDDLEWARE_BODY_EDGE_DEADLINE_MS; past either, cancel the body and hand the request to the
      // pool untrusted, where Phase 1 runs middleware again and streams. Middleware then runs twice
      // for those requests — the same trade the body-request and header-budget backstops make.
      const body = await readBoundedMiddlewareBody(mwRes, getShedSignal());
      if (body === undefined) {
        return buildHeaderMutationResponse([], [...EDGE_STRIPPED_REQUEST_HEADERS]);
      }
      const respHeaders: Record<string, string> = {};
      // next.config headers() sit UNDER the middleware's own, as on the pool tier
      // (evaluateBeforeMiddlewarePhase): `next start` sets them before Proxy runs.
      for (const [key, value] of beforeMiddlewareHeaders?.entries() ?? []) {
        if (key.toLowerCase() === "set-cookie") continue;
        if (!isForwardableMiddlewareResponseHeader(key)) continue;
        respHeaders[key] = value;
      }
      for (const [key, value] of mwRes.headers.entries()) {
        // Headers.entries() folds multiple Set-Cookie into one comma-joined
        // value; skip them here and forward each intact via getSetCookie().
        if (key.toLowerCase() === "set-cookie") continue;
        // N40: never forward the middleware's own content-length. The body below is
        // re-serialized (and the redirect branch above drops the body entirely), so a
        // forwarded length can disagree with the bytes actually sent — Envoy then frames a
        // truncated or stalled response. Envoy sets the correct length for an immediate
        // response. The same predicate drops stale `content-encoding` on a `fetch()`
        // passthrough and every private `x-middleware-*` control — `x-middleware-set-cookie`
        // carried HttpOnly cookie values to the browser (see isForwardableMiddlewareResponseHeader).
        if (!isForwardableMiddlewareResponseHeader(key)) continue;
        respHeaders[key] = value;
      }
      // `next start` keeps a headers() Set-Cookie on a Proxy-authored response unless the
      // response sets cookies of its own, which then replace the configured ones entirely
      // (measured on 16.5: config `a=1`+`b=2` with a cookie-less Proxy body -> both cookies; config
      // `config=1` with Proxy `mw=1` -> only `mw=1`). The pool tier gets the same result from its
      // header-map merge; here cookies travel separately, one entry each.
      const middlewareCookies = mwRes.headers.getSetCookie();
      const setCookies =
        middlewareCookies.length > 0
          ? middlewareCookies
          : (beforeMiddlewareHeaders?.getSetCookie() ?? []);
      return buildImmediateResponse(
        mwRes.status,
        // S4: a middleware-AUTHORED body is the middleware-covered case by definition.
        withMiddlewareCachePolicy(withRscCacheBustingGuard(respHeaders, unvalidatedRscRequest)),
        // N40: carry the body as BYTES. `await mwRes.text()` decoded it as UTF-8 and
        // server.ts's `toBytes` re-encoded it, so every byte >= 0x80 in a
        // middleware-authored binary body became U+FFFD (3 bytes) — measured: an 8-byte PNG
        // signature arrived as 10 bytes. Phase 1 streams the real body
        // (pool-server/dispatch.ts), so this was edge-only corruption.
        body,
        setCookies,
      );
    }

    const externalRewrite = resolution.externalRewrite;

    // A SAME-DEPLOYMENT rewrite that @next/routing still reports as `externalRewrite` (its origin
    // differs only by a loopback spelling — isSameDeploymentRewrite) is a routing continuation,
    // not a proxy hop.
    // Stamped as `x-external-rewrite-url`, the pool proxied it back to the public origin: a load
    // balancer hairpin that ran middleware again, rendered HTML for a Pages `/_next/data`
    // request, and lost `x-nextjs-rewrite`, the rewritten-path signal and the rewrite's status.
    // The pool's Phase-1 resolver continues such a rewrite internally (pool-server/resolve.ts,
    // the same isSameDeploymentRewrite test), so hand the request over untrusted — exactly like
    // the edge-middleware and body-request hand-offs above. Middleware then runs once more in the
    // pool, which is the cost of not re-deriving the continuation at this tier.
    if (externalRewrite && isSameDeploymentRewrite(resolveUrl, externalRewrite)) {
      return buildHeaderMutationResponse([], [...EDGE_STRIPPED_REQUEST_HEADERS]);
    }

    // Pool ownership is looked up on the BASE pathname (RSC variants live in the same pool as
    // their page). The output id, however, must be the RSC-mapped variant so the handler
    // returns a flight payload instead of HTML — mirrors pool-server/resolve.ts.
    //
    // Output-key resolution is now the SHARED implementation (routing-common.ts
    // resolveOutputPathname). This tier used to hand-mirror it and had drifted: it only ever
    // preferred a concrete output for the PUBLIC request pathname, never for the rewrite
    // INVOCATION TARGET, so a rewrite whose destination also matched a dynamic route
    // (`/rewrite-1` → `/gssp`, resolvedPathname `/[slug]`) dispatched the `[slug]` template at
    // the edge while the pool's Phase-1 resolver dispatched `/gssp`.
    const basePathname = externalRewrite
      ? fallbackPathname
      : resolveOutputPathname({
          requestPathname: resolveUrl.pathname,
          resolvedPathname: resolution.resolvedPathname,
          invocationTargetPathname: resolution.invocationTarget?.pathname,
          poolAssignments: manifest.poolAssignments,
        });
    const outputId = externalRewrite
      ? undefined
      : resolveRscOutput(basePathname, headers, rscConfig, manifest.poolAssignments);

    const mutations: HeaderMutationEntry[] = [];
    // Every internal dispatch header the extension does NOT set this response must be actively
    // removed, so a client can't smuggle one past the extension (setHeaders only overwrites the
    // keys it lists). Track only the ~4-8 keys we set here, then emit every remaining key from
    // EDGE_STRIPPED_REQUEST_HEADERS as `removeHeaders`.
    const setDispatchKeys = new Set<string>();
    const setDispatch = (key: string, value: string) => {
      mutations.push({ key, value });
      setDispatchKeys.add(key.toLowerCase());
    };

    // Rewrite invocation target: when routing rewrote the URL (middleware or next.config
    // rewrites), the pool must invoke the handler with the REWRITTEN path+query while the
    // public :path is preserved for the client. Without this transport, a trusted-dispatch
    // request runs the handler against the ORIGINAL URL and every rewrite-added query param
    // (e.g. a destination's repeated `?item=one&item=two`) is silently dropped. Same
    // derivation as pool-server/resolve.ts (shared computeRewriteInvocation).
    const rscRequest = isRscRequest(headers, rscConfig);
    const invocation: ReturnType<typeof computeRewriteInvocation> = externalRewrite
      ? { invokePath: undefined, invocationQuery: undefined }
      : computeRewriteInvocation({
          originalUrl: prep.originalUrl,
          addedLocale: prep.addedLocale,
          isRscRequest: rscRequest,
          isDataRequest: prep.isDataRequest,
          routes: manifest.routeGraph,
          resolvedQuery: resolution.resolvedQuery,
          invocationTarget: resolution.invocationTarget,
          resolvedPathname: resolution.resolvedPathname,
          provenance,
        });

    // N19. next.config headers() + middleware response headers → carried as one JSON header
    // and applied to the RESPONSE by the pool (NOT emitted as request-header mutations).
    //
    // The App Router client-facing rewrite signal rides in the SAME slot, because it is a
    // RESPONSE header the browser reads (routing-common.ts computeRewriteSignalHeaders carries
    // the upstream evidence) and this ext_proc filter only processes the REQUEST phase —
    // server.ts echoes `responseHeaders` untouched, so the edge cannot set a response header
    // itself. Riding in `x-resolved-headers` also means the signal inherits that header's
    // secret gating for free: the pool strips the whole internal dispatch vocabulary unless the
    // internal-secret compare succeeds, so a client cannot forge its own rewrite signal.
    //
    // Upstream sets these headers in TWO layers and the adapter replaces exactly one:
    // middleware rewrites get them from `server/web/adapter.ts` on the middleware Response
    // (already inside resolution.resolvedHeaders here), while next.config rewrites get them
    // from `server/lib/router-utils/resolve-routes.ts` — the router-server layer this tier
    // replaces. That second class was silently missing at the edge: PROVEN against real
    // `next start` (`/rewrite-query-array` → p=/api/rewrite-query-array q=item=one&item=two on
    // `next start` and Phase 1, but nothing at all through Envoy+ext_proc). The pool's Phase-1
    // resolver emitted it, so the whole e2e harness — which starts only the pool — was blind.
    const signal: ReturnType<typeof computeRewriteSignalHeaders> = externalRewrite
      ? {}
      : computeRewriteSignalHeaders({
          originalUrl: prep.originalUrl,
          addedLocale: prep.addedLocale,
          isRscRequest: rscRequest,
          invocationTarget: resolution.invocationTarget,
          invocationQuery: invocation.invocationQuery,
        });
    const hasSignal = signal.rewrittenPath !== undefined || signal.rewrittenQuery !== undefined;
    if (hasSignal) {
      // Overwrite rather than defer to whatever middleware already set, so both tiers land on
      // the one shared derivation (Phase 1 does the same) instead of one tier trusting the
      // middleware adapter's value and the other computing its own.
      const responseHeaders = applyRewriteSignalHeaders(
        new Headers(resolution.resolvedHeaders ?? undefined),
        signal,
      );
      const serialized = serializeHeaderMap(responseHeaders);
      if (serialized) setDispatch("x-resolved-headers", serialized);
    } else if (resolution.resolvedHeaders) {
      const serialized = serializeHeaderMap(resolution.resolvedHeaders);
      if (serialized) setDispatch("x-resolved-headers", serialized);
    }

    // N40 (SECURITY). The middleware's final REQUEST header set — `NextResponse.next({ request:
    // { headers } })`. `responseToMiddlewareResult` already resolved the override list into it,
    // so this value is the authoritative REPLACEMENT set the pool installs over `req.headers`
    // (pool-server/dispatch.ts, same code path Phase 1 feeds via
    // ResolveResult.middlewareRequestHeaders). Secret-gated like every other name in
    // INTERNAL_DISPATCH_HEADERS — a client cannot forge its own request-header rewrite, and any
    // spoofed copy is in the `clear` set above.
    //
    // Only stamped when middleware actually ran: on any other path the pool must not be told a
    // header set is authoritative. Not stamping it is fail-safe in one direction only — the
    // pool then keeps the client's own headers — which is precisely why the pool must not skip
    // its own middleware without a trusted `x-mw-evaluated`, and why an unstamped
    // header-sanitizing middleware was a live bypass.
    //
    // An EMPTY set is still a verdict and is stamped as `{}`. `proxy.go` produces one directly
    // (`proxy.WithRequestHeaders(http.Header{})` removes every request header); skipping the
    // stamp for it left the client's own headers in place behind a trusted `ran`, while Phase 1
    // installs the same empty set as the replacement it is.
    if (middlewareRequestHeaders) {
      setDispatch("x-mw-request-headers", serializeHeaderMap(middlewareRequestHeaders) ?? "{}");
    }

    const pool =
      lookupPool(
        manifest.poolAssignments,
        resolution.resolvedPathname,
        resolution.invocationTarget?.pathname ?? fallbackPathname,
        i18nLocales,
        manifest.defaultPool,
      ) ?? "default";
    setDispatch("x-upstream-pool", pool);

    // Positive assertion of what the middleware stage did. The pool only skips its own
    // middleware when this is one of the trusted verdicts (ran / skip-nomatch / none);
    // `error` (no callable found) leaves the pool to re-evaluate — closing the bypass.
    setDispatch("x-mw-evaluated", mwEvaluated);
    // The status override the pool applies to a successful render: a middleware rewrite's own
    // status, else the Pages error documents' (routing-common.ts errorDocumentStatus — the
    // pool resolver derives the same value for Phase 1).
    const responseStatus =
      middlewareRewriteStatus ??
      (externalRewrite
        ? undefined
        : errorDocumentStatus(basePathname, manifest, {
            isDataRequest: prep.isDataRequest,
            isRscRequest: rscRequest,
          }));
    if (responseStatus !== undefined) setDispatch("x-mw-response-status", String(responseStatus));

    // x-output-id tells the pool server which handler to invoke directly,
    // bypassing local resolveRoutes() (avoids double resolution + middleware)
    if (externalRewrite) {
      setDispatch("x-external-rewrite-url", externalRewrite.toString());
    } else {
      setDispatch("x-output-id", outputId!);
      setDispatch("x-matched-pathname", outputId!);
    }
    // Sanitized with the SHARED helper, exactly as Phase 1 does before it attaches
    // routeMatches to a local resolution: the edge must not be the tier that ships the
    // unresolved-dynamic sentinel over the wire and leaves the pool to catch it.
    const sanitizedRouteMatches = externalRewrite
      ? null
      : sanitizeRouteMatches(resolution.routeMatches);
    if (sanitizedRouteMatches) {
      setDispatch("x-route-matches", JSON.stringify(sanitizedRouteMatches));
    }

    // Transport the rewrite invocation target computed above.
    if (invocation.invokePath) {
      setDispatch("x-invoke-path", invocation.invokePath);
    }
    if (invocation.invocationQuery && Object.keys(invocation.invocationQuery).length > 0) {
      setDispatch("x-invoke-query", JSON.stringify(invocation.invocationQuery));
    }

    if (!externalRewrite && basePathname in manifest.pprRoutes) {
      setDispatch("x-nextjs-ppr", "1");
    }

    // GKE Service Extensions traffic callouts prohibit manipulating any header starting with
    // `X-Forwarded`, so this tier NEVER sets or removes `x-forwarded-host` or `x-forwarded-proto`
    // on egress. `:authority` / `Host` is already bound directly in the dispatch proof, and
    // `x-forwarded-proto` is signed as raw wire bytes. Only when opt-in `trustForwardedHost: true`
    // selects a public host differing from `:authority` do we carry that single validated host in
    // the adapter-owned dispatch header `x-adapter-k8s-forwarded-host` (covered by the proof),
    // which the pool's trust boundary materializes into `req.headers["x-forwarded-host"]` and
    // deletes before any handler sees it.
    if (trustForwardedHost && effectiveHost !== undefined && effectiveHost !== canonicalAuthority) {
      setDispatch(INTERNAL_FORWARDED_HOST_HEADER, effectiveHost);
    }

    // Authenticate the dispatch headers to the pool with a PER-REQUEST PROOF, never the raw
    // secret (INTERNAL_DISPATCH_PROOF_HEADER in routing-common.ts): HMAC over EVERY routing input
    // the pool will trust — the method, the request target, the authority, the raw wire
    // `x-forwarded-proto` scheme witness, the complete dispatch set stamped above (the middleware
    // verdict, its final request-header set, and any `x-adapter-k8s-forwarded-host` override
    // included), and this build's derived inputs — the matcher headers that decided that verdict
    // and the RSC negotiation headers that chose the output id. So no verdict can be swapped onto
    // another request, host, scheme, matcher state or content negotiation, nor edited in transit.
    //
    // NOT a caller-authentication scheme: this service answers any peer that can open a stream to
    // :8443 and will hand that peer a valid proof for a request of its own choosing. The emitted
    // NetworkPolicy is therefore still REQUIRED, not defense-in-depth — see the residual-risk
    // paragraph on INTERNAL_DISPATCH_PROOF_HEADER.
    //
    // Absent in emulate/tests (no secret configured) — the pool re-resolves locally. Computed
    // BEFORE the header-budget projection below so the proof counts against it, and so the bail
    // path (which clears the vocabulary and stamps nothing) stays consistent.
    if (internalSecret) {
      const covered: Record<string, ProofFieldValue> = {};
      // Untouched wire context (`x-forwarded-proto`) and matcher/RSC inputs are signed as they sit
      // ON THE WIRE, because this response neither sets nor clears them: the bytes Envoy/GXLB
      // delivers to the pool are what the pool will read back. Collected during the single ingress
      // pass above so we do not re-scan `requestHeaders`.
      // P1: the revalidation credential (PRERENDER_REVALIDATE_REQUEST_HEADERS) is never set here —
      // it is cleared on egress, so the transcript binds it ABSENT, which is what the pool reads.
      for (let i = 0; i < proofWireHeaderNames.length; i++) {
        const name = proofWireHeaderNames[i]!;
        const multi = proofWireMulti?.get(name);
        covered[name] = multi ? coalesceWireHeaderBytes(name, multi) : proofWireSingle?.get(name);
      }
      // Overlay the dispatch headers this response actually stamps (including any
      // `x-adapter-k8s-forwarded-host` override). Every other dispatch header is actively removed
      // below, so its absence in `covered` matches its absence at the pool.
      Object.assign(covered, collectCoveredDispatchMutations(mutations));
      setDispatch(
        INTERNAL_DISPATCH_PROOF_HEADER,
        computeDispatchProof(internalSecret, {
          method,
          // N40c: the target the POOL will read back, not this pass's `:path` — they differ
          // across the trailing-slash/i18n retry recursion (see `wireTarget`).
          target: wireTarget,
          authority: rawAuthorityBytes,
          headers: covered,
          proofHeaderNames,
          // A0-DP-5. Bind the mint time, so a captured exchange stops verifying once the window
          // closes instead of replaying forever. No body digest: the header-phase ext_proc callout
          // never has a body, so this tier binds the ABSENT symbol — and a build with middleware
          // never reaches here for a body-capable request anyway (see the non-GET/HEAD bail
          // above, which clears the whole vocabulary and stamps nothing).
          issuedAtMs: Date.now(),
        }),
      );
    }

    // N40b (AVAILABILITY). The dispatch headers are ADDITIVE on the wire, and
    // `x-mw-request-headers` carries the middleware's whole final request-header set while the
    // client's originals stay put — the pool needs those originals, because index.ts derives the
    // RSC/preview/forced-cache verdicts from them BEFORE dispatch.ts installs the replacement
    // set. So the set is duplicated, and a request with ~8 KiB of cookies/auth can cross Node's
    // 16 KiB `maxHeaderSize` (pool-server/server.ts takes the default) only AFTER ext_proc
    // processing: MEASURED 8849 bytes → 200 before the extension, 17490 bytes → 431 after.
    // Node answers that 431 from the parser (HPE_HEADER_OVERFLOW), so the pool never gets the
    // chance to read the transport header — the request simply stops working.
    //
    // The fix is the SAME fail-safe the body-request backstop above uses:
    // clear the whole dispatch vocabulary, add no secret, and let the pool treat the request as
    // untrusted and re-resolve it locally (Phase 1 — which re-runs middleware and re-derives the
    // header mutations in-process, where no wire budget applies).
    let projectedBytes = survivingClientHeaderBytes;
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i]!;
      projectedBytes += Buffer.byteLength(m.key, "utf8") + Buffer.byteLength(m.value, "utf8") + 4;
    }
    if (!fitsPoolHeaderBudget(projectedBytes)) {
      console.warn(
        `[routing-service] dispatch headers would exceed the pool's header budget ` +
          `(${projectedBytes} bytes projected); handing the request to the pool untrusted so it ` +
          `re-resolves locally`,
      );
      return buildHeaderMutationResponse([], [...EDGE_STRIPPED_REQUEST_HEADERS]);
    }

    const removeHeaders: string[] = [];
    for (let i = 0; i < EDGE_STRIPPED_REQUEST_HEADERS.length; i++) {
      const key = EDGE_STRIPPED_REQUEST_HEADERS[i]!;
      if (!setDispatchKeys.has(key)) removeHeaders.push(key);
    }
    return buildHeaderMutationResponse(mutations, removeHeaders);
  };
}
