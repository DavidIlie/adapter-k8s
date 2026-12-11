// go-front is the verifying front shim for zero-Node Go-only pools.
//
// Next.js's compiled Go routes binary (`experimental.goRoutes`) dispatches by
// reading `x-matched-path` and does not verify adapter-k8s's dispatch trust
// boundary. go-front sits in front of that child binary on :3000 inside a
// distroless container:
//
//   - verifies `x-internal-dispatch-proof` (v3 HMAC-SHA256 transcript, byte-for-byte
//     identical to src/routing-common.ts computeDispatchProof / verifyDispatchProof),
//   - enforces freshness, optional body-digest binding, middleware verdict gating,
//     and pool Go-output membership,
//   - applies the routing verdict the way src/pool-server/dispatch.ts does (middleware
//     request headers, resolved response headers, status override, CDN cache policy),
//   - strips every internal dispatch / untrusted Next / revalidation header before
//     stamping `x-matched-path: <canonical output id>` and proxying to the supervised
//     loopback child binary,
//   - forwards untrusted / non-Go requests (with all internal headers stripped) to
//     the build's sibling Node fallback pool (`fallbackPool` in baked pool-manifest.json,
//     addressed via per-build Service `<release>-<fallbackPool>-<buildId>:3000` just like
//     pool-server/dispatch.ts proxyToPool), or fails closed with 403 Forbidden.
//
// `go-front --sleep <seconds>` is the distroless image's preStop hook: it only sleeps.
// Readiness is withdrawn when the serving process receives SIGTERM, exactly as in the
// Node pools, so there is no HTTP drain endpoint to protect.
package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	dispatchProofPrefix         = "v3"
	dispatchProofDomainTag      = "adapter-k8s-dispatch-v3\n"
	absentBodyDigest            = "-"
	internalSecretHeader        = "x-internal-secret"
	internalDispatchProofHeader = "x-internal-dispatch-proof"
	// Stamped on the hop to the fallback Node pool. A request that comes back carrying it
	// has already been through a fallback, so forwarding it again would loop.
	fallbackHopHeader = "X-Adapter-K8s-Fallback-Hop"

	defaultShutdownGrace        = 60 * time.Second
	defaultHandlerTimeout       = 60 * time.Second
	defaultMinProofMaxAge       = 120 * time.Second
	minProofMaxAgeFloor         = 1 * time.Second
	upstreamFlushCushion        = 2 * time.Second
	maxPreStopSleep             = time.Hour
	defaultMaxVerifiedBytes     = 25 << 20  // 25 MiB per-request bound for body-bound proofs
	defaultMaxInFlightBodyBytes = 100 << 20 // 100 MiB aggregate in-flight verified-body cap
)

// Exact mirrors of src/routing-common.ts. Any change to the dispatch vocabulary
// or covered context headers MUST stay byte-identical across TS and Go (pinned
// by tests/fixtures/dispatch-proof-vectors.json).
var internalDispatchHeaders = []string{
	"x-output-id",
	"x-matched-pathname",
	"x-route-matches",
	"x-upstream-pool",
	"x-nextjs-ppr",
	"x-resolved-headers",
	"x-mw-response-status",
	"x-mw-evaluated",
	"x-invoke-path",
	"x-invoke-query",
	"x-external-rewrite-url",
	"x-adapter-k8s-execution-deadline",
	"x-adapter-k8s-forwarded-host",
	"x-mw-request-headers",
}

var proofCoveredContextHeaders = []string{
	"x-forwarded-proto",
}

var prerenderRevalidateRequestHeaders = []string{
	"x-prerender-revalidate",
	"x-prerender-revalidate-if-generated",
}

var untrustedNextRequestHeaders = []string{
	"x-middleware-rewrite",
	"x-middleware-redirect",
	"x-middleware-set-cookie",
	"x-middleware-skip",
	"x-middleware-override-headers",
	"x-middleware-next",
	"x-now-route-matches",
	"x-matched-path",
	"x-nextjs-data",
	"next-resume",
	"x-next-resume-state-length",
}

// Mirror of NODE_SINGLETON_REQUEST_HEADERS in src/routing-common.ts (A0-DP-3).
var nodeSingletonRequestHeaders = nameSet(
	"age", "authorization", "content-length", "content-type", "etag", "expires", "from",
	"host", "if-modified-since", "if-unmodified-since", "last-modified", "location",
	"max-forwards", "proxy-authorization", "referer", "retry-after", "server", "user-agent",
)

// RFC 9110 §7.6.1 connection-scoped request headers, plus `expect`: this server has already
// answered `Expect: 100-continue` (mirror of REQUEST_HOP_BY_HOP in src/pool-server/go-runtime.ts).
var requestHopByHopHeaders = nameSet(
	"connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding",
	"upgrade", "expect",
)

var (
	protocolHeaders             = nameSet(internalDispatchHeaders, untrustedNextRequestHeaders, prerenderRevalidateRequestHeaders, internalSecretHeader, internalDispatchProofHeader)
	proofExcludedMatcherHeaders = nameSet(protocolHeaders, strings.ToLower(fallbackHopHeader), "host", "traceparent", "tracestate")
	edgeStrippedRequestHeaders  = nameSet(protocolHeaders, "x-rewritten-pathname")
)

// nameSet builds a lookup set from names, name lists and other sets.
func nameSet(parts ...any) map[string]struct{} {
	set := make(map[string]struct{})
	for _, part := range parts {
		switch v := part.(type) {
		case string:
			set[v] = struct{}{}
		case []string:
			for _, name := range v {
				set[name] = struct{}{}
			}
		case map[string]struct{}:
			for name := range v {
				set[name] = struct{}{}
			}
		}
	}
	return set
}

func sortedNames(set map[string]struct{}) []string {
	out := make([]string, 0, len(set))
	for name := range set {
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}

// --- Manifest types ---

type routeHasCondition struct {
	Type  string `json:"type"`
	Key   string `json:"key"`
	Value string `json:"value"`
}

type middlewareMatcher struct {
	Regexp  string              `json:"regexp"`
	Has     []routeHasCondition `json:"has"`
	Missing []routeHasCondition `json:"missing"`
}

type manifestMiddleware struct {
	FilePath string              `json:"filePath"`
	Runtime  string              `json:"runtime"`
	Matchers []middlewareMatcher `json:"matchers"`
}

type rscConfig struct {
	Header                string `json:"header"`
	PrefetchSegmentHeader string `json:"prefetchSegmentHeader"`
}

type routeGraph struct {
	RSC *rscConfig `json:"rsc"`
}

type routingManifest struct {
	BuildID                  string              `json:"buildId"`
	Middleware               *manifestMiddleware `json:"middleware"`
	RouteGraph               routeGraph          `json:"routeGraph"`
	RouteExecutionTimeouts   map[string]int64    `json:"routeExecutionTimeouts"`
	PoolResponseHeadTimeouts map[string]int64    `json:"poolResponseHeadTimeouts"`
}

type poolManifestOutput struct {
	ID       string `json:"id"`
	Pathname string `json:"pathname"`
	Runtime  string `json:"runtime"`
}

type poolManifest struct {
	BuildID            string                        `json:"buildId"`
	PoolName           string                        `json:"poolName"`
	GoRoutesExecutable string                        `json:"goRoutesExecutable"`
	FallbackPool       string                        `json:"fallbackPool"`
	Outputs            map[string]poolManifestOutput `json:"outputs"`
}

// buildProofHeaderNames mirrors src/routing-common.ts buildProofHeaderNames(manifest).
func buildProofHeaderNames(manifest *routingManifest) []string {
	names := make(map[string]struct{})
	if manifest == nil {
		return []string{}
	}
	if manifest.Middleware != nil {
		for _, m := range manifest.Middleware.Matchers {
			for _, cond := range append(slices.Clone(m.Has), m.Missing...) {
				switch {
				case cond.Type == "cookie":
					names["cookie"] = struct{}{}
				case cond.Type == "header" && cond.Key != "":
					names[strings.ToLower(cond.Key)] = struct{}{}
				}
			}
		}
	}
	if rsc := manifest.RouteGraph.RSC; rsc != nil {
		for _, h := range []string{rsc.Header, rsc.PrefetchSegmentHeader} {
			if h != "" {
				names[strings.ToLower(h)] = struct{}{}
			}
		}
	}
	for excluded := range proofExcludedMatcherHeaders {
		delete(names, excluded)
	}
	return sortedNames(names)
}

// proofCoveredHeaderNames mirrors src/routing-common.ts proofCoveredHeaderNames(buildHeaderNames).
// The result depends only on the build, so the server computes it once at startup.
func proofCoveredHeaderNames(buildHeaderNames []string) []string {
	return sortedNames(nameSet(
		internalDispatchHeaders, proofCoveredContextHeaders, prerenderRevalidateRequestHeaders,
		buildHeaderNames,
	))
}

// --- Dispatch proof cryptography (byte-for-byte compatible with src/routing-common.ts) ---

type proofField struct {
	Present bool
	Bytes   []byte
}

type dispatchProofVerdict struct {
	Trusted    bool
	Reason     string
	BodyDigest []byte // nil = the proof does not bind a body
}

func dispatchBodyDigest(body []byte) []byte {
	sum := sha256.Sum256(body)
	return sum[:]
}

func writeProofField(w io.Writer, f proofField) {
	if !f.Present {
		_, _ = io.WriteString(w, "-\n")
		return
	}
	_, _ = io.WriteString(w, "+"+strconv.Itoa(len(f.Bytes))+"\n")
	_, _ = w.Write(f.Bytes)
}

func presentField(value string) proofField {
	return proofField{Present: true, Bytes: []byte(value)}
}

// asciiLower lowercases A-Z only: the authority is compared as bytes, never as Unicode text.
func asciiLower(b []byte) []byte {
	out := bytes.Clone(b)
	for i, c := range out {
		if c >= 'A' && c <= 'Z' {
			out[i] = c + 0x20
		}
	}
	return out
}

// coalesceWireHeaderBytes mirrors src/routing-common.ts coalesceWireHeaderBytes.
func coalesceWireHeaderBytes(name string, values [][]byte) proofField {
	if len(values) == 0 {
		return proofField{}
	}
	if _, singleton := nodeSingletonRequestHeaders[name]; singleton || len(values) == 1 {
		return proofField{Present: true, Bytes: values[0]}
	}
	sep := ", "
	if name == "cookie" {
		sep = "; "
	}
	return proofField{Present: true, Bytes: bytes.Join(values, []byte(sep))}
}

// computeDispatchProof signs the v3 transcript. `covered` is proofCoveredHeaderNames(...) and
// `lowerHeaders` holds the wire header values keyed by lowercase name. A nil bodyDigest means
// the proof does not bind a body.
func computeDispatchProof(
	secret string,
	method string,
	target []byte,
	authority proofField,
	lowerHeaders map[string][][]byte,
	covered []string,
	issuedAtMs int64,
	bodyDigest []byte,
) string {
	if method == "" {
		method = http.MethodGet
	}
	if authority.Present {
		authority.Bytes = asciiLower(authority.Bytes)
	}
	issuedAt := strconv.FormatInt(issuedAtMs, 10)
	digestHex := absentBodyDigest
	if bodyDigest != nil {
		digestHex = hex.EncodeToString(bodyDigest)
	}

	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = io.WriteString(mac, dispatchProofDomainTag)
	writeProofField(mac, presentField(strings.ToUpper(method)))
	writeProofField(mac, proofField{Present: true, Bytes: target})
	writeProofField(mac, authority)
	writeProofField(mac, presentField(issuedAt))
	writeProofField(mac, proofField{Present: bodyDigest != nil, Bytes: bodyDigest})
	writeProofField(mac, presentField(strconv.Itoa(len(covered))))
	for _, name := range covered {
		writeProofField(mac, presentField(name))
		writeProofField(mac, coalesceWireHeaderBytes(name, lowerHeaders[name]))
	}
	return dispatchProofPrefix + "." + issuedAt + "." + digestHex + "." + hex.EncodeToString(mac.Sum(nil))
}

func isLowerHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// parseDispatchProof splits `v3.<issuedAtMs>.<bodyDigestHex|->.<macHex>`.
func parseDispatchProof(credential string) (issuedAtMs int64, bodyDigest []byte, ok bool) {
	parts := strings.Split(credential, ".")
	if len(parts) != 4 || parts[0] != dispatchProofPrefix || !isLowerHex64(parts[3]) {
		return 0, nil, false
	}
	issuedAt := parts[1]
	if len(issuedAt) < 1 || len(issuedAt) > 15 || strings.Trim(issuedAt, "0123456789") != "" {
		return 0, nil, false
	}
	issuedAtMs, err := strconv.ParseInt(issuedAt, 10, 64)
	if err != nil {
		return 0, nil, false
	}
	if parts[2] != absentBodyDigest {
		if !isLowerHex64(parts[2]) {
			return 0, nil, false
		}
		bodyDigest, _ = hex.DecodeString(parts[2])
	}
	return issuedAtMs, bodyDigest, true
}

// verifyDispatchProof mirrors src/routing-common.ts verifyDispatchProof:
// parses credential, verifies HMAC FIRST (before freshness/body shape checks),
// then enforces body-unexpected and freshness bounds.
func verifyDispatchProof(
	secret string,
	method string,
	target []byte,
	authority proofField,
	lowerHeaders map[string][][]byte,
	covered []string,
	presentedProof string,
	nowMs int64,
	maxAgeMs int64,
) dispatchProofVerdict {
	issuedAtMs, bodyDigest, ok := parseDispatchProof(presentedProof)
	if !ok {
		return dispatchProofVerdict{Reason: "malformed"}
	}
	expected := computeDispatchProof(secret, method, target, authority, lowerHeaders, covered, issuedAtMs, bodyDigest)
	if subtle.ConstantTimeCompare([]byte(presentedProof), []byte(expected)) != 1 {
		return dispatchProofVerdict{Reason: "mismatch"}
	}
	methodUpper := strings.ToUpper(method)
	if bodyDigest != nil && (methodUpper == "" || methodUpper == http.MethodGet || methodUpper == http.MethodHead) {
		return dispatchProofVerdict{Reason: "body-unexpected"}
	}
	age := nowMs - issuedAtMs
	if age > maxAgeMs {
		return dispatchProofVerdict{Reason: "stale"}
	}
	if age < -maxAgeMs {
		return dispatchProofVerdict{Reason: "premature"}
	}
	// Reject non-UTF-8 bytes in authenticated dispatch headers (matches
	// decodeAuthenticatedDispatchHeaders in src/pool-server/server.ts).
	for _, name := range internalDispatchHeaders {
		for _, raw := range lowerHeaders[name] {
			if !utf8.Valid(raw) {
				return dispatchProofVerdict{Reason: "invalid-utf8"}
			}
		}
	}
	return dispatchProofVerdict{Trusted: true, BodyDigest: bodyDigest}
}

func dispatchProofBodyMatches(declared []byte, body []byte) bool {
	return declared == nil || subtle.ConstantTimeCompare(declared, dispatchBodyDigest(body)) == 1
}

// positiveEnvMs reads a positive millisecond count from the environment.
func positiveEnvMs(name string) (time.Duration, bool) {
	ms, err := strconv.ParseInt(strings.TrimSpace(os.Getenv(name)), 10, 64)
	if err != nil || ms <= 0 || ms > int64(24*time.Hour/time.Millisecond) {
		return 0, false
	}
	return time.Duration(ms) * time.Millisecond, true
}

func handlerHeadTimeout() time.Duration {
	if d, ok := positiveEnvMs("ADAPTER_K8S_HANDLER_TIMEOUT_MS"); ok {
		return d
	}
	return defaultHandlerTimeout
}

func dispatchProofMaxAge() time.Duration {
	if d, ok := positiveEnvMs("ADAPTER_K8S_DISPATCH_PROOF_MAX_AGE_MS"); ok {
		return max(d, minProofMaxAgeFloor)
	}
	return max(2*handlerHeadTimeout(), defaultMinProofMaxAge)
}

func shutdownTimeout() time.Duration {
	if d, ok := positiveEnvMs("ADAPTER_K8S_SHUTDOWN_GRACE_MS"); ok && d <= time.Hour {
		return d + upstreamFlushCushion
	}
	return defaultShutdownGrace
}

// lowerHeaders returns every header value keyed by lowercase name.
func lowerHeaders(h http.Header) map[string][][]byte {
	out := make(map[string][][]byte, len(h))
	for k, vals := range h {
		lower := strings.ToLower(k)
		for _, v := range vals {
			out[lower] = append(out[lower], []byte(v))
		}
	}
	return out
}

func requestTargetBytes(r *http.Request) []byte {
	if r.RequestURI != "" {
		return []byte(r.RequestURI)
	}
	return []byte(r.URL.RequestURI())
}

// requestAuthority is the wire Host / :authority, which net/http always moves to r.Host.
func requestAuthority(r *http.Request) proofField {
	return proofField{Present: r.Host != "", Bytes: []byte(r.Host)}
}

// --- Header sanitization & dispatch helpers ---

func stripInternalHeaders(h http.Header) {
	for k := range h {
		lower := strings.ToLower(k)
		_, banned := edgeStrippedRequestHeaders[lower]
		if banned ||
			strings.HasPrefix(lower, "x-next-internal-") ||
			(strings.HasPrefix(lower, "x-middleware-") && lower != "x-middleware-prefetch") {
			delete(h, k)
		}
	}
}

// connectionTokens returns the header names a Connection header nominates as connection-scoped.
func connectionTokens(h http.Header) map[string]struct{} {
	nominated := make(map[string]struct{})
	for _, value := range h.Values("Connection") {
		for _, token := range strings.Split(value, ",") {
			if name := strings.ToLower(strings.TrimSpace(token)); name != "" {
				nominated[name] = struct{}{}
			}
		}
	}
	return nominated
}

// stripRequestHopByHop drops connection-scoped headers. ReverseProxy cleans the inbound copy
// before Rewrite runs, but not what Rewrite adds afterwards (middleware request headers).
func stripRequestHopByHop(h http.Header) {
	nominated := connectionTokens(h)
	for k := range h {
		lower := strings.ToLower(k)
		_, hop := requestHopByHopHeaders[lower]
		if _, named := nominated[lower]; hop || named {
			delete(h, k)
		}
	}
}

// dispatchHeader reads a proof-covered dispatch header exactly as the proof transcript saw
// it (repeated lines coalesced), so the value acted on is always the value that was signed.
func dispatchHeader(lower map[string][][]byte, name string) string {
	return string(coalesceWireHeaderBytes(name, lower[name]).Bytes)
}

// parseDispatchHeaderMap decodes the JSON `{name: value | [values]}` carried by
// `x-mw-request-headers` and `x-resolved-headers`. Empty input is "absent" (nil, true).
func parseDispatchHeaderMap(raw string) (http.Header, bool) {
	if raw == "" {
		return nil, true
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil || parsed == nil {
		return nil, false
	}
	out := make(http.Header, len(parsed))
	for k, v := range parsed {
		if k == "" {
			return nil, false
		}
		switch val := v.(type) {
		case string:
			out.Add(k, val)
		case []any:
			for _, item := range val {
				s, ok := item.(string)
				if !ok {
					return nil, false
				}
				out.Add(k, s)
			}
		default:
			return nil, false
		}
	}
	return out, true
}

// splitCookiesString splits a comma-joined list of Set-Cookie values without breaking on the
// comma inside an `Expires` date (port of the helper Next and src/pool-server use).
func splitCookiesString(s string) []string {
	var out []string
	pos := 0
	skipWhitespace := func() bool {
		for pos < len(s) && (s[pos] == ' ' || s[pos] == '\t' || s[pos] == '\n' || s[pos] == '\r') {
			pos++
		}
		return pos < len(s)
	}
	for pos < len(s) {
		start := pos
		separatorFound := false
		for skipWhitespace() {
			if s[pos] != ',' {
				pos++
				continue
			}
			lastComma := pos
			pos++
			skipWhitespace()
			nextStart := pos
			for pos < len(s) && s[pos] != '=' && s[pos] != ';' && s[pos] != ',' {
				pos++
			}
			if pos < len(s) && s[pos] == '=' {
				// The comma was a cookie separator: the next token is `name=`.
				separatorFound = true
				pos = nextStart
				out = append(out, s[start:lastComma])
				start = pos
			} else {
				pos = lastComma + 1
			}
		}
		if !separatorFound || pos >= len(s) {
			out = append(out, s[start:])
		}
	}
	return out
}

// applyMiddlewareRequestHeaders replaces dst with middleware's authoritative request headers
// (port of src/pool-server/dispatch.ts applyMiddlewareRequestHeaders plus the Go hop's
// connection-header rules). It returns the Host middleware set, or "" to keep the original.
//
//   - `x-middleware-set-cookie` is projected into `Cookie` so the handler reads the cookies
//     middleware just set; every other `x-middleware-*` header is dropped.
//   - `X-Forwarded-Proto` is the LB's wire value or nothing: the protocol witness never comes
//     from inside `x-mw-request-headers`.
//   - Connection-scoped headers and `Content-Length` describe another hop's framing.
func applyMiddlewareRequestHeaders(dst, mw http.Header, wireProto []string) (host string) {
	clear(dst)
	nominated := connectionTokens(mw)
	var setCookies []string
	for k, vals := range mw {
		lower := strings.ToLower(k)
		_, hop := requestHopByHopHeaders[lower]
		_, named := nominated[lower]
		switch {
		case lower == "x-middleware-set-cookie":
			for _, v := range vals {
				setCookies = append(setCookies, splitCookiesString(v)...)
			}
		case hop, named, lower == "content-length", strings.HasPrefix(lower, "x-middleware-"):
		case lower == "host":
			host = vals[0]
		default:
			dst[k] = slices.Clone(vals)
		}
	}
	if len(setCookies) > 0 {
		var pairs []string
		for _, existing := range dst.Values("Cookie") {
			if existing != "" {
				pairs = append(pairs, existing)
			}
		}
		for _, setCookie := range setCookies {
			if nameValue, _, _ := strings.Cut(strings.TrimSpace(setCookie), ";"); nameValue != "" {
				pairs = append(pairs, nameValue)
			}
		}
		if len(pairs) > 0 {
			dst.Set("Cookie", strings.Join(pairs, "; "))
		}
	}
	dst.Del("X-Forwarded-Proto")
	if len(wireProto) > 0 {
		dst["X-Forwarded-Proto"] = slices.Clone(wireProto)
	}
	return host
}

// mergeResolvedHeaders applies the routing verdict's response headers (next.config headers()
// plus middleware response headers) over the handler's, mirroring
// src/pool-server/dispatch.ts mergeResolvedHeadersIntoHeadersArg: the resolved value REPLACES
// the handler's, except `Set-Cookie` (appended), `Link` (resolved first, then each handler
// value it lacks) and `Vary` (case-insensitive token union; `*` stands alone).
func mergeResolvedHeaders(resp, resolved http.Header) {
	for k, vals := range resolved {
		lower := strings.ToLower(k)
		_, hop := requestHopByHopHeaders[lower]
		switch {
		case hop, lower == "content-length":
			// The response framing belongs to this hop, not to the routing verdict.
		case lower == "set-cookie":
			for _, v := range vals {
				for _, cookie := range splitCookiesString(v) {
					resp.Add(k, cookie)
				}
			}
		case lower == "link":
			merged := slices.Clone(vals)
			for _, v := range resp.Values(k) {
				if v != "" && !slices.Contains(merged, v) {
					merged = append(merged, v)
				}
			}
			resp[k] = merged
		case lower == "vary":
			var tokens []string
			seen := make(map[string]struct{})
			for _, list := range append(slices.Clone(vals), resp.Values(k)...) {
				for _, raw := range strings.Split(list, ",") {
					token := strings.TrimSpace(raw)
					if _, dup := seen[strings.ToLower(token)]; token == "" || dup {
						continue
					}
					seen[strings.ToLower(token)] = struct{}{}
					tokens = append(tokens, token)
				}
			}
			if _, star := seen["*"]; star {
				tokens = []string{"*"}
			}
			resp.Set(k, strings.Join(tokens, ", "))
		default:
			resp[k] = slices.Clone(vals)
		}
	}
}

// stripInternalResponseHeaders removes Next's private response transport from what the client
// sees: every `x-middleware-*` header and the cache-tag list `next start` never exposes.
func stripInternalResponseHeaders(h http.Header) {
	for k := range h {
		lower := strings.ToLower(k)
		if strings.HasPrefix(lower, "x-middleware-") || lower == "x-next-cache-tags" {
			delete(h, k)
		}
	}
}

func declaresNoStore(cacheControls []string) bool {
	for _, value := range cacheControls {
		for _, directive := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(directive), "no-store") {
				return true
			}
		}
	}
	return false
}

var (
	cacheControlToken      = regexp.MustCompile("^[!#$%&'*+\\-.^`|~0-9A-Za-z]+$")
	cacheControlQuoted     = regexp.MustCompile(`^"((?:[^"\\]|\\.)*)"$`)
	cacheControlQuotedPair = regexp.MustCompile(`\\([\t !-~\x{0080}-\x{00ff}])`)
	positiveCacheSeconds   = regexp.MustCompile(`^0*[1-9][0-9]*$`)
)

// cacheTagEligible mirrors src/cdn-tags.ts and src/cache-control.ts. Quoted field lists
// can contain commas or directive names, which must not be interpreted on their own.
func cacheTagEligible(cacheControl string) bool {
	var sharedMaxAge, hasSharedMaxAge, maxAge, stale, veto bool
	start := 0
	quoted, escaped := false, false
	for i := 0; i <= len(cacheControl); i++ {
		if i < len(cacheControl) {
			switch {
			case escaped:
				escaped = false
			case quoted && cacheControl[i] == '\\':
				escaped = true
			case cacheControl[i] == '"':
				quoted = !quoted
			}
			if cacheControl[i] != ',' || quoted {
				continue
			}
		}
		name, value, qualified := strings.Cut(cacheControl[start:i], "=")
		start = i + 1
		name = strings.ToLower(strings.TrimSpace(name))
		if !qualified {
			switch name {
			case "immutable", "no-store", "no-cache", "private":
				veto = true
			}
			continue
		}
		value = strings.TrimSpace(value)
		if match := cacheControlQuoted.FindStringSubmatch(value); match != nil {
			value = cacheControlQuotedPair.ReplaceAllString(match[1], "$1")
		} else if !cacheControlToken.MatchString(value) {
			continue
		}
		positive := positiveCacheSeconds.MatchString(value)
		switch name {
		case "s-maxage":
			hasSharedMaxAge = true
			sharedMaxAge = sharedMaxAge || positive
		case "max-age":
			maxAge = maxAge || positive
		case "stale-while-revalidate", "stale-if-error":
			stale = stale || positive
		}
	}
	return !veto && (stale || sharedMaxAge || (!hasSharedMaxAge && maxAge))
}

// --- Supervised child Go routes process ---

// childSupervisor keeps the Go routes binary running on a loopback port. It mirrors
// GoProcessManager in src/pool-server/go-runtime.ts: a start that does not listen in time is
// killed, crashes back off exponentially, and a run of consecutive failed starts gives up so
// the pod exits and Kubernetes restarts it (CrashLoopBackOff) instead of serving 503 forever.
type childSupervisor struct {
	executable string
	cwd        string
	port       int
	addr       string

	startupTimeout  time.Duration
	settle          time.Duration
	minBackoff      time.Duration
	maxBackoff      time.Duration
	stableAfter     time.Duration
	maxRapidCrashes int

	// Readiness belongs to one spawn: it holds only while the generation that became ready is
	// still the live one, so a probe result can never mark a dead or replaced child ready.
	liveGen  atomic.Uint64
	readyGen atomic.Uint64

	gaveUp chan struct{}
	done   chan struct{}
}

func newChildSupervisor(executable, cwd string, port int) *childSupervisor {
	return &childSupervisor{
		executable:      executable,
		cwd:             cwd,
		port:            port,
		addr:            net.JoinHostPort("127.0.0.1", strconv.Itoa(port)),
		startupTimeout:  15 * time.Second,
		settle:          50 * time.Millisecond,
		minBackoff:      250 * time.Millisecond,
		maxBackoff:      10 * time.Second,
		stableAfter:     30 * time.Second,
		maxRapidCrashes: 6,
		gaveUp:          make(chan struct{}),
		done:            make(chan struct{}),
	}
}

func (s *childSupervisor) Ready() bool {
	live := s.liveGen.Load()
	return live != 0 && s.readyGen.Load() == live
}

// GaveUp is closed when the child failed to start maxRapidCrashes times in a row.
func (s *childSupervisor) GaveUp() <-chan struct{} { return s.gaveUp }

func (s *childSupervisor) Start(ctx context.Context) { go s.runLoop(ctx) }

func (s *childSupervisor) Wait() { <-s.done }

func (s *childSupervisor) runLoop(ctx context.Context) {
	defer close(s.done)
	rapidCrashes := 0
	for gen := uint64(1); ctx.Err() == nil; gen++ {
		ranStable := s.runChild(ctx, gen)
		s.liveGen.Store(0)
		if ctx.Err() != nil {
			return
		}
		// A child that served for a while and then died is an ordinary crash: restart promptly
		// and forget earlier failures. One that dies during startup, or right after it, is a
		// crash loop in the making and must back off.
		backoff := s.minBackoff
		if ranStable {
			rapidCrashes = 0
		} else {
			rapidCrashes++
			if rapidCrashes >= s.maxRapidCrashes {
				log.Printf("go-front: giving up on the Go routes binary after %d consecutive failed starts", rapidCrashes)
				close(s.gaveUp)
				return
			}
			backoff = min(s.maxBackoff, s.minBackoff<<(rapidCrashes-1))
		}
		log.Printf("go-front: restarting the Go routes binary in %v", backoff)
		if !sleepWithContext(ctx, backoff) {
			return
		}
	}
}

// runChild runs one spawn to completion and reports whether it served long enough to count
// as stable.
func (s *childSupervisor) runChild(ctx context.Context, gen uint64) (ranStable bool) {
	cmd := exec.Command(s.executable)
	cmd.Dir = s.cwd
	cmd.Env = childProcessEnv(os.Environ(), s.port)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		log.Printf("go-front: failed to start child %q: %v", s.executable, err)
		return false
	}
	s.liveGen.Store(gen)

	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()

	probeCtx, cancelProbe := context.WithTimeout(ctx, s.startupTimeout)
	defer cancelProbe()
	listening := make(chan bool, 1)
	go func() {
		// The port was free when it was picked but is not reserved, so another process could
		// answer the probe. The generated program exits when its listen fails; the settle
		// delay gives that exit time to land before the port counts as the child's.
		listening <- waitForTCP(probeCtx, s.addr) && sleepWithContext(ctx, s.settle)
	}()

	var readyAt time.Time
	for {
		select {
		case err := <-exited:
			log.Printf("go-front: child Go routes binary exited (%v)", err)
			return !readyAt.IsZero() && time.Since(readyAt) >= s.stableAfter
		case ok := <-listening:
			listening = nil
			if ctx.Err() != nil {
				continue
			}
			if !ok {
				log.Printf("go-front: child did not accept connections on %s within %v; killing it", s.addr, s.startupTimeout)
				_ = cmd.Process.Kill()
				continue
			}
			select {
			case err := <-exited:
				log.Printf("go-front: %s answered but the child had exited (%v)", s.addr, err)
				return false
			default:
			}
			readyAt = time.Now()
			s.readyGen.Store(gen)
			log.Printf("go-front: child Go routes binary ready on %s", s.addr)
		case <-ctx.Done():
			s.liveGen.Store(0)
			stopChildProcess(cmd, exited)
			return false
		}
	}
}

func stopChildProcess(cmd *exec.Cmd, exited <-chan error) {
	_ = cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-exited:
		return
	case <-time.After(5 * time.Second):
	}
	_ = cmd.Process.Kill()
	select {
	case <-exited:
	case <-time.After(2 * time.Second):
	}
}

// pickLoopbackPort returns an OS-assigned free loopback port other than the server's own.
func pickLoopbackPort(excludePort int) (int, error) {
	for range 16 {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return 0, err
		}
		port := ln.Addr().(*net.TCPAddr).Port
		_ = ln.Close()
		if port != excludePort {
			return port, nil
		}
	}
	return 0, errors.New("could not allocate an internal loopback port distinct from PORT")
}

// Withheld from the child: a Go handler has no API that consumes these, so handing them to
// a second process only widens where they can leak from (superset of WITHHELD_ENV in
// src/pool-server/go-runtime.ts). PORT and ADAPTER_K8S_LISTEN_HOST are go-front's own
// listener; the child gets its loopback PORT instead. HOSTNAME is left as Kubernetes set it.
var childWithheldEnv = nameSet(
	"INTERNAL_HEADER_SECRET", "INTERNAL_SECRET", "ADAPTER_K8S_INTERNAL_SECRET_KEY",
	"VALKEY_URL", "VALKEY_AUTH", "VALKEY_CA_CERT",
	"__NEXT_PREVIEW_MODE_ID", "__NEXT_PREVIEW_MODE_SIGNING_KEY", "__NEXT_PREVIEW_MODE_ENCRYPTION_KEY",
	"__NEXT_GO_TOKEN",
	"PORT", "ADAPTER_K8S_LISTEN_HOST",
)

func childProcessEnv(baseEnv []string, childPort int) []string {
	env := make([]string, 0, len(baseEnv)+1)
	for _, entry := range baseEnv {
		key, _, _ := strings.Cut(entry, "=")
		if _, withheld := childWithheldEnv[key]; !withheld {
			env = append(env, entry)
		}
	}
	return append(env, "PORT="+strconv.Itoa(childPort))
}

func waitForTCP(ctx context.Context, addr string) bool {
	dialer := &net.Dialer{Timeout: 200 * time.Millisecond}
	for {
		conn, err := dialer.DialContext(ctx, "tcp", addr)
		if err == nil {
			_ = conn.Close()
			return true
		}
		if !sleepWithContext(ctx, 50*time.Millisecond) {
			return false
		}
	}
}

func sleepWithContext(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// --- Front proxy handler ---

type frontConfig struct {
	InternalSecret string
	PoolName       string
	Manifest       *routingManifest
	// AllowedOutputs maps every spelling the routing tier may send in `x-output-id` (the
	// pool-manifest key, the output's pathname, its id) to the output's canonical id.
	AllowedOutputs map[string]string
	// ProofHeaderNames defaults to buildProofHeaderNames(Manifest).
	ProofHeaderNames   []string
	ChildAddr          string
	ChildReady         func() bool
	FallbackURL        *url.URL
	TrustForwardedHost bool
	NowMs              func() int64
	ProofMaxAge        time.Duration
	// HeadTimeout bounds how long an upstream may take to send its response head. It
	// defaults to the pool's configured timeout, then ADAPTER_K8S_HANDLER_TIMEOUT_MS, then 60s.
	HeadTimeout           time.Duration
	MaxVerifyBody         int64
	MaxInFlightVerifyBody int64
}

type goFront struct {
	cfg                 frontConfig
	cdnTag              string
	coveredHeaders      []string
	draining            atomic.Bool
	inFlightVerifyBytes atomic.Int64
	childProxy          *httputil.ReverseProxy
	fallbackProxy       *httputil.ReverseProxy
}

// dispatch is the verified routing verdict for one request to the Go child.
type dispatch struct {
	outputID         string   // canonical output id, stamped as x-matched-path
	target           *url.URL // rewrite destination; nil keeps the request URL
	mwRequestHeaders http.Header
	resolvedHeaders  http.Header
	mwStatus         int
	forwardedHost    string
	noCache          bool
}

type dispatchKey struct{}

func newGoFront(cfg frontConfig) *goFront {
	if cfg.NowMs == nil {
		cfg.NowMs = func() int64 { return time.Now().UnixMilli() }
	}
	if cfg.ProofMaxAge <= 0 {
		cfg.ProofMaxAge = dispatchProofMaxAge()
	}
	if cfg.HeadTimeout <= 0 {
		cfg.HeadTimeout = handlerHeadTimeout()
		if cfg.Manifest != nil {
			if ms := cfg.Manifest.PoolResponseHeadTimeouts[cfg.PoolName]; ms > 0 {
				cfg.HeadTimeout = time.Duration(ms) * time.Millisecond
			}
		}
	}
	if cfg.MaxVerifyBody <= 0 {
		cfg.MaxVerifyBody = defaultMaxVerifiedBytes
	}
	if cfg.MaxInFlightVerifyBody <= 0 {
		cfg.MaxInFlightVerifyBody = defaultMaxInFlightBodyBytes
	}
	if cfg.ProofHeaderNames == nil {
		cfg.ProofHeaderNames = buildProofHeaderNames(cfg.Manifest)
	}
	f := &goFront{cfg: cfg, coveredHeaders: proofCoveredHeaderNames(cfg.ProofHeaderNames)}
	if cfg.Manifest != nil && cfg.Manifest.BuildID != "" {
		f.cdnTag = fmt.Sprintf("build-%x", sha256.Sum256([]byte(cfg.Manifest.BuildID)))
	}
	// Only the response HEAD is bounded here, so a streaming / SSE handler is not cut off
	// mid-body. A whole-response deadline applies only where the route asked for one.
	transport := &http.Transport{
		DisableCompression:    true,
		MaxIdleConnsPerHost:   64,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: cfg.HeadTimeout,
	}
	f.childProxy = &httputil.ReverseProxy{
		Rewrite:        f.rewriteChildRequest,
		ModifyResponse: f.modifyChildResponse,
		Transport:      transport,
		FlushInterval:  -1,
		ErrorHandler:   proxyErrorHandler,
	}
	f.fallbackProxy = &httputil.ReverseProxy{
		Rewrite:       f.rewriteFallbackRequest,
		Transport:     transport,
		FlushInterval: -1,
		ErrorHandler:  proxyErrorHandler,
	}
	return f
}

func (f *goFront) MarkDraining() { f.draining.Store(true) }

func (f *goFront) IsReady() bool {
	return !f.draining.Load() && f.cfg.ChildReady()
}

// routeMaxDuration is the route's explicit `maxDuration`, or 0 when it declared none.
func (f *goFront) routeMaxDuration(wireOutputID, canonicalOutputID string) time.Duration {
	if f.cfg.Manifest == nil {
		return 0
	}
	for _, key := range []string{wireOutputID, canonicalOutputID} {
		if ms := f.cfg.Manifest.RouteExecutionTimeouts[key]; ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return 0
}

func (f *goFront) hasMiddleware() bool {
	return f.cfg.Manifest != nil && f.cfg.Manifest.Middleware != nil
}

// hasConditionalMiddlewareMatchers reports whether any middleware matcher gates on headers,
// cookies, query parameters or host (`has`/`missing`). Cloud CDN cache keys exclude Cookie and
// Authorization, so a `skip-nomatch` response on a conditionally matched build could be cached
// and served to a request that would have run middleware (Invariant #2). Because Go's RE2
// cannot compile Next's lookahead path regexes, any build with conditional matchers forces
// `no-cache` on `skip-nomatch` responses as well.
func (f *goFront) hasConditionalMiddlewareMatchers() bool {
	if !f.hasMiddleware() {
		return false
	}
	for _, m := range f.cfg.Manifest.Middleware.Matchers {
		if len(m.Has) > 0 || len(m.Missing) > 0 {
			return true
		}
	}
	return false
}

func (f *goFront) reserveVerifyBytes(n int64) bool {
	if n <= 0 {
		return true
	}
	for {
		cur := f.inFlightVerifyBytes.Load()
		if cur+n > f.cfg.MaxInFlightVerifyBody {
			return false
		}
		if f.inFlightVerifyBytes.CompareAndSwap(cur, cur+n) {
			return true
		}
	}
}

// readBodyWithBudget reads r.Body for body-digest verification while enforcing both the
// per-request cap (`413`) and the aggregate replica-wide in-flight cap (`503`). On success the
// caller owns `reserved` bytes of budget and MUST subtract them once the request completes.
func (f *goFront) readBodyWithBudget(r *http.Request) (body []byte, reserved int64, errStatus int) {
	defer func() { _ = r.Body.Close() }()
	if r.ContentLength > f.cfg.MaxVerifyBody {
		return nil, 0, http.StatusRequestEntityTooLarge
	}
	var buf bytes.Buffer
	chunk := make([]byte, 32*1024)
	release := func() {
		if reserved > 0 {
			f.inFlightVerifyBytes.Add(-reserved)
			reserved = 0
		}
	}
	for {
		n, err := r.Body.Read(chunk)
		if n > 0 {
			if int64(buf.Len())+int64(n) > f.cfg.MaxVerifyBody {
				release()
				return nil, 0, http.StatusRequestEntityTooLarge
			}
			if !f.reserveVerifyBytes(int64(n)) {
				release()
				return nil, 0, http.StatusServiceUnavailable
			}
			reserved += int64(n)
			buf.Write(chunk[:n])
		}
		if err == io.EOF {
			return buf.Bytes(), reserved, 0
		}
		if err != nil {
			release()
			return nil, 0, http.StatusBadRequest
		}
	}
}

func (f *goFront) middlewareVerdictAllowed(mwEvaluated string) bool {
	switch mwEvaluated {
	case "ran", "skip-nomatch":
		return true
	case "none", "":
		return !f.hasMiddleware()
	}
	return false
}

func respondError(w http.ResponseWriter, status int) {
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, http.StatusText(status), status)
}

func (f *goFront) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/healthz":
		w.Header().Set("Cache-Control", "no-store")
		_, _ = io.WriteString(w, "ok")
	case "/readyz":
		w.Header().Set("Cache-Control", "no-store")
		if f.IsReady() {
			_, _ = io.WriteString(w, "ready")
		} else {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, "not ready")
		}
	default:
		f.handleAppRequest(w, r)
	}
}

func (f *goFront) handleAppRequest(w http.ResponseWriter, r *http.Request) {
	lower := lowerHeaders(r.Header)

	trusted := false
	var declaredBodyDigest []byte
	if proofs := lower[internalDispatchProofHeader]; f.cfg.InternalSecret != "" && len(proofs) == 1 {
		verdict := verifyDispatchProof(
			f.cfg.InternalSecret,
			r.Method,
			requestTargetBytes(r),
			requestAuthority(r),
			lower,
			f.coveredHeaders,
			string(proofs[0]),
			f.cfg.NowMs(),
			f.cfg.ProofMaxAge.Milliseconds(),
		)
		trusted = verdict.Trusted
		declaredBodyDigest = verdict.BodyDigest
	}

	// Enforce body-digest binding BEFORE trusting any dispatch header (A0-DP-5).
	// Re-attach the buffered body so whichever target receives it (Go child or
	// fallback Node pool) sees the complete original payload.
	if trusted && declaredBodyDigest != nil {
		body, reserved, errStatus := f.readBodyWithBudget(r)
		if reserved > 0 {
			defer f.inFlightVerifyBytes.Add(-reserved)
		}
		if errStatus != 0 {
			if errStatus == http.StatusServiceUnavailable {
				w.Header().Set("Retry-After", "1")
			}
			respondError(w, errStatus)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		r.ContentLength = int64(len(body))
		trusted = dispatchProofBodyMatches(declaredBodyDigest, body)
	}

	if trusted && f.tryProxyToGoChild(w, r, lower) {
		return
	}
	f.handleFallback(w, r)
}

// tryProxyToGoChild serves a proof-verified request from the Go child. It returns false when
// the verdict belongs to another pool or requires fresh resolution (wrong pool, external
// rewrite, unevaluated middleware); the caller then hands the request to the fallback pool.
// Once the proof has verified for an output this pool owns, corrupt signed dispatch metadata
// fails closed with 502 instead of bouncing to the fallback pool.
func (f *goFront) tryProxyToGoChild(w http.ResponseWriter, r *http.Request, lower map[string][][]byte) bool {
	// External rewrites belong to the Node pool, not the Go routes binary.
	if dispatchHeader(lower, "x-external-rewrite-url") != "" {
		return false
	}
	mwEvaluated := dispatchHeader(lower, "x-mw-evaluated")
	if !f.middlewareVerdictAllowed(mwEvaluated) {
		return false
	}
	wireOutputID := dispatchHeader(lower, "x-output-id")
	outputID, allowed := f.cfg.AllowedOutputs[wireOutputID]
	if !allowed || wireOutputID == "" {
		return false
	}

	d := &dispatch{
		outputID:      outputID,
		forwardedHost: dispatchHeader(lower, "x-adapter-k8s-forwarded-host"),
		// Invariant #2: Cloud CDN sits in front of the middleware callout, so a cached
		// response would bypass middleware. Every middleware-covered response must revalidate,
		// including `skip-nomatch` when any matcher has `has`/`missing` conditions.
		noCache: mwEvaluated == "ran" ||
			(f.hasMiddleware() && (mwEvaluated != "skip-nomatch" || f.hasConditionalMiddlewareMatchers())),
	}
	var ok bool
	if d.mwRequestHeaders, ok = parseDispatchHeaderMap(dispatchHeader(lower, "x-mw-request-headers")); !ok {
		respondError(w, http.StatusBadGateway)
		return true
	}
	if d.resolvedHeaders, ok = parseDispatchHeaderMap(dispatchHeader(lower, "x-resolved-headers")); !ok {
		respondError(w, http.StatusBadGateway)
		return true
	}
	if raw := dispatchHeader(lower, "x-mw-response-status"); raw != "" {
		status, err := strconv.Atoi(raw)
		if err != nil || len(raw) != 3 || status < 200 || status > 599 {
			respondError(w, http.StatusBadGateway)
			return true
		}
		d.mwStatus = status
	}
	// The rewrite destination is used verbatim, path AND query: the routing tier already
	// merged the query, so a destination without one means the handler gets none.
	if raw := dispatchHeader(lower, "x-invoke-path"); raw != "" {
		target, err := url.ParseRequestURI(raw)
		if err != nil || !strings.HasPrefix(raw, "/") {
			respondError(w, http.StatusBadGateway)
			return true
		}
		d.target = target
	}

	// Only an explicit `maxDuration` or an upstream execution deadline bounds the whole
	// response; without one the handler may stream for as long as it likes.
	maxDuration := f.routeMaxDuration(wireOutputID, outputID)
	if raw := dispatchHeader(lower, "x-adapter-k8s-execution-deadline"); raw != "" {
		deadlineMs, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || deadlineMs <= 0 {
			respondError(w, http.StatusBadGateway)
			return true
		}
		remaining := time.Duration(deadlineMs-f.cfg.NowMs()) * time.Millisecond
		if remaining <= 0 {
			respondError(w, http.StatusGatewayTimeout)
			return true
		}
		if maxDuration == 0 || remaining < maxDuration {
			maxDuration = remaining
		}
	}

	if !f.cfg.ChildReady() {
		// The child is restarting. Readiness already reports 503; a request that raced it
		// gets a retryable answer rather than a connection error.
		w.Header().Set("Retry-After", "1")
		respondError(w, http.StatusServiceUnavailable)
		return true
	}

	ctx := context.WithValue(r.Context(), dispatchKey{}, d)
	if maxDuration > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, maxDuration)
		defer cancel()
	}
	f.childProxy.ServeHTTP(w, r.WithContext(ctx))
	return true
}

// restoreWireHeaders copies forwarding witnesses back from the inbound request:
// ReverseProxy removes them from the outbound one before Rewrite runs.
func restoreWireHeaders(p *httputil.ProxyRequest, names ...string) {
	for _, name := range names {
		if values, ok := p.In.Header[name]; ok {
			p.Out.Header[name] = slices.Clone(values)
		}
	}
}

func (f *goFront) rewriteChildRequest(p *httputil.ProxyRequest) {
	d := p.In.Context().Value(dispatchKey{}).(*dispatch)
	target := p.In.URL
	if d.target != nil {
		target = d.target
	}
	p.Out.URL = &url.URL{
		Scheme:   "http",
		Host:     f.cfg.ChildAddr,
		Path:     target.Path,
		RawPath:  target.RawPath,
		RawQuery: target.RawQuery,
	}
	p.Out.Host = p.In.Host

	h := p.Out.Header
	restoreWireHeaders(p, "Forwarded", "X-Forwarded-For", "X-Forwarded-Proto")
	if d.mwRequestHeaders != nil {
		// Authoritative middleware request-header replacement (N40).
		if host := applyMiddlewareRequestHeaders(h, d.mwRequestHeaders, p.In.Header["X-Forwarded-Proto"]); host != "" {
			p.Out.Host = host
		}
	}
	stripInternalHeaders(h)
	stripRequestHopByHop(h)
	h.Del(fallbackHopHeader)

	// X-Forwarded-Host is never the client's wire value (ReverseProxy already removed that).
	// A middleware-authored one survives from the replacement above; otherwise the
	// proof-verified dispatch host wins, then the proof-bound Host when the operator opted in.
	switch {
	case h.Get("X-Forwarded-Host") != "":
	case d.forwardedHost != "":
		h.Set("X-Forwarded-Host", d.forwardedHost)
	case f.cfg.TrustForwardedHost && p.In.Host != "":
		h.Set("X-Forwarded-Host", p.In.Host)
	}

	// The child runs whichever handler x-matched-path names and authorizes nothing itself,
	// so the header is rebuilt from this pool's own manifest, never from the request.
	h.Set("X-Matched-Path", d.outputID)
}

func (f *goFront) modifyChildResponse(resp *http.Response) error {
	d := resp.Request.Context().Value(dispatchKey{}).(*dispatch)
	mergeResolvedHeaders(resp.Header, d.resolvedHeaders)
	stripInternalResponseHeaders(resp.Header)
	// Keep handler failures, redirects and other deliberate statuses; only a plain success
	// takes the middleware rewrite's status (dispatch.ts installResolvedResponseHeaders).
	if d.mwStatus != 0 && resp.StatusCode == http.StatusOK {
		resp.StatusCode = d.mwStatus
	}
	// `no-store` is already stronger than the forced `no-cache`; never weaken it.
	if d.noCache && !declaresNoStore(resp.Header.Values("Cache-Control")) {
		resp.Header.Set("Cache-Control", "no-cache")
		resp.Header.Del("Cache-Tag")
	} else if !d.noCache && f.cdnTag != "" && cacheTagEligible(strings.Join(resp.Header.Values("Cache-Control"), ",")) {
		resp.Header.Set("Cache-Tag", f.cdnTag)
	}
	return nil
}

func proxyErrorHandler(w http.ResponseWriter, r *http.Request, err error) {
	var netErr net.Error
	switch {
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &netErr) && netErr.Timeout():
		respondError(w, http.StatusGatewayTimeout)
	case errors.Is(err, context.Canceled):
		// The client went away; there is nobody to answer.
	default:
		log.Printf("go-front: upstream request failed: %v", err)
		respondError(w, http.StatusBadGateway)
	}
}

// handleFallback forwards a request this pool cannot serve itself to the sibling Node pool,
// which runs full local resolution including middleware (Invariant #1).
func (f *goFront) handleFallback(w http.ResponseWriter, r *http.Request) {
	if f.cfg.FallbackURL == nil {
		respondError(w, http.StatusForbidden)
		return
	}
	// The fallback pool sends Go routes back here with a proof this server accepts. A request
	// that returns still marked as a fallback hop was rejected twice: stop instead of looping.
	if r.Header.Get(fallbackHopHeader) != "" {
		respondError(w, http.StatusBadGateway)
		return
	}
	f.fallbackProxy.ServeHTTP(w, r)
}

func (f *goFront) rewriteFallbackRequest(p *httputil.ProxyRequest) {
	p.Out.URL.Scheme = f.cfg.FallbackURL.Scheme
	p.Out.URL.Host = f.cfg.FallbackURL.Host
	p.Out.Host = p.In.Host
	restoreWireHeaders(p, "Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto")
	// Strip EVERY internal dispatch header so the fallback pool cannot mistake this for a
	// resolved request, then mark the hop.
	stripInternalHeaders(p.Out.Header)
	p.Out.Header.Set(fallbackHopHeader, "1")
}

// --- Process lifecycle ---

// serveUntilStopped serves until ctx is cancelled, then gives in-flight requests up to
// `timeout` to finish before closing their connections.
func serveUntilStopped(ctx context.Context, server *http.Server, listener net.Listener, timeout time.Duration) error {
	drained := make(chan struct{})
	go func() {
		defer close(drained)
		<-ctx.Done()
		drain, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		if err := server.Shutdown(drain); err != nil {
			_ = server.Close()
		}
	}()
	if err := server.Serve(listener); err != http.ErrServerClosed {
		return err
	}
	<-drained
	return nil
}

// parseSleepSeconds validates the `--sleep` argument: a positive whole number of seconds,
// clamped to an hour so a typo cannot hold a pod in Terminating indefinitely.
func parseSleepSeconds(raw string) (time.Duration, error) {
	seconds, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || seconds <= 0 {
		return 0, fmt.Errorf("--sleep needs a positive whole number of seconds, got %q", raw)
	}
	return min(time.Duration(seconds)*time.Second, maxPreStopSleep), nil
}

// runSleep is the preStop hook: wait out endpoint propagation, returning early on a signal.
func runSleep(raw string) int {
	d, err := parseSleepSeconds(raw)
	if err != nil {
		fmt.Fprintln(os.Stderr, "go-front:", err)
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	sleepWithContext(ctx, d)
	return 0
}

// sanitizeK8sName mirrors src/emit/templates/utils.ts sanitizeK8sName so the per-build
// sibling Service host (`${releaseName}-${pool}-${buildId}`) matches proxyToPool byte-for-byte.
func sanitizeK8sName(name string) string {
	var b strings.Builder
	for i := 0; i < len(name); i++ {
		c := name[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') {
			c = '-'
		}
		b.WriteByte(c)
	}
	sanitized := b.String()
	if len(sanitized) == 0 || sanitized[0] < 'a' || sanitized[0] > 'z' {
		sanitized = "b-" + sanitized
	}
	if len(sanitized) > 63 {
		sanitized = sanitized[:63]
	}
	return strings.Trim(sanitized, "-")
}

func resolveFallbackPoolURL(releaseName, fallbackPool, buildID string) *url.URL {
	if releaseName == "" || fallbackPool == "" || buildID == "" {
		return nil
	}
	return &url.URL{Scheme: "http", Host: sanitizeK8sName(releaseName+"-"+fallbackPool+"-"+buildID) + ":3000"}
}

// resolveExecutableWithin returns the real path of the Go routes binary. Symlinks are
// resolved BEFORE the containment check, so a link inside the app directory cannot point the
// supervisor at a program outside it, and the result must be an executable regular file.
func resolveExecutableWithin(baseDir, relOrAbs string) (string, error) {
	if relOrAbs == "" {
		return "", errors.New("pool-manifest.json is missing goRoutesExecutable")
	}
	base, err := filepath.Abs(baseDir)
	if err == nil {
		base, err = filepath.EvalSymlinks(base)
	}
	if err != nil {
		return "", fmt.Errorf("resolve app directory %q: %w", baseDir, err)
	}
	candidate := relOrAbs
	if !filepath.IsAbs(candidate) {
		candidate = filepath.Join(base, candidate)
	}
	resolved, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return "", fmt.Errorf("goRoutesExecutable %q: %w", relOrAbs, err)
	}
	if rel, err := filepath.Rel(base, resolved); err != nil || !filepath.IsLocal(rel) {
		return "", fmt.Errorf("goRoutesExecutable %q escapes app directory %q", relOrAbs, base)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("goRoutesExecutable %q: %w", relOrAbs, err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
		return "", fmt.Errorf("goRoutesExecutable %q is not an executable file", relOrAbs)
	}
	return resolved, nil
}

// loadManifests reads the baked routing and pool manifests and builds the pool's Go-output
// lookup (see frontConfig.AllowedOutputs).
func loadManifests(configDir string) (*routingManifest, *poolManifest, map[string]string, error) {
	var manifest routingManifest
	var pool poolManifest
	for name, into := range map[string]any{"routing-manifest.json": &manifest, "pool-manifest.json": &pool} {
		path := filepath.Join(configDir, name)
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil, nil, nil, fmt.Errorf("read %s: %w", path, err)
		}
		if err := json.Unmarshal(raw, into); err != nil {
			return nil, nil, nil, fmt.Errorf("parse %s: %w", path, err)
		}
	}
	if manifest.BuildID == "" {
		manifest.BuildID = pool.BuildID
	}

	allowed := make(map[string]string)
	canonical := func(key string, out poolManifestOutput) string {
		for _, id := range []string{out.ID, key, out.Pathname} {
			if id != "" {
				return id
			}
		}
		return ""
	}
	// Next's output id carries no basePath while the manifest key and pathname do, so an id
	// can spell another output's pathname. The routing tier sends the pathname: it wins.
	for key, out := range pool.Outputs {
		if out.Runtime == "go" && out.ID != "" {
			allowed[out.ID] = canonical(key, out)
		}
	}
	for key, out := range pool.Outputs {
		if out.Runtime != "go" {
			continue
		}
		id := canonical(key, out)
		for _, alias := range []string{key, out.Pathname} {
			if alias != "" {
				allowed[alias] = id
			}
		}
		// routeExecutionTimeouts is keyed by pathname; make it reachable by canonical id too.
		if ms := manifest.RouteExecutionTimeouts[out.Pathname]; ms > 0 && manifest.RouteExecutionTimeouts[id] == 0 {
			manifest.RouteExecutionTimeouts[id] = ms
		}
	}
	return &manifest, &pool, allowed, nil
}

func envOr(name, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return fallback
}

func main() {
	if len(os.Args) == 3 && os.Args[1] == "--sleep" {
		os.Exit(runSleep(os.Args[2]))
	}

	cwd, err := os.Getwd()
	if err != nil {
		log.Fatalf("go-front: %v", err)
	}
	portStr := envOr("PORT", "3000")
	listenPort, err := strconv.Atoi(portStr)
	if err != nil || listenPort <= 0 || listenPort > 65535 {
		log.Fatalf("go-front: invalid PORT %q", portStr)
	}
	listenAddr := net.JoinHostPort(envOr("ADAPTER_K8S_LISTEN_HOST", ""), portStr)

	manifest, pool, allowedOutputs, err := loadManifests(envOr("BAKED_CONFIG_DIR", "/app/config"))
	if err != nil {
		log.Fatalf("go-front: %v", err)
	}
	executable, err := resolveExecutableWithin(cwd, strings.TrimSpace(pool.GoRoutesExecutable))
	if err != nil {
		log.Fatalf("go-front: %v", err)
	}
	childPort, err := pickLoopbackPort(listenPort)
	if err != nil {
		log.Fatalf("go-front: %v", err)
	}

	signalCtx, stopSignals := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stopSignals()
	serveCtx, stopServing := context.WithCancel(signalCtx)
	defer stopServing()

	// The child outlives the signal: it is stopped only after in-flight requests have drained.
	childCtx, stopChild := context.WithCancel(context.Background())
	supervisor := newChildSupervisor(executable, cwd, childPort)
	supervisor.Start(childCtx)

	front := newGoFront(frontConfig{
		InternalSecret:     os.Getenv("INTERNAL_HEADER_SECRET"),
		PoolName:           envOr("POOL_NAME", pool.PoolName),
		Manifest:           manifest,
		AllowedOutputs:     allowedOutputs,
		ChildAddr:          supervisor.addr,
		ChildReady:         supervisor.Ready,
		FallbackURL:        resolveFallbackPoolURL(envOr("RELEASE_NAME", ""), strings.TrimSpace(pool.FallbackPool), envOr("NEXT_BUILD_ID", pool.BuildID)),
		TrustForwardedHost: os.Getenv("ADAPTER_K8S_TRUST_FORWARDED_HOST") == "1",
	})

	go func() {
		select {
		case <-signalCtx.Done():
		case <-supervisor.GaveUp():
			stopServing()
		}
		// Withdraw readiness first; the listener keeps serving while endpoints drain.
		front.MarkDraining()
	}()

	server := &http.Server{
		Handler:           front,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       90 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}
	listener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		stopChild()
		supervisor.Wait()
		log.Fatalf("go-front: listen %s: %v", listenAddr, err)
	}
	log.Printf("go-front listening on %s (child %s on %s, %d allowed Go output spellings)",
		listenAddr, executable, supervisor.addr, len(allowedOutputs))

	serveErr := serveUntilStopped(serveCtx, server, listener, shutdownTimeout())
	stopChild()
	supervisor.Wait()
	if serveErr != nil {
		log.Fatalf("go-front: server error: %v", serveErr)
	}
	select {
	case <-supervisor.GaveUp():
		// Exit non-zero so Kubernetes restarts the pod instead of leaving it unready forever.
		log.Fatal("go-front: the Go routes binary cannot be started")
	default:
	}
}
