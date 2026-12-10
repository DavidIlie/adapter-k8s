// tests/next-runtime/go-outputs.test.ts
import { describe, it, expect } from "vitest";
import { assertNoGoRuntimeOutputs } from "../../src/next-runtime/go-outputs.js";

// Shapes dumped from a real Next 16.5.0 build with experimental.goRoutes.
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
        middleware: {
          id: "/_middleware",
          pathname: "/_middleware",
          sourcePage: "/src/proxy",
          runtime: "go",
          filePath: "/app/.next/server/go-proxy-def456",
          assets: {},
          assetsHashes: {},
        },
      }),
    ).toThrow(/proxy\.go \(middleware\)/);
  });
});
