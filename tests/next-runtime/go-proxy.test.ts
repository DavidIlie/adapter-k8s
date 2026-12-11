// tests/next-runtime/go-proxy.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  GoProxyError,
  GoProxyProcess,
  enforceGoProxyTerminalResult,
  isTerminalGoProxyResponse,
  prepareGoProxyRequestHeaders,
  resolveGoProxyExecutable,
  startGoProxyForManifest,
} from "../../src/next-runtime/go-proxy.js";
import {
  buildGoProxyFixture,
  hasGoToolchain,
  type GoProxyFixture,
} from "../helpers/go-proxy-fixture.js";

describe("resolveGoProxyExecutable", () => {
  let root: string;
  let appDir: string;

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "go-proxy-resolve-"));
    appDir = path.join(root, "app");
    mkdirSync(path.join(appDir, ".next", "server"), { recursive: true });
    writeFileSync(path.join(appDir, ".next", "server", "proxy"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(path.join(appDir, ".next", "server", "plain"), "data", { mode: 0o644 });
    writeFileSync(path.join(root, "outside"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync(path.join(root, "outside"), path.join(appDir, ".next", "server", "link"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("resolves an executable inside the app directory", () => {
    expect(resolveGoProxyExecutable(appDir, ".next/server/proxy")).toMatch(
      /\.next[/\\]server[/\\]proxy$/,
    );
  });

  it("refuses every unsafe or unusable executable value", () => {
    for (const [name, value, message] of REFUSALS) {
      expect(() => resolveGoProxyExecutable(appDir, value), name).toThrow(GoProxyError);
      expect(() => resolveGoProxyExecutable(appDir, value), name).toThrow(message);
    }
  });
  const REFUSALS: [string, string | undefined, RegExp][] = [
    ["a missing value", undefined, /missing from the routing manifest/],
    ["an empty value", "", /missing from the routing manifest/],
    ["a NUL byte", ".next/server/proxy\0", /missing from the routing manifest/],
    ["an absolute path", "/bin/sh", /must be relative/],
    ["a traversal", "../outside", /escapes the app directory/],
    ["a nested traversal", ".next/../../outside", /escapes the app directory/],
    ["the app directory itself", ".", /escapes the app directory/],
    ["a symlink out of the app directory", ".next/server/link", /resolves outside/],
    ["a missing file", ".next/server/absent", /not found/],
    ["a directory", ".next/server", /not a regular file/],
    ["a file without the execute bit", ".next/server/plain", /not executable/],
  ];
});

describe("prepareGoProxyRequestHeaders", () => {
  it("drops hop-by-hop framing, Connection-nominated names and the internal vocabularies", () => {
    const prepared = prepareGoProxyRequestHeaders(
      new Headers({
        accept: "text/html",
        cookie: "a=1; b=2",
        connection: "keep-alive, x-per-hop",
        "x-per-hop": "1",
        "keep-alive": "timeout=5",
        "transfer-encoding": "chunked",
        "content-length": "12",
        expect: "100-continue",
        host: "client.example",
        "x-forwarded-proto": "ftp",
        "x-next-internal-go-token": "forged",
        "x-next-internal-go-rewrite-host": "evil.example",
        "x-output-id": "/admin",
        "x-mw-evaluated": "ran",
        "x-internal-secret": "guess",
        "x-internal-dispatch-proof": "guess",
        "x-forwarded-host": "app.example.com",
      }),
    );
    expect(prepared).toEqual({
      accept: "text/html",
      cookie: "a=1; b=2",
      "x-forwarded-host": "app.example.com",
    });
  });
});

describe("Go proxy terminal contract", () => {
  it("treats only an explicit next or rewrite as continuing and marks a Location-bearing non-redirect finished", () => {
    // treats only an explicit next or rewrite as continuing
    const terminal = (init: ResponseInit) => isTerminalGoProxyResponse(new Response(null, init));
    expect(terminal({ headers: { "x-middleware-next": "1" } })).toBe(false);
    expect(terminal({ headers: { "x-middleware-rewrite": "http://a/b" } })).toBe(false);
    expect(terminal({ status: 200 })).toBe(true);
    expect(terminal({ status: 401 })).toBe(true);
    expect(terminal({ status: 307, headers: { location: "/login" } })).toBe(true);
    // marks a non-redirect response carrying Location as finished
    const response = new Response(null, { status: 401, headers: { location: "/login" } });
    expect(enforceGoProxyTerminalResult(response, {})).toEqual({ bodySent: true });
    // leaves a redirect and a continuing verdict untouched
    const redirect = { redirect: { url: new URL("http://a/login"), status: 307 } };
    expect(
      enforceGoProxyTerminalResult(
        new Response(null, { status: 307, headers: { location: "/login" } }),
        { ...redirect },
      ),
    ).toEqual(redirect);
    expect(
      enforceGoProxyTerminalResult(
        new Response(null, { headers: { "x-middleware-next": "1" } }),
        {},
      ),
    ).toEqual({});
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

describe.skipIf(!hasGoToolchain())("GoProxyProcess with a compiled proxy.go", () => {
  let fixture: GoProxyFixture;
  let proxy: GoProxyProcess;
  const extra: GoProxyProcess[] = [];

  const spawnProxy = (overrides: Partial<ConstructorParameters<typeof GoProxyProcess>[0]> = {}) => {
    const created = new GoProxyProcess({
      executablePath: fixture.executablePath,
      cwd: fixture.appDir,
      stdio: "ignore",
      ...overrides,
    });
    extra.push(created);
    return created;
  };
  const invoke = (target: string, init: Partial<Parameters<GoProxyProcess["invoke"]>[0]> = {}) =>
    proxy.invoke({
      method: "GET",
      rawRequestTarget: target,
      headers: new Headers(),
      host: "app.example.com",
      proto: "https",
      ...init,
    });
  const portOf = async (target: GoProxyProcess): Promise<number> => {
    const response = await target.invoke({
      method: "GET",
      rawRequestTarget: "/env",
      headers: new Headers(),
      host: "app.example.com",
      proto: "https",
    });
    return Number(((await response.json()) as { port: string }).port);
  };

  beforeAll(async () => {
    fixture = buildGoProxyFixture();
    proxy = new GoProxyProcess({
      executablePath: fixture.executablePath,
      cwd: fixture.appDir,
      stdio: "ignore",
      reservedPorts: [8443, 8081, 3000],
      env: {
        PATH: process.env.PATH,
        APP_SETTING: "from-app",
        INTERNAL_HEADER_SECRET: "dispatch-secret",
        VALKEY_AUTH: "cache-secret",
        PORT: "3000",
      },
    });
    await proxy.start();
  }, 180_000);

  afterEach(async () => {
    await Promise.all(extra.splice(0).map((created) => created.stop()));
  });

  afterAll(async () => {
    await proxy?.stop();
    fixture?.cleanup();
  });

  it("is ready on a port of its own and runs in the project directory without the adapter's credentials", async () => {
    // is ready once the child accepts connections, on a port of its own
    expect(proxy.isReady()).toBe(true);
    const port = await portOf(proxy);
    expect([8443, 8081, 3000]).not.toContain(port);
    expect(await canConnect(port)).toBe(true);
    // runs the child in the project directory without the adapter's credentials
    const env = (await (await invoke("/env")).json()) as Record<string, string>;
    expect(env.cwd).toMatch(/go-proxy-app-/);
    expect(env.appSetting).toBe("from-app");
    expect(env.internalSecret).toBe("");
    expect(env.valkeyAuth).toBe("");
  });

  it("returns a continue verdict with no body", async () => {
    const response = await invoke("/anything");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.body).toBeNull();
    expect(isTerminalGoProxyResponse(response)).toBe(false);
  });

  it("forwards the original request target, Host and scheme unchanged", async () => {
    const target = "/echo?a=1&b=%2F&empty=&c=x.rsc";
    const seen = (await (await invoke(target, { host: "shop.example.com:8443" })).json()) as {
      requestURI: string;
      host: string;
      headers: Record<string, string[]>;
    };
    expect(seen.requestURI).toBe(target);
    expect(seen.host).toBe("shop.example.com:8443");
    expect(seen.headers["X-Forwarded-Proto"]).toEqual(["https"]);
  });

  it("strips client-supplied internal and dispatch headers before the child sees them", async () => {
    const seen = (await (
      await invoke("/echo", {
        headers: new Headers({
          "x-next-internal-go-token": "forged",
          "x-output-id": "/admin",
          "x-mw-evaluated": "ran",
          "x-internal-secret": "guess",
          "x-forwarded-proto": "http",
          cookie: "a=1",
        }),
      })
    ).json()) as { headers: Record<string, string[]> };
    const names = Object.keys(seen.headers).map((name) => name.toLowerCase());
    expect(names).not.toContain("x-next-internal-go-token");
    expect(names).not.toContain("x-output-id");
    expect(names).not.toContain("x-mw-evaluated");
    expect(names).not.toContain("x-internal-secret");
    expect(seen.headers["Cookie"]).toEqual(["a=1"]);
    // The caller's scheme wins over whatever the header set carried.
    expect(seen.headers["X-Forwarded-Proto"]).toEqual(["https"]);
  });

  it("carries request-header overrides and proxy cookies in the middleware contract", async () => {
    const response = await invoke("/next-headers", {
      headers: new Headers({ "x-client-claim": "admin", accept: "text/html" }),
    });
    expect(response.headers.get("x-middleware-next")).toBe("1");
    const overridden = response.headers.get("x-middleware-override-headers")!.split(",");
    expect(overridden).toContain("x-authenticated-user");
    expect(overridden).toContain("accept");
    expect(overridden).not.toContain("x-client-claim");
    expect(response.headers.get("x-middleware-request-x-authenticated-user")).toBe("alice");
    expect(response.headers.get("x-middleware-request-accept")).toBe("text/html");
    expect(response.headers.get("x-middleware-set-cookie")).toBe(
      "session=abc; Path=/; HttpOnly,theme=dark; Path=/",
    );
    expect(response.headers.getSetCookie()).toEqual([
      "session=abc; Path=/; HttpOnly",
      "theme=dark; Path=/",
    ]);
    expect(response.headers.get("x-proxy-response")).toBe("seen");
  });

  it("reports an empty override list through the SDK's placeholder header", async () => {
    const response = await invoke("/strip-all");
    expect(response.headers.get("x-middleware-override-headers")).toBe(
      "x-next-internal-go-empty-override",
    );
  });

  it("resolves a relative rewrite against the given Host and scheme and keeps an external destination absolute", async () => {
    // resolves a relative rewrite against the Host and scheme it was given
    const response = await invoke("/rewrite-internal");
    expect(response.headers.get("x-middleware-rewrite")).toBe(
      "https://app.example.com/target?from=go",
    );
    expect(response.body).toBeNull();
    {
      // keeps an external rewrite destination absolute
      const response = await invoke("/rewrite-external");
      expect(response.headers.get("x-middleware-rewrite")).toBe("https://external.example/api?x=1");
    }
  });

  it("returns a non-continuing verdict as a terminal response with its body", async () => {
    for (const [target, status, body] of [
      ["/deny", 401, "denied"],
      ["/bad", 400, "bad request\n"],
      ["/empty", 200, ""],
    ] as const) {
      const response = await invoke(target);
      expect(response.status, target).toBe(status);
      expect(isTerminalGoProxyResponse(response), target).toBe(true);
      expect(await response.text(), target).toBe(body);
    }
  });

  it("returns a redirect with an absolute Location, its cookies and no body", async () => {
    const response = await invoke("/redirect");
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://app.example.com/login?next=%2Fredirect");
    expect(response.headers.getSetCookie()).toEqual(["flash=login; Path=/"]);
    expect(response.body).toBeNull();
  });

  it("decodes an encoded terminal body and drops its framing headers", async () => {
    const response = await invoke("/gzip");
    expect(response.headers.has("content-encoding")).toBe(false);
    expect(response.headers.has("content-length")).toBe(false);
    expect(await response.text()).toBe("compressed verdict");
  });

  it("streams a request body to the child", async () => {
    const response = await invoke("/echo", {
      method: "POST",
      headers: new Headers({ "content-type": "text/plain", "content-length": "999" }),
      body: new Response("hello proxy").body,
    });
    const seen = (await response.json()) as { method: string; body: string };
    expect(seen.method).toBe("POST");
    expect(seen.body).toBe("hello proxy");
  });

  it("sends no body for HEAD and reads none back", async () => {
    const response = await invoke("/deny", { method: "HEAD" });
    expect(response.status).toBe(401);
    expect(response.body).toBeNull();
  });

  it("throws instead of guessing for an absolute-form target, an unsupported scheme or a raw space", async () => {
    for (const init of [
      { rawRequestTarget: "http://evil.example/x" },
      { proto: "ftp" },
      { rawRequestTarget: "/a b" },
    ]) {
      await expect(invoke("/next", init), JSON.stringify(init)).rejects.toBeInstanceOf(
        GoProxyError,
      );
    }
  });

  it("throws on the time budget and rethrows the caller's abort reason, leaving the process usable", async () => {
    // throws when the child does not answer within the budget
    const started = Date.now();
    await expect(invoke("/slow", { timeoutMs: 150 })).rejects.toThrow(
      /did not answer within 150ms/,
    );
    expect(Date.now() - started).toBeLessThan(3_000);
    // The process itself is unaffected.
    expect((await invoke("/next")).headers.get("x-middleware-next")).toBe("1");
    // rethrows the caller's abort reason
    const controller = new AbortController();
    const pending = invoke("/slow", { signal: controller.signal });
    const reason = new DOMException("shed", "TimeoutError");
    setTimeout(() => controller.abort(reason), 50);
    await expect(pending).rejects.toBe(reason);
    await expect(invoke("/next", { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });

  it("fails closed while the child is down, then serves again after a bounded restart", async () => {
    const crashing = spawnProxy({ restartBackoffMs: { initial: 300, max: 300 } });
    await crashing.start();
    const call = (target: string) =>
      crashing.invoke({
        method: "GET",
        rawRequestTarget: target,
        headers: new Headers(),
        host: "app.example.com",
        proto: "https",
      });
    const firstPort = await portOf(crashing);
    await expect(call("/crash")).rejects.toBeInstanceOf(GoProxyError);
    await waitFor(() => !crashing.isReady());
    await expect(call("/next")).rejects.toThrow(/not running \(restarting\)/);
    await waitFor(() => crashing.isReady());
    expect((await call("/next")).headers.get("x-middleware-next")).toBe("1");
    expect(await canConnect(firstPort)).toBe(firstPort === (await portOf(crashing)));
  });

  it("terminates the child on stop and refuses further work", async () => {
    const stopping = spawnProxy();
    await stopping.start();
    const port = await portOf(stopping);
    await stopping.stop();
    expect(stopping.isReady()).toBe(false);
    expect(await canConnect(port)).toBe(false);
    await expect(
      stopping.invoke({
        method: "GET",
        rawRequestTarget: "/next",
        headers: new Headers(),
        host: "app.example.com",
        proto: "https",
      }),
    ).rejects.toThrow(/not running \(stopped\)/);
    await expect(stopping.stop()).resolves.toBeUndefined();
  });

  it("kills a child that ignores SIGTERM once the grace period ends", async () => {
    const stubborn = spawnProxy({
      env: { PATH: process.env.PATH, FIXTURE_IGNORE_SIGTERM: "1" },
      shutdownGraceMs: 200,
    });
    await stubborn.start();
    const port = await portOf(stubborn);
    const started = Date.now();
    await stubborn.stop();
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await canConnect(port)).toBe(false);
  });

  it("rejects start for an unspawnable, early-exiting or never-listening child, and refuses a second start", async () => {
    // rejects start when the executable cannot be spawned
    const missing = spawnProxy({ executablePath: path.join(fixture.appDir, "absent") });
    await expect(missing.start()).rejects.toThrow(/could not be started/);
    expect(missing.isReady()).toBe(false);
    // rejects start when the child exits before it listens
    const exiting = spawnProxy({ env: { PATH: process.env.PATH, FIXTURE_STARTUP: "exit" } });
    await expect(exiting.start()).rejects.toThrow(/exited before it was ready \(code 7/);
    expect(exiting.isReady()).toBe(false);
    // rejects start, and kills the child, when it never listens
    const hanging = spawnProxy({
      env: { PATH: process.env.PATH, FIXTURE_STARTUP: "hang" },
      startupTimeoutMs: 300,
    });
    await expect(hanging.start()).rejects.toThrow(/did not become ready within 300ms/);
    expect(hanging.isReady()).toBe(false);
    // refuses a second start
    await expect(proxy.start()).rejects.toThrow(/already started/);
  });

  describe("startGoProxyForManifest", () => {
    it("startGoProxyForManifest starts the named executable and rejects a missing, non-executable or unnamed one", async () => {
      // starts the executable the manifest names
      const started = await startGoProxyForManifest({
        appDir: fixture.appDir,
        middleware: { executablePath: fixture.executableRelPath },
        label: "test",
        reservedPorts: [],
      });
      extra.push(started);
      expect(started.isReady()).toBe(true);
      // rejects when the executable is missing or not executable
      await expect(
        startGoProxyForManifest({
          appDir: fixture.appDir,
          middleware: { executablePath: ".next/server/absent" },
          label: "test",
          reservedPorts: [],
        }),
      ).rejects.toThrow(/not found/);
      const plain = path.join(fixture.appDir, ".next", "server", "plain");
      writeFileSync(plain, "data");
      chmodSync(plain, 0o644);
      await expect(
        startGoProxyForManifest({
          appDir: fixture.appDir,
          middleware: { executablePath: ".next/server/plain" },
          label: "test",
          reservedPorts: [],
        }),
      ).rejects.toThrow(/not executable/);
      await expect(
        startGoProxyForManifest({
          appDir: fixture.appDir,
          middleware: {},
          label: "test",
          reservedPorts: [],
        }),
      ).rejects.toThrow(/missing from the routing manifest/);
    });
  });
});
