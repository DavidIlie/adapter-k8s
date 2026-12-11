package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// --- Cross-language dispatch proof parity tests ---

type vectorFixtureFile struct {
	Secret        string              `json:"secret"`
	NowMs         int64               `json:"nowMs"`
	Vectors       []proofVector       `json:"vectors"`
	TamperedCases []tamperedProofCase `json:"tamperedCases"`
}

type proofVector struct {
	Name                     string              `json:"name"`
	Manifest                 routingManifest     `json:"manifest"`
	ExpectedProofHeaderNames []string            `json:"expectedProofHeaderNames"`
	Method                   string              `json:"method"`
	Target                   string              `json:"target"`
	Headers                  map[string][]string `json:"headers"`
	IssuedAtMs               int64               `json:"issuedAtMs"`
	Body                     *string             `json:"body"`
	ExpectedProof            string              `json:"expectedProof"`
}

type tamperedProofCase struct {
	Name            string              `json:"name"`
	BaseVector      string              `json:"baseVector"`
	OverrideMethod  string              `json:"overrideMethod"`
	OverrideTarget  string              `json:"overrideTarget"`
	OverrideHeaders map[string][]string `json:"overrideHeaders"`
	OverrideProof   string              `json:"overrideProof"`
	OverrideNowMs   *int64              `json:"overrideNowMs"`
	ExpectedReason  string              `json:"expectedReason"`
}

func rawHeaderMapToLower(headers map[string][]string) (map[string][][]byte, proofField) {
	lower := make(map[string][][]byte, len(headers))
	for k, vals := range headers {
		lk := strings.ToLower(k)
		for _, v := range vals {
			lower[lk] = append(lower[lk], []byte(v))
		}
	}
	return lower, coalesceWireHeaderBytes("host", lower["host"])
}

func TestCrossLanguageDispatchProofVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "fixtures", "dispatch-proof-vectors.json"))
	if err != nil {
		t.Fatalf("read shared vectors: %v", err)
	}
	var fixture vectorFixtureFile
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse shared vectors: %v", err)
	}
	if got := len(fixture.Vectors) + len(fixture.TamperedCases); got != 18 {
		t.Fatalf("fixture has %d vectors, want all 18", got)
	}
	maxAgeMs := dispatchProofMaxAge().Milliseconds()
	byName := make(map[string]proofVector, len(fixture.Vectors))

	for _, v := range fixture.Vectors {
		byName[v.Name] = v
		t.Run("valid/"+v.Name, func(t *testing.T) {
			gotNames := buildProofHeaderNames(&v.Manifest)
			wantNames := v.ExpectedProofHeaderNames
			if wantNames == nil {
				wantNames = []string{}
			}
			if !reflect.DeepEqual(gotNames, wantNames) {
				t.Fatalf("buildProofHeaderNames mismatch:\n got: %v\nwant: %v", gotNames, wantNames)
			}
			covered := proofCoveredHeaderNames(gotNames)
			lower, authority := rawHeaderMapToLower(v.Headers)
			var bodyDigest []byte
			if v.Body != nil {
				bodyDigest = dispatchBodyDigest([]byte(*v.Body))
			}

			got := computeDispatchProof(fixture.Secret, v.Method, []byte(v.Target), authority, lower, covered, v.IssuedAtMs, bodyDigest)
			if got != v.ExpectedProof {
				t.Fatalf("computeDispatchProof mismatch:\n got: %s\nwant: %s", got, v.ExpectedProof)
			}
			verdict := verifyDispatchProof(fixture.Secret, v.Method, []byte(v.Target), authority, lower, covered, v.ExpectedProof, fixture.NowMs, maxAgeMs)
			if !verdict.Trusted {
				t.Fatalf("verifyDispatchProof rejected a valid vector: %s", verdict.Reason)
			}
			if bodyDigest != nil && !dispatchProofBodyMatches(verdict.BodyDigest, []byte(*v.Body)) {
				t.Fatal("body digest did not match")
			}
		})
	}

	// Present-empty vs absent header must produce distinct proofs.
	if byName["basic-get-empty-query"].ExpectedProof == byName["present-empty-header-distinct-from-absent"].ExpectedProof {
		t.Fatal("present-empty and absent headers produced identical proofs")
	}

	for _, tc := range fixture.TamperedCases {
		t.Run("tampered/"+tc.Name, func(t *testing.T) {
			base, ok := byName[tc.BaseVector]
			if !ok {
				t.Fatalf("unknown base vector %q", tc.BaseVector)
			}
			method, target, headers, proof, nowMs := base.Method, base.Target, base.Headers, base.ExpectedProof, fixture.NowMs
			if tc.OverrideMethod != "" {
				method = tc.OverrideMethod
			}
			if tc.OverrideTarget != "" {
				target = tc.OverrideTarget
			}
			if tc.OverrideHeaders != nil {
				headers = tc.OverrideHeaders
			}
			if tc.OverrideProof != "" {
				proof = tc.OverrideProof
			}
			if tc.OverrideNowMs != nil {
				nowMs = *tc.OverrideNowMs
			}
			lower, authority := rawHeaderMapToLower(headers)
			verdict := verifyDispatchProof(fixture.Secret, method, []byte(target), authority, lower,
				proofCoveredHeaderNames(base.ExpectedProofHeaderNames), proof, nowMs, maxAgeMs)
			if verdict.Trusted || verdict.Reason != tc.ExpectedReason {
				t.Fatalf("verdict = trusted:%v reason:%q, want rejection %q", verdict.Trusted, verdict.Reason, tc.ExpectedReason)
			}
		})
	}
}

// --- HTTP shim test harness ---

const (
	testSecret = "go-front-unit-test-secret"
	testNowMs  = int64(1_800_000_000_000)
	testRoute  = "/api/go/[id]"
)

var (
	noMiddleware   = &routingManifest{}
	withMiddleware = &routingManifest{Middleware: &manifestMiddleware{FilePath: "middleware.js"}}
)

// newTestFront serves go-front in front of `child`, admitting testRoute. `mutate` adjusts
// the config before the server is built.
func newTestFront(t *testing.T, manifest *routingManifest, child http.HandlerFunc, mutate func(*frontConfig)) *httptest.Server {
	t.Helper()
	childSrv := httptest.NewServer(child)
	t.Cleanup(childSrv.Close)
	cfg := frontConfig{
		InternalSecret: testSecret,
		Manifest:       manifest,
		AllowedOutputs: map[string]string{testRoute: testRoute},
		ChildAddr:      strings.TrimPrefix(childSrv.URL, "http://"),
		ChildReady:     func() bool { return true },
		NowMs:          func() int64 { return testNowMs },
	}
	if mutate != nil {
		mutate(&cfg)
	}
	front := httptest.NewServer(newGoFront(cfg))
	t.Cleanup(front.Close)
	return front
}

// signedRequest builds a request carrying a valid dispatch proof over `headers`. A non-nil
// body is bound into the proof.
func signedRequest(t *testing.T, manifest *routingManifest, method, target string, headers map[string]string, body []byte) *http.Request {
	t.Helper()
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, target, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = "app.example.com"
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	var digest []byte
	if body != nil {
		digest = dispatchBodyDigest(body)
	}
	req.Header.Set("X-Internal-Dispatch-Proof", computeDispatchProof(
		testSecret, req.Method, requestTargetBytes(req), requestAuthority(req), lowerHeaders(req.Header),
		proofCoveredHeaderNames(buildProofHeaderNames(manifest)), testNowMs, digest,
	))
	return req
}

// compactJSON makes a readable JSON literal safe to send as a header value.
func compactJSON(t *testing.T, raw string) string {
	t.Helper()
	var out bytes.Buffer
	if err := json.Compact(&out, []byte(raw)); err != nil {
		t.Fatal(err)
	}
	return out.String()
}

// goRouteHeaders is the dispatch verdict for testRoute, plus any extra headers.
func goRouteHeaders(mwEvaluated string, extra map[string]string) map[string]string {
	headers := map[string]string{"X-Output-Id": testRoute, "X-Mw-Evaluated": mwEvaluated}
	for k, v := range extra {
		headers[k] = v
	}
	return headers
}

func do(t *testing.T, req *http.Request) (*http.Response, string) {
	t.Helper()
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res, string(body)
}

// captureRequest records the last request the child saw and answers 200.
func captureRequest(got **http.Request) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		*got = r.Clone(context.Background())
		_, _ = io.WriteString(w, "ok")
	}
}

// --- Trusted dispatch to the Go child ---

func TestValidProofReachesChildWithInternalHeadersStripped(t *testing.T) {
	var got *http.Request
	front := newTestFront(t, noMiddleware, func(w http.ResponseWriter, r *http.Request) {
		got = r.Clone(context.Background())
		w.Header().Set("X-Middleware-Set-Cookie", "secret=1")
		w.Header().Set("X-Middleware-Skip", "1")
		w.Header().Set("X-Next-Cache-Tags", "_N_T_/api")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}, nil)

	res, body := do(t, signedRequest(t, noMiddleware, http.MethodGet, front.URL+"/legacy/42?orig=1", goRouteHeaders("none", map[string]string{
		"X-Forwarded-Proto":  "https",
		"X-Client-Header":    "hello",
		"X-Matched-Pathname": testRoute,
		"X-Upstream-Pool":    "go-api",
		// Client-supplied spellings of the internal protocol must never reach the child.
		"X-Internal-Secret":                   "spoofed",
		"X-Matched-Path":                      "/api/go/admin",
		"X-Rewritten-Pathname":                "/api/go/evil",
		"X-Next-Internal-Debug":               "1",
		"X-Prerender-Revalidate":              "preview-id",
		"X-Prerender-Revalidate-If-Generated": "1",
		"X-Adapter-K8s-Fallback-Hop":          "1",
	}), nil))

	if res.StatusCode != http.StatusOK || body != `{"ok":true}` {
		t.Fatalf("response = %d %q", res.StatusCode, body)
	}
	if got.Header.Get("X-Matched-Path") != testRoute || got.Header.Get("X-Client-Header") != "hello" {
		t.Fatalf("child headers = %v", got.Header)
	}
	if got.URL.RequestURI() != "/legacy/42?orig=1" || got.Host != "app.example.com" {
		t.Fatalf("child saw %s on host %s", got.URL.RequestURI(), got.Host)
	}
	if got.Header.Get("X-Forwarded-Proto") != "https" {
		t.Fatalf("wire X-Forwarded-Proto lost: %v", got.Header)
	}
	for name := range got.Header {
		lower := strings.ToLower(name)
		_, banned := edgeStrippedRequestHeaders[lower]
		if (banned && lower != "x-matched-path") || strings.HasPrefix(lower, "x-next-internal-") || lower == "x-adapter-k8s-fallback-hop" {
			t.Errorf("internal header %q leaked to the child", name)
		}
	}
	for _, name := range []string{"X-Middleware-Set-Cookie", "X-Middleware-Skip", "X-Next-Cache-Tags"} {
		if res.Header.Get(name) != "" {
			t.Errorf("internal response header %s leaked to the client", name)
		}
	}
}

func TestMatchedPathIsTheCanonicalOutputIDUnderBasePath(t *testing.T) {
	var got *http.Request
	front := newTestFront(t, noMiddleware, captureRequest(&got), func(cfg *frontConfig) {
		// With basePath "/docs" the routing tier names the output by pathname; the Go binary
		// only knows Next's output id, which carries no basePath.
		cfg.AllowedOutputs = map[string]string{"/docs/api/go/[id]": testRoute, testRoute: testRoute}
	})
	res, _ := do(t, signedRequest(t, noMiddleware, http.MethodGet, front.URL+"/docs/api/go/7", map[string]string{
		"X-Output-Id": "/docs/api/go/[id]", "X-Mw-Evaluated": "none",
	}, nil))
	if res.StatusCode != http.StatusOK || got.Header.Get("X-Matched-Path") != testRoute {
		t.Fatalf("status %d, X-Matched-Path = %q, want %q", res.StatusCode, got.Header.Get("X-Matched-Path"), testRoute)
	}
}

func TestInvokePathIsUsedVerbatimIncludingItsQuery(t *testing.T) {
	cases := []struct{ name, invokePath, want string }{
		{"rewrite with query replaces the original query", "/api/go/42?rewritten=yes", "/api/go/42?rewritten=yes"},
		{"rewrite without query never resurrects the original query", "/api/go/42", "/api/go/42"},
		{"no rewrite keeps the request URL", "", "/short/42?keep=1&x=2"},
		{"encoded path survives", "/api/go/a%2Fb?q=%20", "/api/go/a%2Fb?q=%20"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got *http.Request
			front := newTestFront(t, noMiddleware, captureRequest(&got), nil)
			extra := map[string]string{}
			if tc.invokePath != "" {
				extra["X-Invoke-Path"] = tc.invokePath
			}
			res, _ := do(t, signedRequest(t, noMiddleware, http.MethodGet, front.URL+"/short/42?keep=1&x=2", goRouteHeaders("none", extra), nil))
			if res.StatusCode != http.StatusOK || got.URL.RequestURI() != tc.want {
				t.Fatalf("status %d, child saw %q, want %q", res.StatusCode, got.URL.RequestURI(), tc.want)
			}
		})
	}
}

// The proof signs repeated header lines coalesced, so a signed `a, b` also verifies when it
// arrives as two lines. The value acted on must be that same coalesced value, never line one.
func TestDispatchHeadersAreReadAsTheProofSawThem(t *testing.T) {
	var got *http.Request
	front := newTestFront(t, noMiddleware, captureRequest(&got), nil)
	req := signedRequest(t, noMiddleware, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("none", map[string]string{"X-Invoke-Path": "/api/go/1, /x"}), nil)
	req.Header["X-Invoke-Path"] = []string{"/api/go/1", "/x"}
	if res, _ := do(t, req); res.StatusCode != http.StatusOK || got.URL.Path != "/api/go/1, /x" {
		t.Fatalf("status %d, child path %q, want the signed %q", res.StatusCode, got.URL.Path, "/api/go/1, /x")
	}
}

func TestMiddlewareCoveredResponsesAreForcedNoCache(t *testing.T) {
	withHasMatcher := &routingManifest{
		Middleware: &manifestMiddleware{
			FilePath: "middleware.js",
			Matchers: []middlewareMatcher{{
				Regexp: "^/api/go/.*$",
				Has:    []routeHasCondition{{Type: "header", Key: "x-preview"}},
			}},
		},
	}
	withMissingMatcher := &routingManifest{
		Middleware: &manifestMiddleware{
			FilePath: "middleware.js",
			Matchers: []middlewareMatcher{{
				Regexp:  "^/api/go/.*$",
				Missing: []routeHasCondition{{Type: "cookie", Key: "session"}},
			}},
		},
	}
	cases := []struct {
		name        string
		manifest    *routingManifest
		mwEvaluated string
		handler     string
		want        string
	}{
		{"middleware ran: public caching is replaced", withMiddleware, "ran", "public, max-age=3600", "no-cache"},
		{"middleware ran: missing cache-control is set", withMiddleware, "ran", "", "no-cache"},
		{"middleware ran: no-store is never weakened", withMiddleware, "ran", "private, no-store", "private, no-store"},
		{"unconditional matcher did not cover the route", withMiddleware, "skip-nomatch", "public, max-age=3600", "public, max-age=3600"},
		{"conditional has matcher skip-nomatch is forced no-cache", withHasMatcher, "skip-nomatch", "public, s-maxage=3600", "no-cache"},
		{"conditional missing matcher skip-nomatch is forced no-cache", withMissingMatcher, "skip-nomatch", "public, s-maxage=3600", "no-cache"},
		{"app has no middleware", noMiddleware, "none", "public, max-age=3600", "public, max-age=3600"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			front := newTestFront(t, tc.manifest, func(w http.ResponseWriter, r *http.Request) {
				if tc.handler != "" {
					w.Header().Set("Cache-Control", tc.handler)
				}
				w.Header().Set("Cache-Tag", "build-1")
			}, nil)
			res, _ := do(t, signedRequest(t, tc.manifest, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders(tc.mwEvaluated, nil), nil))
			if got := res.Header.Get("Cache-Control"); got != tc.want {
				t.Fatalf("Cache-Control = %q, want %q", got, tc.want)
			}
			if tagged := res.Header.Get("Cache-Tag") != ""; tagged == (tc.want == "no-cache") {
				t.Fatalf("Cache-Tag present = %v for Cache-Control %q", tagged, tc.want)
			}
		})
	}
}

func TestCacheTagMatchesNodePoolPolicy(t *testing.T) {
	const oldTag = "app-tag"
	const buildTag = "build-ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
	cases := []struct {
		name        string
		buildID     string
		mwEvaluated string
		policies    []string
		want        string
	}{
		{"mutable response replaces the existing tag", "abc", "none", []string{"private=\"field,no-cache,field\", s-maxage=\"60\""}, buildTag},
		{"an immutable asset keeps its own tag", "abc", "none", []string{"max-age=60", "immutable"}, oldTag},
		{"zero shared max-age overrides browser max-age", "abc", "none", []string{"max-age=60", "s-maxage=0"}, oldTag},
		{"stale-while-revalidate grants shared freshness", "abc", "none", []string{"s-maxage=0, stale-while-revalidate=60"}, buildTag},
		{"stale-if-error grants shared freshness", "abc", "none", []string{"max-age=0, stale-if-error=60"}, buildTag},
		{"private vetoes shared freshness", "abc", "none", []string{"private", "s-maxage=60"}, oldTag},
		{"middleware-covered responses get no tag", "abc", "ran", []string{"s-maxage=60"}, ""},
		{"a missing build ID leaves the header alone", "", "none", []string{"s-maxage=60"}, oldTag},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			manifest := &routingManifest{BuildID: tc.buildID}
			front := newTestFront(t, manifest, func(w http.ResponseWriter, _ *http.Request) {
				for _, policy := range tc.policies {
					w.Header().Add("Cache-Control", policy)
				}
				w.Header().Set("Cache-Tag", oldTag)
			}, nil)
			res, _ := do(t, signedRequest(t, manifest, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders(tc.mwEvaluated, nil), nil))
			if got := res.Header.Get("Cache-Tag"); got != tc.want {
				t.Fatalf("Cache-Tag = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestMiddlewareRequestHeadersReplaceTheRequestHeaders(t *testing.T) {
	mwHeaders := `{
		"x-auth-user": "alice",
		"cookie": "a=1",
		"x-middleware-set-cookie": "session=abc; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT, theme=dark; HttpOnly",
		"x-middleware-override-headers": "x-auth-user",
		"host": "tenant.example.com",
		"x-forwarded-proto": "http",
		"x-forwarded-host": "public.example.com"
	}`
	var got *http.Request
	front := newTestFront(t, withMiddleware, captureRequest(&got), nil)
	res, _ := do(t, signedRequest(t, withMiddleware, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("ran", map[string]string{
		"X-Spoofed-User":       "attacker",
		"X-Forwarded-Proto":    "https",
		"X-Mw-Request-Headers": compactJSON(t, mwHeaders),
	}), nil))
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", res.StatusCode)
	}
	want := map[string]string{
		"X-Auth-User":       "alice",
		"X-Spoofed-User":    "",                             // not in the middleware set
		"Cookie":            "a=1; session=abc; theme=dark", // x-middleware-set-cookie projected
		"X-Forwarded-Proto": "https",                        // the wire witness, never middleware's
		"X-Forwarded-Host":  "public.example.com",           // middleware-authored, not clobbered
	}
	for name, value := range want {
		if got.Header.Get(name) != value {
			t.Errorf("%s = %q, want %q", name, got.Header.Get(name), value)
		}
	}
	if got.Host != "tenant.example.com" {
		t.Errorf("Host = %q, want the middleware-set host", got.Host)
	}
	for name := range got.Header {
		if strings.HasPrefix(strings.ToLower(name), "x-middleware-") {
			t.Errorf("%s reached the child", name)
		}
	}
}

func TestApplyMiddlewareRequestHeadersDropsConnectionScopedHeaders(t *testing.T) {
	dst := http.Header{"X-Stale": {"1"}, "X-Forwarded-Proto": {"https"}}
	mw := http.Header{
		"Connection":        {"keep-alive, X-Tunnelled"},
		"X-Tunnelled":       {"1"},
		"Keep-Alive":        {"timeout=5"},
		"Transfer-Encoding": {"chunked"},
		"Upgrade":           {"websocket"},
		"Expect":            {"100-continue"},
		"Content-Length":    {"999"},
		"X-Forwarded-Proto": {"https"},
		"Accept":            {"*/*"},
	}
	// The wire carried no X-Forwarded-Proto, so a middleware-synthesized one is removed.
	host := applyMiddlewareRequestHeaders(dst, mw, nil)
	if want := (http.Header{"Accept": {"*/*"}}); host != "" || !reflect.DeepEqual(dst, want) {
		t.Fatalf("host = %q, headers = %v, want %v", host, dst, want)
	}
}

func TestForwardedHostIsNeverTheClientValue(t *testing.T) {
	cases := []struct {
		name     string
		trust    bool
		dispatch string
		want     string
	}{
		{"default: not forwarded", false, "", ""},
		{"proof-verified dispatch host", false, "edge.example.com", "edge.example.com"},
		{"operator opt-in uses the proof-bound Host", true, "", "app.example.com"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got *http.Request
			front := newTestFront(t, noMiddleware, captureRequest(&got), func(cfg *frontConfig) { cfg.TrustForwardedHost = tc.trust })
			extra := map[string]string{"X-Forwarded-Host": "evil.example.com"}
			if tc.dispatch != "" {
				extra["X-Adapter-K8s-Forwarded-Host"] = tc.dispatch
			}
			do(t, signedRequest(t, noMiddleware, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("none", extra), nil))
			if h := got.Header.Get("X-Forwarded-Host"); h != tc.want {
				t.Fatalf("X-Forwarded-Host = %q, want %q", h, tc.want)
			}
		})
	}
}

func TestResolvedHeadersOverrideHandlerHeaders(t *testing.T) {
	front := newTestFront(t, noMiddleware, func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Frame-Options", "SAMEORIGIN")
		h.Add("Set-Cookie", "handler=1")
		h.Add("Link", "</font.woff2>; rel=preload")
		h.Add("Link", "</routing.css>; rel=preload")
		h.Set("Vary", "RSC, accept-language")
	}, nil)
	resolved := `{
		"x-frame-options": "DENY",
		"x-only-resolved": "1",
		"set-cookie": "mw=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT, mw2=2",
		"link": "</routing.css>; rel=preload",
		"vary": "Accept-Language, Cookie",
		"content-length": "1",
		"x-middleware-rewrite": "/internal"
	}`
	res, body := do(t, signedRequest(t, noMiddleware, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("none", map[string]string{"X-Resolved-Headers": compactJSON(t, resolved)}), nil))
	if res.StatusCode != http.StatusOK || body != "" {
		t.Fatalf("response = %d %q", res.StatusCode, body)
	}
	want := map[string][]string{
		"X-Frame-Options":      {"DENY"}, // replaced, not kept
		"X-Only-Resolved":      {"1"},
		"Set-Cookie":           {"handler=1", "mw=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT", "mw2=2"},
		"Link":                 {"</routing.css>; rel=preload", "</font.woff2>; rel=preload"},
		"Vary":                 {"Accept-Language, Cookie, RSC"},
		"X-Middleware-Rewrite": nil,
	}
	for name, values := range want {
		if got := res.Header.Values(name); !slices.Equal(got, values) {
			t.Errorf("%s = %q, want %q", name, got, values)
		}
	}
}

func TestVaryStarStandsAlone(t *testing.T) {
	resp := http.Header{"Vary": {"RSC"}}
	mergeResolvedHeaders(resp, http.Header{"Vary": {"*"}})
	if got := resp.Values("Vary"); !slices.Equal(got, []string{"*"}) {
		t.Fatalf("Vary = %q, want [*]", got)
	}
}

func TestSplitCookiesString(t *testing.T) {
	got := splitCookiesString("a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/, b=2,c=3; HttpOnly")
	want := []string{"a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/", "b=2", "c=3; HttpOnly"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestMiddlewareResponseStatusOverridesOnlyAPlain200(t *testing.T) {
	cases := []struct {
		handler  int
		mwStatus string
		want     int
	}{
		{200, "401", 401},
		{201, "401", 201},
		{204, "401", 204},
		{206, "401", 206},
		{500, "401", 500},
		{200, "", 200},
		// Not a 200..599 status: corrupt verified dispatch metadata fails closed with 502.
		{200, "199", http.StatusBadGateway},
		{200, "600", http.StatusBadGateway},
		{200, "abc", http.StatusBadGateway},
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("handler %d, middleware %q", tc.handler, tc.mwStatus), func(t *testing.T) {
			front := newTestFront(t, withMiddleware, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(tc.handler) }, nil)
			extra := map[string]string{}
			if tc.mwStatus != "" {
				extra["X-Mw-Response-Status"] = tc.mwStatus
			}
			res, _ := do(t, signedRequest(t, withMiddleware, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("ran", extra), nil))
			if res.StatusCode != tc.want {
				t.Fatalf("status = %d, want %d", res.StatusCode, tc.want)
			}
		})
	}
}

// --- Timeouts ---

func TestStreamingResponseOutlivesTheHeadTimeout(t *testing.T) {
	const headTimeout = 100 * time.Millisecond
	front := newTestFront(t, noMiddleware, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "first ")
		w.(http.Flusher).Flush()
		time.Sleep(4 * headTimeout)
		_, _ = io.WriteString(w, "last")
	}, func(cfg *frontConfig) { cfg.HeadTimeout = headTimeout })
	res, body := do(t, signedRequest(t, noMiddleware, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("none", nil), nil))
	if res.StatusCode != http.StatusOK || body != "first last" {
		t.Fatalf("stream was cut: %d %q", res.StatusCode, body)
	}
}

func TestHeadTimeoutComesFromThePoolManifest(t *testing.T) {
	manifest := &routingManifest{PoolResponseHeadTimeouts: map[string]int64{"go-api": 100}}
	front := newTestFront(t, manifest, func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}, func(cfg *frontConfig) { cfg.PoolName = "go-api" })
	res, _ := do(t, signedRequest(t, manifest, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("none", nil), nil))
	if res.StatusCode != http.StatusGatewayTimeout {
		t.Fatalf("status = %d, want 504", res.StatusCode)
	}
}

func TestMaxDurationBoundsTheWholeResponse(t *testing.T) {
	manifest := &routingManifest{RouteExecutionTimeouts: map[string]int64{testRoute: 150}}
	stall := func(sendHead bool) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if sendHead {
				_, _ = io.WriteString(w, "first ")
				w.(http.Flusher).Flush()
			}
			<-r.Context().Done()
		}
	}

	t.Run("before the head: 504", func(t *testing.T) {
		front := newTestFront(t, manifest, stall(false), nil)
		res, _ := do(t, signedRequest(t, manifest, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("none", nil), nil))
		if res.StatusCode != http.StatusGatewayTimeout || res.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("status = %d, Cache-Control = %q", res.StatusCode, res.Header.Get("Cache-Control"))
		}
	})

	t.Run("mid-stream: the connection is cut, not completed", func(t *testing.T) {
		front := newTestFront(t, manifest, stall(true), nil)
		res, err := http.DefaultClient.Do(signedRequest(t, manifest, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("none", nil), nil))
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if _, err := io.ReadAll(res.Body); err == nil {
			t.Fatal("a truncated stream ended cleanly")
		}
	})

	t.Run("an upstream execution deadline applies without maxDuration", func(t *testing.T) {
		front := newTestFront(t, noMiddleware, stall(false), nil)
		for deadline, want := range map[int64]int{testNowMs + 150: 504, testNowMs - 1: 504} {
			res, _ := do(t, signedRequest(t, noMiddleware, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("none", map[string]string{
				"X-Adapter-K8s-Execution-Deadline": fmt.Sprint(deadline),
			}), nil))
			if res.StatusCode != want {
				t.Fatalf("deadline %d: status = %d, want %d", deadline, res.StatusCode, want)
			}
		}
	})
}

func TestChildNotReadyIsRetryable(t *testing.T) {
	front := newTestFront(t, noMiddleware, func(http.ResponseWriter, *http.Request) {
		t.Error("child must not be called")
	}, func(cfg *frontConfig) { cfg.ChildReady = func() bool { return false } })
	res, _ := do(t, signedRequest(t, noMiddleware, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("none", nil), nil))
	if res.StatusCode != http.StatusServiceUnavailable || res.Header.Get("Retry-After") != "1" {
		t.Fatalf("status = %d, Retry-After = %q", res.StatusCode, res.Header.Get("Retry-After"))
	}
}

// --- Untrusted requests and the fallback pool ---

func TestUntrustedRequestsFallBackOrFailClosed(t *testing.T) {
	var fallbackGot *http.Request
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackGot = r.Clone(context.Background())
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, "from-fallback")
	}))
	defer fallback.Close()
	fallbackURL, _ := url.Parse(fallback.URL)

	neverChild := func(http.ResponseWriter, *http.Request) { t.Error("Go child invoked for an untrusted request") }
	withFallback := newTestFront(t, withMiddleware, neverChild, func(cfg *frontConfig) { cfg.FallbackURL = fallbackURL })
	withoutFallback := newTestFront(t, withMiddleware, neverChild, nil)

	signed := func(headers map[string]string) func(string) *http.Request {
		return func(base string) *http.Request {
			return signedRequest(t, withMiddleware, http.MethodGet, base+"/api/go/1?x=1", headers, nil)
		}
	}
	tamper := func(build func(string) *http.Request, mutate func(*http.Request)) func(string) *http.Request {
		return func(base string) *http.Request {
			req := build(base)
			mutate(req)
			return req
		}
	}
	valid := signed(goRouteHeaders("ran", nil))
	cases := map[string]func(base string) *http.Request{
		"missing proof": tamper(valid, func(r *http.Request) {
			r.Header.Del("X-Internal-Dispatch-Proof")
			r.Header.Set("X-Internal-Secret", "forged")
			r.Header.Set("X-Matched-Path", testRoute)
			r.Header.Set("X-Next-Internal-Foo", "bar")
		}),
		"tampered proof": tamper(valid, func(r *http.Request) {
			p := r.Header.Get("X-Internal-Dispatch-Proof")
			last := "0"
			if strings.HasSuffix(p, "0") {
				last = "f"
			}
			r.Header.Set("X-Internal-Dispatch-Proof", p[:len(p)-1]+last)
		}),
		"header changed after signing": tamper(signed(goRouteHeaders("skip-nomatch", nil)), func(r *http.Request) {
			r.Header.Set("X-Mw-Evaluated", "ran")
		}),
		"method changed after signing":                tamper(valid, func(r *http.Request) { r.Method = http.MethodPost }),
		"valid proof for an output outside this pool": signed(map[string]string{"X-Output-Id": "/api/node", "X-Mw-Evaluated": "ran"}),
		"middleware present but verdict is error":     signed(goRouteHeaders("error", nil)),
		"middleware present but verdict is none":      signed(goRouteHeaders("none", nil)),
		"middleware present but verdict is absent":    signed(map[string]string{"X-Output-Id": testRoute}),
		"external rewrite":                            signed(goRouteHeaders("ran", map[string]string{"X-External-Rewrite-Url": "https://example.org/"})),
	}

	for name, build := range cases {
		t.Run(name, func(t *testing.T) {
			fallbackGot = nil
			res, body := do(t, build(withFallback.URL))
			if res.StatusCode != http.StatusAccepted || body != "from-fallback" || fallbackGot == nil {
				t.Fatalf("with fallback: %d %q", res.StatusCode, body)
			}
			if fallbackGot.Host != "app.example.com" || fallbackGot.URL.RawQuery != "x=1" {
				t.Fatalf("fallback lost host/query: %s %s", fallbackGot.Host, fallbackGot.URL.RequestURI())
			}
			if fallbackGot.Header.Get("X-Adapter-K8s-Fallback-Hop") != "1" {
				t.Fatal("fallback hop was not marked")
			}
			for header := range fallbackGot.Header {
				lower := strings.ToLower(header)
				if _, banned := edgeStrippedRequestHeaders[lower]; banned || strings.HasPrefix(lower, "x-next-internal-") {
					t.Errorf("internal header %q leaked to the fallback pool", header)
				}
			}

			res, _ = do(t, build(withoutFallback.URL))
			if res.StatusCode != http.StatusForbidden {
				t.Fatalf("without fallback: got %d, want 403", res.StatusCode)
			}
		})
	}
}

func TestCorruptVerifiedMetadataFailsClosedWithoutFallback(t *testing.T) {
	var fallbackHits atomic.Int32
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackHits.Add(1)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer fallback.Close()
	fallbackURL, _ := url.Parse(fallback.URL)

	neverChild := func(w http.ResponseWriter, r *http.Request) { t.Error("child must not be invoked") }
	withFallback := newTestFront(t, withMiddleware, neverChild, func(cfg *frontConfig) { cfg.FallbackURL = fallbackURL })
	withoutFallback := newTestFront(t, withMiddleware, neverChild, nil)

	cases := map[string]map[string]string{
		"corrupt middleware request headers": {"X-Mw-Request-Headers": "{not json"},
		"corrupt resolved headers":           {"X-Resolved-Headers": `{"a":1}`},
		"invoke path is not a path":          {"X-Invoke-Path": "https://example.org/x"},
		"corrupt execution deadline":         {"X-Adapter-K8s-Execution-Deadline": "not-a-number"},
		"corrupt middleware response status": {"X-Mw-Response-Status": "999"},
	}

	for name, extra := range cases {
		t.Run(name, func(t *testing.T) {
			fallbackHits.Store(0)
			for _, front := range []*httptest.Server{withFallback, withoutFallback} {
				req := signedRequest(t, withMiddleware, http.MethodGet, front.URL+"/api/go/1", goRouteHeaders("ran", extra), nil)
				if res, _ := do(t, req); res.StatusCode != http.StatusBadGateway {
					t.Fatalf("status = %d, want 502", res.StatusCode)
				}
			}
			if fallbackHits.Load() != 0 {
				t.Fatalf("fallback hits = %d, want 0", fallbackHits.Load())
			}
		})
	}
}

func TestFallbackLoopGuardAndTimeout(t *testing.T) {
	var hits atomic.Int32
	release := make(chan struct{})
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer fallback.Close()
	defer close(release)
	fallbackURL, _ := url.Parse(fallback.URL)
	front := newTestFront(t, noMiddleware, nil, func(cfg *frontConfig) {
		cfg.FallbackURL = fallbackURL
		cfg.HeadTimeout = 100 * time.Millisecond
	})

	looped, _ := http.NewRequest(http.MethodGet, front.URL+"/page", nil)
	looped.Header.Set("X-Adapter-K8s-Fallback-Hop", "1")
	if res, _ := do(t, looped); res.StatusCode != http.StatusBadGateway || hits.Load() != 0 {
		t.Fatalf("looping request: status %d, fallback hits %d; want 502 and 0", res.StatusCode, hits.Load())
	}

	first, _ := http.NewRequest(http.MethodGet, front.URL+"/page", nil)
	if res, _ := do(t, first); res.StatusCode != http.StatusGatewayTimeout || hits.Load() != 1 {
		t.Fatalf("stalled fallback: status %d, hits %d; want 504 and 1", res.StatusCode, hits.Load())
	}
}

func TestBodyBoundProofEnforcesTheBodyDigest(t *testing.T) {
	var gotBody string
	front := newTestFront(t, noMiddleware, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
	}, nil)

	honest := []byte(`{"item":"ok"}`)
	res, _ := do(t, signedRequest(t, noMiddleware, http.MethodPost, front.URL+"/api/go/1", goRouteHeaders("none", nil), honest))
	if res.StatusCode != http.StatusOK || gotBody != string(honest) {
		t.Fatalf("honest POST: status=%d body=%q", res.StatusCode, gotBody)
	}

	// The proof binds the honest body; a swapped body is untrusted (403: no fallback here).
	swapped := signedRequest(t, noMiddleware, http.MethodPost, front.URL+"/api/go/1", goRouteHeaders("none", nil), honest)
	swapped.Body = io.NopCloser(strings.NewReader(`{"item":"evil"}`))
	swapped.ContentLength = -1
	if res, _ := do(t, swapped); res.StatusCode != http.StatusForbidden {
		t.Fatalf("body-swapped POST got %d, want 403", res.StatusCode)
	}
}

func TestBodyVerificationEnforcesPerRequestAndInFlightCaps(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	front := newTestFront(t, noMiddleware, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		select {
		case <-started:
		default:
			close(started)
		}
		<-release
		w.WriteHeader(http.StatusOK)
	}, func(cfg *frontConfig) {
		cfg.MaxVerifyBody = 16
		cfg.MaxInFlightVerifyBody = 20
	})

	// Per-request cap: 17 bytes exceeds MaxVerifyBody (16) -> 413.
	oversized := bytes.Repeat([]byte("a"), 17)
	reqOver := signedRequest(t, noMiddleware, http.MethodPost, front.URL+"/api/go/1", goRouteHeaders("none", nil), oversized)
	if res, _ := do(t, reqOver); res.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body status = %d, want 413", res.StatusCode)
	}

	// In-flight cap: first 12-byte request stays in-flight; a second concurrent 12-byte
	// request exceeds MaxInFlightVerifyBody (20) -> 503 with Retry-After.
	body12 := bytes.Repeat([]byte("b"), 12)
	firstDone := make(chan int, 1)
	go func() {
		req := signedRequest(t, noMiddleware, http.MethodPost, front.URL+"/api/go/1", goRouteHeaders("none", nil), body12)
		res, _ := do(t, req)
		firstDone <- res.StatusCode
	}()
	<-started

	reqSecond := signedRequest(t, noMiddleware, http.MethodPost, front.URL+"/api/go/1", goRouteHeaders("none", nil), body12)
	if res, _ := do(t, reqSecond); res.StatusCode != http.StatusServiceUnavailable || res.Header.Get("Retry-After") != "1" {
		t.Fatalf("concurrent over-budget status = %d, Retry-After = %q; want 503 and 1", res.StatusCode, res.Header.Get("Retry-After"))
	}

	close(release)
	if status := <-firstDone; status != http.StatusOK {
		t.Fatalf("first request status = %d, want 200", status)
	}

	// Once the first request finishes, its budget is released and a new 12-byte request succeeds.
	reqThird := signedRequest(t, noMiddleware, http.MethodPost, front.URL+"/api/go/1", goRouteHeaders("none", nil), body12)
	if res, _ := do(t, reqThird); res.StatusCode != http.StatusOK {
		t.Fatalf("post-release request status = %d, want 200", res.StatusCode)
	}
}

// --- Probes, drain and shutdown ---

func TestReadinessFollowsChildAndDraining(t *testing.T) {
	var childReady atomic.Bool
	front := newGoFront(frontConfig{InternalSecret: testSecret, ChildReady: childReady.Load})
	status := func(method, path string) int {
		w := httptest.NewRecorder()
		front.ServeHTTP(w, httptest.NewRequest(method, path, nil))
		return w.Code
	}

	if got := status(http.MethodGet, "/healthz"); got != http.StatusOK {
		t.Fatalf("/healthz = %d, want 200", got)
	}
	if got := status(http.MethodGet, "/readyz"); got != http.StatusServiceUnavailable {
		t.Fatalf("/readyz with the child down = %d, want 503", got)
	}
	childReady.Store(true)
	if got := status(http.MethodGet, "/readyz"); got != http.StatusOK {
		t.Fatalf("/readyz with the child up = %d, want 200", got)
	}

	// There is no HTTP drain endpoint: /drain is an ordinary untrusted app request and
	// cannot withdraw readiness, from loopback or anywhere else.
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		if got := status(method, "/drain"); got != http.StatusForbidden || !front.IsReady() {
			t.Fatalf("%s /drain = %d, ready = %v; want 403 and still ready", method, got, front.IsReady())
		}
	}

	front.MarkDraining() // what SIGTERM does
	if got := status(http.MethodGet, "/readyz"); got != http.StatusServiceUnavailable {
		t.Fatalf("/readyz while draining = %d, want 503", got)
	}
	if got := status(http.MethodGet, "/healthz"); got != http.StatusOK {
		t.Fatalf("/healthz while draining = %d, want 200", got)
	}
}

func TestPreStopSleep(t *testing.T) {
	for raw, want := range map[string]time.Duration{
		"1": time.Second, "15": 15 * time.Second, "3600": time.Hour, "999999": time.Hour,
	} {
		if got, err := parseSleepSeconds(raw); err != nil || got != want {
			t.Errorf("parseSleepSeconds(%q) = %v, %v; want %v", raw, got, err, want)
		}
	}
	for _, raw := range []string{"", "0", "-5", "1.5", "5s", " 5", "abc"} {
		if _, err := parseSleepSeconds(raw); err == nil {
			t.Errorf("parseSleepSeconds(%q) accepted an invalid value", raw)
		}
		if code := runSleep(raw); code != 2 {
			t.Errorf("runSleep(%q) = %d, want 2", raw, code)
		}
	}

	start := time.Now()
	if code := runSleep("1"); code != 0 || time.Since(start) < time.Second {
		t.Fatalf("runSleep(1) = %d after %v, want 0 after a full second", code, time.Since(start))
	}

	// A signal ends the sleep early with exit 0. Hold our own handler so the signal can
	// never reach the default action, whichever handler registers first.
	guard := make(chan os.Signal, 1)
	signal.Notify(guard, syscall.SIGTERM)
	defer signal.Stop(guard)
	done := make(chan int, 1)
	start = time.Now()
	go func() { done <- runSleep("30") }()
	time.Sleep(100 * time.Millisecond)
	_ = syscall.Kill(os.Getpid(), syscall.SIGTERM)
	select {
	case code := <-done:
		if code != 0 || time.Since(start) > 5*time.Second {
			t.Fatalf("signalled runSleep = %d after %v", code, time.Since(start))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("runSleep ignored SIGTERM")
	}
}

func TestShutdownDrainsInFlightRequests(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	finish := make(chan struct{})
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-finish
		_, _ = io.WriteString(w, "drained-ok")
	})}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- serveUntilStopped(ctx, server, listener, 2*time.Second) }()

	bodyCh := make(chan string, 1)
	go func() {
		res, err := http.Get("http://" + listener.Addr().String())
		if err != nil {
			bodyCh <- "ERR:" + err.Error()
			return
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		bodyCh <- string(b)
	}()

	<-started
	cancel()
	select {
	case err := <-done:
		t.Fatalf("shutdown returned before the in-flight request finished: %v", err)
	case <-time.After(30 * time.Millisecond):
	}
	close(finish)
	if body := <-bodyCh; body != "drained-ok" {
		t.Fatalf("in-flight body = %q, want drained-ok", body)
	}
	if err := <-done; err != nil {
		t.Fatalf("shutdown error: %v", err)
	}
}

// --- Startup config ---

func writeFile(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

func TestLoadManifestsMapsEverySpellingToTheCanonicalOutputID(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "routing-manifest.json"), `{
		"buildId": "b1",
		"middleware": null,
		"routeGraph": {},
		"routeExecutionTimeouts": { "/docs/api/go": 15000 }
	}`, 0o600)

	if _, _, _, err := loadManifests(dir); err == nil {
		t.Fatal("a missing pool manifest must be an error")
	}

	writeFile(t, filepath.Join(dir, "pool-manifest.json"), `{
		"buildId": "b1",
		"poolName": "go-api",
		"goRoutesExecutable": ".next/server/go-routes-abc123",
		"fallbackPool": "web",
		"outputs": {
			"/docs/api/go":    { "id": "/api/go", "pathname": "/docs/api/go", "runtime": "go" },
			"/docs/docs/api/go": { "id": "/docs/api/go", "pathname": "/docs/docs/api/go", "runtime": "go" },
			"/docs/api/noid":  { "pathname": "/docs/api/noid", "runtime": "go" },
			"/docs/api/js":    { "id": "/api/js", "pathname": "/docs/api/js", "runtime": "nodejs" },
			"/docs/api/unset": { "id": "/api/unset", "pathname": "/docs/api/unset" }
		}
	}`, 0o600)
	manifest, pool, allowed, err := loadManifests(dir)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"/api/go": "/api/go",
		// An id that spells another output's pathname loses to the pathname.
		"/docs/api/go":      "/api/go",
		"/docs/docs/api/go": "/docs/api/go",
		"/docs/api/noid":    "/docs/api/noid",
	}
	if !reflect.DeepEqual(allowed, want) {
		t.Fatalf("allowed outputs = %v, want %v", allowed, want)
	}
	if manifest.RouteExecutionTimeouts["/api/go"] != 15000 {
		t.Fatalf("maxDuration is not reachable by canonical id: %v", manifest.RouteExecutionTimeouts)
	}
	if pool.GoRoutesExecutable != ".next/server/go-routes-abc123" {
		t.Fatalf("unexpected pool manifest: %+v", pool)
	}
	if got := resolveFallbackPoolURL("MyApp", pool.FallbackPool, pool.BuildID); got == nil || got.String() != "http://myapp-web-b1:3000" {
		t.Fatalf("fallback URL = %v, want http://myapp-web-b1:3000", got)
	}
}

func TestResolveExecutableWithin(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	app := filepath.Join(root, "app")
	if err := os.MkdirAll(filepath.Join(app, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(app, "bin", "go-routes"), "#!/bin/sh\n", 0o755)
	writeFile(t, filepath.Join(app, "bin", "not-executable"), "#!/bin/sh\n", 0o644)
	writeFile(t, filepath.Join(root, "outside"), "#!/bin/sh\n", 0o755)
	for link, target := range map[string]string{"link-inside": filepath.Join(app, "bin", "go-routes"), "link-outside": filepath.Join(root, "outside")} {
		if err := os.Symlink(target, filepath.Join(app, link)); err != nil {
			t.Fatal(err)
		}
	}

	real := filepath.Join(app, "bin", "go-routes")
	for _, ok := range []string{"bin/go-routes", real, "link-inside"} {
		if got, err := resolveExecutableWithin(app, ok); err != nil || got != real {
			t.Errorf("resolveExecutableWithin(%q) = %q, %v; want %q", ok, got, err, real)
		}
	}
	for _, bad := range []string{"", "../outside", filepath.Join(root, "outside"), "link-outside", "bin/not-executable", "bin/missing", "bin"} {
		if got, err := resolveExecutableWithin(app, bad); err == nil {
			t.Errorf("resolveExecutableWithin(%q) = %q, want an error", bad, got)
		}
	}
}

// --- Child supervisor ---

func TestChildProcessEnvWithholdsSecretsAndKeepsHostname(t *testing.T) {
	base := []string{"PATH=/bin", "HOSTNAME=pod-abc", "APP_SETTING=1", "PORT=3000"}
	for name := range childWithheldEnv {
		base = append(base, name+"=secret")
	}
	got := childProcessEnv(base, 41234)
	want := []string{"PATH=/bin", "HOSTNAME=pod-abc", "APP_SETTING=1", "PORT=41234"}
	if !slices.Equal(got, want) {
		t.Fatalf("child env = %v, want %v", got, want)
	}
	for _, name := range []string{
		"INTERNAL_HEADER_SECRET", "VALKEY_URL", "VALKEY_AUTH", "VALKEY_CA_CERT", "__NEXT_PREVIEW_MODE_ID",
		"__NEXT_PREVIEW_MODE_SIGNING_KEY", "__NEXT_PREVIEW_MODE_ENCRYPTION_KEY", "__NEXT_GO_TOKEN",
		"PORT", "ADAPTER_K8S_LISTEN_HOST",
	} {
		if _, withheld := childWithheldEnv[name]; !withheld {
			t.Errorf("%s is not withheld from the child", name)
		}
	}
}

func TestReadinessBelongsToTheLiveGeneration(t *testing.T) {
	s := newChildSupervisor("unused", ".", 1)
	s.liveGen.Store(1)
	s.readyGen.Store(1)
	if !s.Ready() {
		t.Fatal("the live, ready generation must be ready")
	}
	s.liveGen.Store(2) // restarted: generation 1's readiness must not carry over
	if s.Ready() {
		t.Fatal("a replaced generation's readiness leaked to its successor")
	}
	s.liveGen.Store(0)
	s.readyGen.Store(0)
	if s.Ready() {
		t.Fatal("no live child must never be ready")
	}
}

// startSupervisor runs `script` as the child and watches whether it is ever reported ready.
func startSupervisor(t *testing.T, script string, tune func(*childSupervisor)) (sup *childSupervisor, everReady *atomic.Bool) {
	t.Helper()
	port, err := pickLoopbackPort(0)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, "child-bin")
	writeFile(t, bin, "#!/bin/sh\n"+script+"\n", 0o700)

	sup = newChildSupervisor(bin, dir, port)
	sup.minBackoff = time.Millisecond
	sup.maxBackoff = 5 * time.Millisecond
	if tune != nil {
		tune(sup)
	}
	ctx, cancel := context.WithCancel(context.Background())
	everReady = &atomic.Bool{}
	go func() {
		for ctx.Err() == nil {
			if sup.Ready() {
				everReady.Store(true)
			}
			time.Sleep(time.Millisecond)
		}
	}()
	sup.Start(ctx)
	t.Cleanup(func() {
		cancel()
		sup.Wait()
		if sup.Ready() {
			t.Error("supervisor still ready after it stopped")
		}
	})
	return sup, everReady
}

func expectGaveUp(t *testing.T, sup *childSupervisor, within time.Duration) {
	t.Helper()
	select {
	case <-sup.GaveUp():
	case <-time.After(within):
		t.Fatal("supervisor never gave up")
	}
}

func TestSupervisorGivesUpAfterConsecutiveCrashes(t *testing.T) {
	if newChildSupervisor("unused", ".", 1).maxRapidCrashes != 6 {
		t.Fatal("production gives up after 6 consecutive failed starts")
	}
	dir := t.TempDir()
	sup, everReady := startSupervisor(t, `echo x >> "`+dir+`/starts"; exit 1`, nil)
	expectGaveUp(t, sup, 10*time.Second)
	starts, _ := os.ReadFile(filepath.Join(dir, "starts"))
	if got := strings.Count(string(starts), "x"); got != 6 || everReady.Load() {
		t.Fatalf("child started %d times (want 6), ever ready = %v", got, everReady.Load())
	}
}

func TestSupervisorKillsAChildThatNeverListens(t *testing.T) {
	sup, everReady := startSupervisor(t, "exec sleep 30", func(s *childSupervisor) {
		s.startupTimeout = 100 * time.Millisecond
		s.maxRapidCrashes = 2
	})
	expectGaveUp(t, sup, 10*time.Second)
	if everReady.Load() {
		t.Fatal("a child that never listened was reported ready")
	}
}

func TestSupervisorIgnoresAPortSomeoneElseAnswers(t *testing.T) {
	var squatter net.Listener
	sup, everReady := startSupervisor(t, "exit 1", func(s *childSupervisor) {
		s.settle = 300 * time.Millisecond
		s.maxRapidCrashes = 2
		// Another process owns the child's port, so the connect probe succeeds even though
		// the child itself has already exited.
		var err error
		if squatter, err = net.Listen("tcp", s.addr); err != nil {
			t.Fatal(err)
		}
	})
	defer squatter.Close()
	expectGaveUp(t, sup, 10*time.Second)
	if everReady.Load() {
		t.Fatal("a stolen port made a dead child ready")
	}
}

func TestSupervisorRestartsACrashedChildWithACleanEnv(t *testing.T) {
	if os.Getenv("GO_FRONT_TEST_HELPER_CHILD") == "1" {
		runHelperChild()
		return
	}
	dir := t.TempDir()
	envFile := filepath.Join(dir, "child-env")
	t.Setenv("GO_FRONT_TEST_HELPER_CHILD", "1")
	t.Setenv("GO_FRONT_TEST_CRASH_MARKER", filepath.Join(dir, "crashed-once"))
	t.Setenv("GO_FRONT_TEST_ENV_FILE", envFile)
	t.Setenv("INTERNAL_HEADER_SECRET", "must-not-reach-child")
	t.Setenv("VALKEY_URL", "redis://must-not-reach-child")
	t.Setenv("HOSTNAME", "pod-abc")

	// The supervisor passes no arguments, so a wrapper re-enters this test as the child.
	sup, _ := startSupervisor(t, fmt.Sprintf("exec %q -test.run='^TestSupervisorRestartsACrashedChildWithACleanEnv$'", os.Args[0]), nil)

	// The helper crashes on its first start; ready therefore means "restarted and serving".
	deadline := time.Now().Add(15 * time.Second)
	for !sup.Ready() {
		if time.Now().After(deadline) {
			t.Fatal("supervisor did not become ready after the crash restart")
		}
		time.Sleep(20 * time.Millisecond)
	}
	res, err := http.Get("http://" + sup.addr + "/ping")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	childEnv, err := os.ReadFile(envFile)
	if err != nil {
		t.Fatal(err)
	}
	if want := fmt.Sprintf("secret= valkey= hostname=pod-abc port=%d", sup.port); string(childEnv) != want {
		t.Fatalf("child env = %q, want %q", childEnv, want)
	}
}

func runHelperChild() {
	marker := os.Getenv("GO_FRONT_TEST_CRASH_MARKER")
	if _, err := os.Stat(marker); os.IsNotExist(err) {
		_ = os.WriteFile(marker, []byte("1"), 0o600)
		os.Exit(1)
	}
	env := fmt.Sprintf("secret=%s valkey=%s hostname=%s port=%s",
		os.Getenv("INTERNAL_HEADER_SECRET"), os.Getenv("VALKEY_URL"), os.Getenv("HOSTNAME"), os.Getenv("PORT"))
	_ = os.WriteFile(os.Getenv("GO_FRONT_TEST_ENV_FILE"), []byte(env), 0o600)

	ln, err := net.Listen("tcp", "127.0.0.1:"+os.Getenv("PORT"))
	if err != nil {
		os.Exit(2)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "pong")
	})}
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigCh
		_ = srv.Close()
	}()
	_ = srv.Serve(ln)
	os.Exit(0)
}
