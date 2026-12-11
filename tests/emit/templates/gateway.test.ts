import { describe, it, expect } from "vitest";
import { renderGateway, renderHTTPRoute } from "../../../src/emit/templates/gateway.js";
import type { PoolDefinition, HostConfig, RoutingManifest } from "../../../src/types.js";

function makePools(count: number): Map<string, PoolDefinition> {
  const pools = new Map<string, PoolDefinition>();
  for (let i = 0; i < count; i++) {
    const name = `pool${i}`;
    pools.set(name, { name, outputs: [], config: { routes: ["appPages"] } });
  }
  return pools;
}

const hosts: HostConfig[] = [{ hostname: "app.example.com", tls: { enabled: false } }];

function makeManifest(poolAssignments: Record<string, string>): RoutingManifest {
  return {
    routeGraph: { rsc: {} } as any,
    pathnames: [],
    i18n: null,
    buildId: "abc123",
    builtAt: "2026-01-01T00:00:00.000Z",
    basePath: "",
    middleware: null,
    poolAssignments,
    pprRoutes: {},
    nextVersion: "16.2.0",
  };
}

describe("renderHTTPRoute rule cap, ordering, and filtering", () => {
  it("caps rules at 16 deterministically (N76: order-independent, longer prefixes first), preserving quoted pool headers and catch-all", () => {
    const pools = makePools(8);
    const names = Array.from({ length: 20 }, (_, i) => `/p${String(i).padStart(2, "0")}`);
    const forward: Record<string, string> = { "/[slug]": "pool2" };
    const reverse: Record<string, string> = {};
    for (const n of names) forward[`${n}/page`] = "pool1";
    for (const n of [...names].reverse()) reverse[`${n}/page`] = "pool1";
    reverse["/[slug]"] = "pool2";

    const a = renderHTTPRoute({
      releaseName: "nextjs",
      hosts,
      pools,
      routingManifest: makeManifest(forward),
    });
    const b = renderHTTPRoute({
      releaseName: "nextjs",
      hosts,
      pools,
      routingManifest: makeManifest(reverse),
    });

    expect(a).toBe(b);
    expect((a.match(/- matches:/g) ?? []).length).toBeLessThanOrEqual(16);
    for (let i = 0; i < 8; i++) expect(a).toContain(`value: "pool${i}"`);
    expect(a).toContain('value: "/"');
    expect(a).toContain('value: "/p00"');
    expect(a).not.toContain('value: "/p19"');

    // Longer prefixes sort ahead of shorter ones (Gateway API precedence).
    const precedence = renderHTTPRoute({
      releaseName: "nextjs",
      hosts,
      pools: makePools(2),
      routingManifest: makeManifest({ "/a/x": "pool1", "/longer/y": "pool1" }),
    });
    expect(precedence.indexOf('value: "/longer"')).toBeLessThan(precedence.indexOf('value: "/a"'));
  });

  it("keeps fitting path prefixes and skips _next/_middleware/error/dynamic-root prefixes", () => {
    const yaml = renderHTTPRoute({
      releaseName: "nextjs",
      hosts,
      pools: makePools(2),
      routingManifest: makeManifest({
        "/_next/static/chunk.js": "pool0",
        "/_next/data/build/about.json": "pool0",
        "/_middleware": "pool0",
        "/404": "pool0",
        "/500": "pool0",
        "/_not-found": "pool0",
        "/_error": "pool0",
        "/[slug]": "pool1",
        "/[...rest]": "pool1",
        "/dashboard/page": "pool1",
        "/settings/page": "pool1",
      }),
    });
    // 2 path-prefix + 2 header + 1 catch-all
    expect((yaml.match(/- matches:/g) ?? []).length).toBe(5);
    expect(yaml).toContain('value: "/dashboard"');
    expect(yaml).toContain('value: "/settings"');
    for (const junk of [
      "/_next",
      "/_middleware",
      "/404",
      "/500",
      "/_not-found",
      "/_error",
      "/[slug]",
      "/[...rest]",
    ]) {
      expect(yaml).not.toContain(`value: "${junk}"`);
    }
  });

  it("N74: selects catch-all pool deterministically (sorted root dynamic > /_not-found > first pool)", () => {
    const pools = makePools(3);
    const catchAll = (doc: string) => doc.slice(doc.lastIndexOf('value: "/"'));

    // Root dynamic beats /_not-found regardless of insertion order.
    const notFoundFirst = renderHTTPRoute({
      releaseName: "nextjs",
      hosts,
      pools,
      routingManifest: makeManifest({ "/_not-found": "pool1", "/[slug]": "pool2" }),
    });
    const dynamicFirst = renderHTTPRoute({
      releaseName: "nextjs",
      hosts,
      pools,
      routingManifest: makeManifest({ "/[slug]": "pool2", "/_not-found": "pool1" }),
    });
    expect(notFoundFirst).toBe(dynamicFirst);
    expect(catchAll(notFoundFirst)).toContain("name: nextjs-pool2");

    // Multiple root dynamic templates sort lexicographically ("/[...rest]" < "/[slug]").
    const multiA = renderHTTPRoute({
      releaseName: "nextjs",
      hosts,
      pools,
      routingManifest: makeManifest({ "/[slug]": "pool1", "/[...rest]": "pool2" }),
    });
    const multiB = renderHTTPRoute({
      releaseName: "nextjs",
      hosts,
      pools,
      routingManifest: makeManifest({ "/[...rest]": "pool2", "/[slug]": "pool1" }),
    });
    expect(multiA).toBe(multiB);
    expect(catchAll(multiA)).toContain("name: nextjs-pool2");

    // Falls back to /_not-found, then to first pool.
    expect(
      catchAll(
        renderHTTPRoute({
          releaseName: "nextjs",
          hosts,
          pools,
          routingManifest: makeManifest({ "/about": "pool1", "/_not-found": "pool1" }),
        }),
      ),
    ).toContain("name: nextjs-pool1");
    expect(
      catchAll(
        renderHTTPRoute({
          releaseName: "nextjs",
          hosts,
          pools: makePools(2),
          routingManifest: makeManifest({ "/about": "pool1" }),
        }),
      ),
    ).toContain("name: nextjs-pool0");
  });

  it("percent-encodes non-ASCII and space prefixes for Gateway API without double-encoding legal prefixes", () => {
    const GATEWAY_PATH_RE = /^(?:[-A-Za-z0-9/._~!$&'()*+,;=:@]|%[0-9a-fA-F]{2})+$/;
    const yaml = renderHTTPRoute({
      releaseName: "nextjs",
      hosts,
      pools: makePools(1),
      routingManifest: makeManifest({
        "/产品/page": "pool0",
        "/hello world/page": "pool0",
        "/products(v2)/page": "pool0",
        "/a.b~c/page": "pool0",
      }),
    });
    const values = [...yaml.matchAll(/path: \{ type: \w+, value: "([^"]*)" \}/g)].map((m) => m[1]!);
    for (const v of values) expect(v).toMatch(GATEWAY_PATH_RE);
    expect(yaml).toContain('value: "/%E4%BA%A7%E5%93%81"');
    expect(yaml).toContain('value: "/hello%20world"');
    expect(yaml).toContain('value: "/products(v2)"');
    expect(yaml).toContain('value: "/a.b~c"');
  });
});

describe("renderHTTPRoute CDN filters, timeouts, and TLS redirect", () => {
  const common = {
    releaseName: "nextjs",
    hosts,
    pools: makePools(2),
    routingManifest: makeManifest({ "/dashboard/page": "pool1" }),
  };

  it("attaches ExtensionRef + diagnostic ResponseHeaderModifier per rule when cdnFilterName is set, and omits filters/timeouts by default", () => {
    const bare = renderHTTPRoute(common);
    expect(bare).not.toContain("filters:");
    expect(bare).not.toContain("GCPHTTPFilter");
    expect(bare).not.toContain("request: 0s");

    const withCdn = renderHTTPRoute({
      ...common,
      cdnFilterName: "nextjs-cdn",
      disableRequestTimeout: true,
    });
    const ruleCount = (withCdn.match(/- matches:/g) ?? []).length;
    expect(ruleCount).toBeGreaterThan(0);
    expect((withCdn.match(/type: ExtensionRef/g) ?? []).length).toBe(ruleCount);
    expect((withCdn.match(/type: ResponseHeaderModifier/g) ?? []).length).toBe(ruleCount);
    expect((withCdn.match(/request: 0s/g) ?? []).length).toBe(ruleCount);
    expect(withCdn).toContain("kind: GCPHTTPFilter");
    expect(withCdn).toContain("group: networking.gke.io");
    expect(withCdn).toContain("name: nextjs-cdn");
    expect(withCdn).toContain("name: x-cache-status");
    expect(withCdn).toContain('value: "{cdn_cache_status}"');
    expect(withCdn).toContain("name: x-cache-id");
    expect(withCdn).toContain('value: "{cdn_cache_id}"');
  });

  it("M8: pins app route to https and adds 302 RequestRedirect (without port: 443) when TLS is on, vs single route when TLS is off", () => {
    const noTls = renderHTTPRoute(common);
    expect(noTls.match(/kind: HTTPRoute/g)).toHaveLength(1);
    expect(noTls).not.toContain("RequestRedirect");
    expect(noTls).not.toContain("sectionName");

    const withTls = renderHTTPRoute({
      ...common,
      hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
    });
    expect(withTls.match(/kind: HTTPRoute/g)).toHaveLength(2);
    expect(withTls).toMatch(
      /name: nextjs-routes\nspec:\n  parentRefs:\n    - name: nextjs-gateway\n      sectionName: https/,
    );
    expect(withTls).toMatch(
      /name: nextjs-http-redirect\nspec:\n  parentRefs:\n    - name: nextjs-gateway\n      sectionName: http/,
    );
    expect(withTls).toMatch(/requestRedirect:\n\s+scheme: https\n\s+statusCode: 302/);
    expect(withTls).not.toContain("port: 443");
    expect(withTls.slice(withTls.indexOf("name: nextjs-http-redirect"))).toContain(
      '"app.example.com"',
    );
  });
});

describe("gateway & HTTPRoute consumption-point validation", () => {
  it("rejects unsafe releaseName, hostname, poolName, and manifest pathname", () => {
    expect(() => renderGateway({ releaseName: 'foo";rm -rf /;"', hosts })).toThrow(
      /Invalid releaseName/,
    );
    expect(() =>
      renderHTTPRoute({
        releaseName: "foo$(whoami)",
        hosts,
        pools: makePools(1),
        routingManifest: makeManifest({}),
      }),
    ).toThrow(/Invalid releaseName/);

    const badHost: HostConfig[] = [{ hostname: 'x"\n  foo: bar', tls: { enabled: false } }];
    expect(() => renderGateway({ releaseName: "nextjs", hosts: badHost })).toThrow(
      /Invalid hostname/,
    );
    expect(() =>
      renderHTTPRoute({
        releaseName: "nextjs",
        hosts: badHost,
        pools: makePools(1),
        routingManifest: makeManifest({}),
      }),
    ).toThrow(/Invalid hostname/);

    const badPools = new Map<string, PoolDefinition>([
      ["-bad", { name: "-bad", outputs: [], config: { routes: ["appPages"] } }],
    ]);
    expect(() =>
      renderHTTPRoute({
        releaseName: "nextjs",
        hosts,
        pools: badPools,
        routingManifest: makeManifest({}),
      }),
    ).toThrow(/Invalid pool name/);

    expect(() =>
      renderHTTPRoute({
        releaseName: "nextjs",
        hosts,
        pools: makePools(1),
        routingManifest: makeManifest({ '/evil"path/page': "pool0" }),
      }),
    ).toThrow(/Unsafe pathname/);
  });
});
