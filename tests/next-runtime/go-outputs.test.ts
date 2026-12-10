// tests/next-runtime/go-outputs.test.ts
import { describe, it, expect } from "vitest";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertNoGoRuntimeOutputs,
  collectGoRouteOutputs,
  goProxyOutput,
  markStagedGoProxyExecutable,
} from "../../src/next-runtime/go-outputs.js";

// Shapes dumped from real Next 16.5.0 and 16.5.1 builds with experimental.goRoutes.
const goRoute = {
  type: "APP_ROUTE",
  id: "/api/go",
  pathname: "/api/go",
  sourcePage: "/api/go/route",
  runtime: "go",
  filePath: "/app/.next/server/go-routes-abc123",
  assets: {},
  config: {},
};

const goProxy = {
  id: "/_middleware",
  pathname: "/_middleware",
  sourcePage: "/src/proxy",
  runtime: "go",
  filePath: "/app/.next/server/go-proxy-def456",
  assets: {},
  assetsHashes: {},
};

describe("assertNoGoRuntimeOutputs", () => {
  it("accepts a build with only Node and edge outputs", () => {
    expect(() =>
      assertNoGoRuntimeOutputs({
        appRoutes: [{ ...goRoute, runtime: "nodejs" }],
        middleware: { id: "/_middleware", runtime: "edge" },
        pages: [],
      }),
    ).not.toThrow();
  });

  it("refuses route.go handlers and names them", () => {
    expect(() =>
      assertNoGoRuntimeOutputs({
        appRoutes: [
          goRoute,
          { ...goRoute, pathname: "/api/go-dyn/[id]", sourcePage: "/api/go-dyn/[id]/route" },
        ],
        middleware: null,
      }),
    ).toThrow(/\/api\/go\/route\.go \(appRoutes\), \/api\/go-dyn\/\[id\]\/route\.go \(appRoutes\)/);
  });

  it("refuses proxy.go (16.5.0 and 16.5.1 assets-free container shape)", () => {
    expect(() =>
      assertNoGoRuntimeOutputs({
        appRoutes: [],
        middleware: { id: "/_middleware", sourcePage: "/proxy", runtime: "go" },
      }),
    ).toThrow(/proxy\.go \(middleware\)/);

    expect(() =>
      assertNoGoRuntimeOutputs({
        appRoutes: [],
        middleware: goProxy,
      }),
    ).toThrow(/proxy\.go \(middleware\)/);
  });

  it("points at the opt-in when route.go is refused by default", () => {
    expect(() => assertNoGoRuntimeOutputs({ appRoutes: [goRoute], middleware: null })).toThrow(
      /experimental: \{ goRoutes: true \}/,
    );
    expect(() =>
      assertNoGoRuntimeOutputs(
        { appRoutes: [goRoute], middleware: null },
        { allowGoRoutes: false, allowGoProxy: false },
      ),
    ).toThrow(/route\.go handlers are off by default/);
  });

  it("admits route.go handlers when Go routes are allowed", () => {
    expect(() =>
      assertNoGoRuntimeOutputs(
        {
          appRoutes: [goRoute, { ...goRoute, id: "/api/node", runtime: "nodejs" }],
          middleware: { id: "/_middleware", runtime: "nodejs" },
        },
        { allowGoRoutes: true },
      ),
    ).not.toThrow();
  });

  it("still refuses proxy.go when only Go routes are allowed", () => {
    let message = "";
    try {
      assertNoGoRuntimeOutputs(
        { appRoutes: [goRoute], middleware: goProxy },
        { allowGoRoutes: true, allowGoProxy: false },
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/will not deploy: proxy\.go \(middleware\)\./);
    expect(message).toMatch(/proxy\.go is off by default/);
    // The admitted routes are not listed as offenders, and route.go refusal is not repeated.
    expect(message).not.toMatch(/route\.go \(appRoutes\)/);
    expect(message).not.toMatch(/route\.go handlers are off by default/);
  });

  it("refuses both, each with its own reason, when nothing is allowed", () => {
    expect(() => assertNoGoRuntimeOutputs({ appRoutes: [goRoute], middleware: goProxy })).toThrow(
      /\/api\/go\/route\.go \(appRoutes\), proxy\.go \(middleware\)\. route\.go handlers are off by default.*proxy\.go is off by default/s,
    );
  });

  it("admits proxy.go under allowGoProxy and still refuses unallowed route.go beside it", () => {
    expect(() =>
      assertNoGoRuntimeOutputs(
        { appRoutes: [goRoute], middleware: goProxy },
        { allowGoRoutes: true, allowGoProxy: true },
      ),
    ).not.toThrow();
    expect(() =>
      assertNoGoRuntimeOutputs({ appRoutes: [], middleware: goProxy }, { allowGoProxy: true }),
    ).not.toThrow();

    let message = "";
    try {
      assertNoGoRuntimeOutputs(
        { appRoutes: [goRoute], middleware: goProxy },
        { allowGoProxy: true },
      );
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/will not deploy: \/api\/go\/route\.go \(appRoutes\)\./);
    expect(message).not.toMatch(/proxy\.go \(middleware\)/);
  });

  it("refuses a Go output of a kind the Go runtime cannot serve", () => {
    expect(() =>
      assertNoGoRuntimeOutputs(
        { appRoutes: [], pagesApi: [{ ...goRoute, sourcePage: "/api/legacy" }] },
        { allowGoRoutes: true, allowGoProxy: true },
      ),
    ).toThrow(/\/api\/legacy\.go \(pagesApi\).*Only App Router route\.go handlers/s);
  });
});

describe("collectGoRouteOutputs", () => {
  it("returns the Go routes and the executable they share", () => {
    expect(
      collectGoRouteOutputs({
        appRoutes: [
          goRoute,
          { ...goRoute, id: "/api/go-dyn/[id]", pathname: "/base/api/go-dyn/[id]" },
          { ...goRoute, id: "/api/node", runtime: "nodejs", filePath: "/app/route.js" },
        ],
      }),
    ).toEqual({
      executable: "/app/.next/server/go-routes-abc123",
      routes: [
        { id: "/api/go", pathname: "/api/go", filePath: "/app/.next/server/go-routes-abc123" },
        {
          id: "/api/go-dyn/[id]",
          pathname: "/base/api/go-dyn/[id]",
          filePath: "/app/.next/server/go-routes-abc123",
        },
      ],
    });
  });

  it("reports no executable for a build without Go routes", () => {
    expect(collectGoRouteOutputs({ appRoutes: [] })).toEqual({ routes: [], executable: undefined });
    expect(collectGoRouteOutputs(null)).toEqual({ routes: [], executable: undefined });
  });

  it("fails the build if Go routes stop sharing one executable", () => {
    expect(() =>
      collectGoRouteOutputs({
        appRoutes: [goRoute, { ...goRoute, id: "/api/other", filePath: "/app/other-binary" }],
      }),
    ).toThrow(/expected every route\.go to share one executable, found 2/);
  });

  it("fails the build on a Go route without a usable filePath", () => {
    expect(() =>
      collectGoRouteOutputs({ appRoutes: [{ ...goRoute, filePath: undefined }] }),
    ).toThrow(/expected string id, pathname and filePath/);
  });
});

describe("proxy.go opt-in", () => {
  it("names experimental.goRoutes when refused", () => {
    expect(() => assertNoGoRuntimeOutputs({ appRoutes: [], middleware: goProxy })).toThrow(
      /experimental: \{ goRoutes: true \}/,
    );
  });
});

describe("goProxyOutput", () => {
  it("returns the executable of a proxy.go build only", () => {
    expect(goProxyOutput({ middleware: goProxy })).toEqual({ filePath: goProxy.filePath });
    expect(goProxyOutput({ middleware: { ...goProxy, runtime: "nodejs" } })).toBeUndefined();
    expect(goProxyOutput({ middleware: null })).toBeUndefined();
    expect(goProxyOutput(undefined)).toBeUndefined();
  });

  it("refuses a proxy.go output without an executable path", () => {
    expect(() => goProxyOutput({ middleware: { runtime: "go" } })).toThrow(/no executable path/);
  });
});

describe("markStagedGoProxyExecutable", () => {
  it("makes the staged copy executable whatever mode the copy inherited", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "go-proxy-stage-"));
    try {
      const staged = path.join(dir, "go-proxy");
      writeFileSync(staged, "binary");
      chmodSync(staged, 0o600);
      await markStagedGoProxyExecutable(staged);
      expect(statSync(staged).mode & 0o777).toBe(0o755);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops the build when the executable was not staged", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "go-proxy-stage-"));
    try {
      await expect(markStagedGoProxyExecutable(path.join(dir, "absent"))).rejects.toThrow(
        /was not staged/,
      );
      await expect(markStagedGoProxyExecutable(dir)).rejects.toThrow(/was not staged/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
