// A stand-in for the executable Next 16.5.1 emits for `proxy.go` in an adapter build.
//
// main() and proxyWriter mirror the generated adapter entrypoint and proxy handler that Next
// compiles around the application's Proxy function: PORT from the environment, a plain HTTP/1.1
// listener, client `x-next-internal-*` headers dropped, relative Location / rewrite values
// resolved against Host and X-Forwarded-Proto, and proxy-set cookies mirrored into
// `x-middleware-set-cookie` on a continuing response. Proxy itself uses the real
// `nextjs.org/go/proxy` SDK from the installed `next` package, so the control headers on the
// wire are the ones a real build produces. The generated handler's URL normalization is not
// reproduced: the tests only need to observe which target reached the process.
package main

import (
	"compress/gzip"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"nextjs.org/go/proxy"
)

type proxyWriter struct {
	http.ResponseWriter
	request     *http.Request
	wroteHeader bool
}

func (w *proxyWriter) WriteHeader(status int) {
	if w.wroteHeader {
		return
	}
	if status >= 200 {
		w.wroteHeader = true
		if w.Header().Get("x-middleware-next") != "" || w.Header().Get("x-middleware-rewrite") != "" {
			if cookies := w.Header().Values("Set-Cookie"); len(cookies) > 0 {
				w.Header().Set("x-middleware-set-cookie", strings.Join(cookies, ","))
			}
			if _, explicit := w.Header()["Date"]; !explicit {
				w.Header()["Date"] = nil
			}
		}
		base := *w.request.URL
		base.Scheme = forwardedProto(w.request.Header.Get("X-Forwarded-Proto"))
		base.Host = w.request.Host
		for _, key := range []string{"Location", "x-middleware-rewrite"} {
			if value := w.Header().Get(key); value != "" {
				if destination, err := url.Parse(value); err == nil {
					w.Header().Set(key, base.ResolveReference(destination).String())
				}
			}
		}
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *proxyWriter) Write(body []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(body)
}

func forwardedProto(value string) string {
	first, _, _ := strings.Cut(value, ",")
	switch scheme := strings.ToLower(strings.TrimSpace(first)); scheme {
	case "http", "https":
		return scheme
	}
	return "http"
}

// Proxy is the application's proxy.go.
func Proxy(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/next-headers":
		headers := r.Header.Clone()
		headers.Set("x-authenticated-user", "alice")
		headers.Del("x-client-claim")
		w.Header().Add("Set-Cookie", "session=abc; Path=/; HttpOnly")
		w.Header().Add("Set-Cookie", "theme=dark; Path=/")
		w.Header().Set("x-proxy-response", "seen")
		proxy.Next(w, proxy.WithRequestHeaders(headers))
	case "/strip-all":
		proxy.Next(w, proxy.WithRequestHeaders(http.Header{}))
	case "/rewrite-internal":
		proxy.Rewrite(w, "/target?from=go")
	case "/rewrite-external":
		proxy.Rewrite(w, "https://external.example/api?x=1")
	case "/deny":
		w.Header().Set("WWW-Authenticate", `Bearer realm="app"`)
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, "denied")
	case "/bad":
		http.Error(w, "bad request", http.StatusBadRequest)
	case "/redirect":
		w.Header().Add("Set-Cookie", "flash=login; Path=/")
		http.Redirect(w, r, "/login?next=%2Fredirect", http.StatusTemporaryRedirect)
	case "/empty":
		// Writes nothing: an empty 200 is a final response, not a continue.
	case "/location-401":
		w.Header().Set("Location", "/login")
		w.WriteHeader(http.StatusUnauthorized)
	case "/gzip":
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Content-Type", "text/plain")
		zw := gzip.NewWriter(w)
		_, _ = io.WriteString(zw, "compressed verdict")
		_ = zw.Close()
	case "/echo":
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"method":     r.Method,
			"requestURI": r.RequestURI,
			"host":       r.Host,
			"headers":    r.Header,
			"body":       string(body),
		})
	case "/env":
		cwd, _ := os.Getwd()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"cwd":            cwd,
			"port":           os.Getenv("PORT"),
			"internalSecret": os.Getenv("INTERNAL_HEADER_SECRET"),
			"valkeyAuth":     os.Getenv("VALKEY_AUTH"),
			"appSetting":     os.Getenv("APP_SETTING"),
		})
	case "/slow":
		time.Sleep(5 * time.Second)
		proxy.Next(w)
	case "/crash":
		os.Exit(3)
	default:
		proxy.Next(w)
	}
}

func main() {
	port := os.Getenv("PORT")
	number, err := strconv.Atoi(port)
	if err != nil || number < 1 || number > 65535 {
		panic("route.go adapter server requires a valid PORT")
	}
	// Startup behaviors the runner must survive, selected by the test through the environment.
	switch os.Getenv("FIXTURE_STARTUP") {
	case "exit":
		os.Exit(7)
	case "hang":
		time.Sleep(time.Hour)
	}
	if os.Getenv("FIXTURE_IGNORE_SIGTERM") == "1" {
		signal.Ignore(syscall.SIGTERM)
	}
	listener, err := net.Listen("tcp", net.JoinHostPort("0.0.0.0", port))
	if err != nil {
		panic(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for name := range r.Header {
			if strings.HasPrefix(strings.ToLower(name), "x-next-internal-") {
				delete(r.Header, name)
			}
		}
		response := &proxyWriter{ResponseWriter: w, request: r}
		Proxy(response, r)
		if !response.wroteHeader {
			response.WriteHeader(http.StatusOK)
		}
	})}
	if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
		panic(err)
	}
}
