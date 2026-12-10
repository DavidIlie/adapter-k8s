// tests/helpers/go-route-fixture.ts
//
// Stand-ins for the executable Next.js builds from `route.go` handlers. Both implement the
// contract of Next's generated `go_routes_adapter_main.go`, verified against a real 16.5.1
// build: listen on `PORT`, select the handler from exactly one `x-matched-path` value (404
// otherwise), drop `x-next-internal-*` request headers, match dynamic routes against the
// request path, and exit at once on SIGTERM.
//
// The Go one is the real thing compiled with the local toolchain; the Node one exists so the
// suite still runs where Go is not installed. Environment switches select failure modes.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const GO_SOURCE = String.raw`package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func marker(text string) {
	if file := os.Getenv("FIXTURE_MARKER"); file != "" {
		f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		if err == nil {
			f.WriteString(text + "\n")
			f.Close()
		}
	}
}

func echo(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	cwd, _ := os.Getwd()
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{
		"route":   "echo",
		"method":  r.Method,
		"uri":     r.RequestURI,
		"host":    r.Host,
		"headers": r.Header,
		"body":    string(body),
		"cwd":     cwd,
		"pid":     os.Getpid(),
		"env": map[string]string{
			"PORT":                             os.Getenv("PORT"),
			"APP_SETTING":                      os.Getenv("APP_SETTING"),
			"INTERNAL_HEADER_SECRET":           os.Getenv("INTERNAL_HEADER_SECRET"),
			"INTERNAL_SECRET":                  os.Getenv("INTERNAL_SECRET"),
			"__NEXT_PREVIEW_MODE_ID":           os.Getenv("__NEXT_PREVIEW_MODE_ID"),
			"__NEXT_PREVIEW_MODE_SIGNING_KEY":  os.Getenv("__NEXT_PREVIEW_MODE_SIGNING_KEY"),
			"__NEXT_PREVIEW_MODE_ENCRYPTION_KEY": os.Getenv("__NEXT_PREVIEW_MODE_ENCRYPTION_KEY"),
		},
	})
}

func item(w http.ResponseWriter, r *http.Request) {
	path := r.URL.EscapedPath()
	if !strings.HasPrefix(path, "/api/items/") || strings.Contains(path[len("/api/items/"):], "/") || len(path) == len("/api/items/") {
		http.NotFound(w, r)
		return
	}
	fmt.Fprintf(w, "item=%s uri=%s", path[len("/api/items/"):], r.RequestURI)
}

func cookies(w http.ResponseWriter, r *http.Request) {
	w.Header().Add("Set-Cookie", "a=1; Path=/")
	w.Header().Add("Set-Cookie", "b=2; Path=/; HttpOnly")
	w.Header().Set("X-From-Go", "yes")
	w.WriteHeader(http.StatusCreated)
	io.WriteString(w, "cookies")
}

func slow(w http.ResponseWriter, r *http.Request) {
	ms, _ := strconv.Atoi(r.URL.Query().Get("ms"))
	select {
	case <-time.After(time.Duration(ms) * time.Millisecond):
		io.WriteString(w, "slow done")
	case <-r.Context().Done():
		marker("cancelled slow")
	}
}

func stream(w http.ResponseWriter, r *http.Request) {
	ms, _ := strconv.Atoi(r.URL.Query().Get("ms"))
	flusher := w.(http.Flusher)
	io.WriteString(w, "first\n")
	flusher.Flush()
	select {
	case <-time.After(time.Duration(ms) * time.Millisecond):
		io.WriteString(w, "last\n")
	case <-r.Context().Done():
		marker("cancelled stream")
	}
}

func crash(w http.ResponseWriter, r *http.Request) {
	os.Exit(3)
}

func main() {
	if os.Getenv("FIXTURE_EXIT_ON_START") != "" {
		os.Exit(7)
	}
	if os.Getenv("FIXTURE_IGNORE_SIGTERM") != "" {
		signal.Ignore(syscall.SIGTERM)
	}
	if os.Getenv("FIXTURE_NEVER_LISTEN") != "" {
		for {
			time.Sleep(time.Hour)
		}
	}
	routes := map[string]http.HandlerFunc{
		"/api/echo":       echo,
		"/api/items/[id]": item,
		"/api/cookies":    cookies,
		"/api/slow":       slow,
		"/api/stream":     stream,
		"/api/crash":      crash,
	}
	port := os.Getenv("PORT")
	number, err := strconv.Atoi(port)
	if err != nil || number < 1 || number > 65535 {
		panic("route.go adapter server requires a valid PORT")
	}
	listener, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", port))
	if err != nil {
		panic(err)
	}
	marker("started " + strconv.Itoa(os.Getpid()))
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for name := range r.Header {
			if strings.HasPrefix(strings.ToLower(name), "x-next-internal-") {
				delete(r.Header, name)
			}
		}
		values := r.Header.Values("X-Matched-Path")
		if len(values) != 1 {
			http.NotFound(w, r)
			return
		}
		handler, ok := routes[values[0]]
		if !ok {
			http.NotFound(w, r)
			return
		}
		handler(w, r)
	})}
	if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
		panic(err)
	}
}
`;

const NODE_SOURCE = String.raw`
const http = require("node:http");
const fs = require("node:fs");

function marker(text) {
  const file = process.env.FIXTURE_MARKER;
  if (file) fs.appendFileSync(file, text + "\n");
}
if (process.env.FIXTURE_EXIT_ON_START) process.exit(7);
if (process.env.FIXTURE_IGNORE_SIGTERM) process.on("SIGTERM", () => {});
if (process.env.FIXTURE_NEVER_LISTEN) {
  setInterval(() => {}, 1 << 30);
} else {
  const envNames = [
    "PORT",
    "APP_SETTING",
    "INTERNAL_HEADER_SECRET",
    "INTERNAL_SECRET",
    "__NEXT_PREVIEW_MODE_ID",
    "__NEXT_PREVIEW_MODE_SIGNING_KEY",
    "__NEXT_PREVIEW_MODE_ENCRYPTION_KEY",
  ];
  const routes = {
    "/api/echo"(req, res, url) {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        // Go's canonical shape: every header a list, names in canonical MIME case.
        const headers = {};
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const name = req.rawHeaders[i]
            .toLowerCase()
            .replace(/(^|-)([a-z])/g, (_m, dash, ch) => dash + ch.toUpperCase());
          if (name === "Host") continue;
          (headers[name] ??= []).push(req.rawHeaders[i + 1]);
        }
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            route: "echo",
            method: req.method,
            uri: req.url,
            host: req.headers.host,
            headers,
            body: Buffer.concat(chunks).toString(),
            cwd: process.cwd(),
            pid: process.pid,
            env: Object.fromEntries(envNames.map((name) => [name, process.env[name] ?? ""])),
          }),
        );
      });
    },
    "/api/items/[id]"(req, res, url) {
      const match = /^\/api\/items\/([^/]+)$/.exec(url.pathname);
      if (!match) {
        res.statusCode = 404;
        res.end("404 page not found");
        return;
      }
      res.end("item=" + match[1] + " uri=" + req.url);
    },
    "/api/cookies"(req, res) {
      res.writeHead(201, [
        ["Set-Cookie", "a=1; Path=/"],
        ["Set-Cookie", "b=2; Path=/; HttpOnly"],
        ["X-From-Go", "yes"],
      ]);
      res.end("cookies");
    },
    "/api/slow"(req, res, url) {
      const timer = setTimeout(() => res.end("slow done"), Number(url.searchParams.get("ms")));
      res.on("close", () => {
        if (!res.writableFinished) {
          clearTimeout(timer);
          marker("cancelled slow");
        }
      });
    },
    "/api/stream"(req, res, url) {
      res.write("first\n");
      const timer = setTimeout(() => res.end("last\n"), Number(url.searchParams.get("ms")));
      res.on("close", () => {
        if (!res.writableFinished) {
          clearTimeout(timer);
          marker("cancelled stream");
        }
      });
    },
    "/api/crash"() {
      process.exit(3);
    },
  };
  const server = http.createServer((req, res) => {
    for (const name of Object.keys(req.headers)) {
      if (name.startsWith("x-next-internal-")) delete req.headers[name];
    }
    const values = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i].toLowerCase() === "x-matched-path") values.push(req.rawHeaders[i + 1]);
    }
    const handler = values.length === 1 ? routes[values[0]] : undefined;
    if (!handler) {
      res.statusCode = 404;
      res.end("404 page not found");
      return;
    }
    handler(req, res, new URL(req.url, "http://localhost"));
  });
  server.listen(Number(process.env.PORT), "127.0.0.1", () => marker("started " + process.pid));
}
`;

export interface GoRouteFixture {
  kind: "go" | "node";
  executablePath: string;
}

/** A Node script with the fixture contract, executable through its shebang. */
export function writeNodeGoRouteFixture(dir: string): GoRouteFixture {
  mkdirSync(dir, { recursive: true });
  const executablePath = path.join(dir, "go-routes-node");
  writeFileSync(executablePath, `#!${process.execPath}\n${NODE_SOURCE}`, { mode: 0o755 });
  chmodSync(executablePath, 0o755);
  return { kind: "node", executablePath };
}

/** True when a Go toolchain is on PATH. */
export function goToolchainAvailable(): boolean {
  try {
    execFileSync("go", ["version"], { stdio: "ignore", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Compile the Go fixture. Standard library only: no module, no network. `target` cross-compiles
 * (the Go toolchain can; Next.js chooses not to), for tests that need a real Linux binary.
 */
export function buildGoRouteFixture(
  dir: string,
  target?: { goos: string; goarch: string },
): GoRouteFixture {
  mkdirSync(dir, { recursive: true });
  const source = path.join(dir, "main.go");
  const executablePath = path.join(
    dir,
    target ? `go-routes-${target.goos}-${target.goarch}` : "go-routes-fixture",
  );
  writeFileSync(source, GO_SOURCE);
  execFileSync("go", ["build", "-o", executablePath, source], {
    cwd: dir,
    stdio: ["ignore", "ignore", "inherit"],
    timeout: 180_000,
    env: {
      ...process.env,
      // Same switches Next's own Go invocation pins: never reach for the network or another
      // toolchain, and produce a static binary.
      CGO_ENABLED: "0",
      GOFLAGS: "",
      GOPROXY: "off",
      GOTOOLCHAIN: "local",
      GOWORK: "off",
      ...(target ? { GOOS: target.goos, GOARCH: target.goarch } : {}),
    },
  });
  return { kind: "go", executablePath };
}
