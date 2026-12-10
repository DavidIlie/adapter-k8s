import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { generateHelmChart } from "../../src/emit/helm.js";
import {
  findUnestablishedPools,
  resolveEstablishedPools,
} from "../../src/emit/native-pool-routing.js";
import { renderService } from "../../src/emit/templates/service.js";
import { sanitizeK8sName } from "../../src/emit/templates/utils.js";
import type { K8sAdapterConfig, PoolDefinition, RoutingManifest } from "../../src/types.js";
import { execCapture } from "../../src/cli/exec.js";
import {
  flipSelectorsToPreviousBuild,
  snapshotRevertSelectors,
  switchTrafficToNewBuild,
} from "../../src/cutover/traffic.js";
import { CutoverExitError } from "../../src/cutover/inputs.js";

vi.mock("../../src/cli/exec.js");

function resolveHelmBinary(): string | undefined {
  if (process.env.ADAPTER_K8S_SCHEMA_HELM) return process.env.ADAPTER_K8S_SCHEMA_HELM;
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return "helm";
  } catch {
    return undefined;
  }
}

const helm = resolveHelmBinary();

interface ParsedRule {
  pathPrefix?: string;
  headerPool?: string;
  backend: string;
}

function parseAppRouteRules(rendered: string, routeName: string): ParsedRule[] {
  const docs = rendered.split(/^---\s*$/m);
  const routeDoc = docs.find(
    (doc) => /^kind: HTTPRoute$/m.test(doc) && new RegExp(`^  name: ${routeName}$`, "m").test(doc),
  );
  if (!routeDoc) throw new Error(`HTTPRoute ${routeName} not found in rendered chart`);
  const rulesSection = routeDoc.split("  rules:\n")[1];
  if (!rulesSection) throw new Error(`HTTPRoute ${routeName} has no rules section`);
  const ruleBlocks = rulesSection.split(/^    - matches:\n/m).slice(1);
  return ruleBlocks.map((block) => {
    const pathMatch = /path: \{ type: \w+, value: "([^"]*)" \}/.exec(block);
    const headerMatch = /name: x-upstream-pool[\s\S]*?value: "([^"]*)"/.exec(block);
    const backendMatch = /backendRefs:\n\s+- name: (\S+)/.exec(block);
    if (!backendMatch) throw new Error(`Missing backendRef in rule:\n${block}`);
    return {
      ...(pathMatch ? { pathPrefix: pathMatch[1]! } : {}),
      ...(headerMatch ? { headerPool: headerMatch[1]! } : {}),
      backend: backendMatch[1]!,
    };
  });
}

function parseAllServices(rendered: string): Map<string, { component: string; version: string }> {
  const docs = rendered.split(/^---\s*$/m);
  const services = new Map<string, { component: string; version: string }>();
  for (const doc of docs.filter((d) => /^kind: Service$/m.test(d))) {
    const name = /^  name: (.+)$/m.exec(doc)?.[1];
    if (!name) continue;
    const selector = doc.split("  selector:\n")[1]?.split("  ports:")[0];
    if (!selector) continue;
    const component = /app\.kubernetes\.io\/component: "(.+)"/.exec(selector)?.[1] ?? "";
    const version = /app\.kubernetes\.io\/version: "(.+)"/.exec(selector)?.[1] ?? "";
    services.set(name, { component, version });
  }
  return services;
}

function renderLegacyChart(options: {
  provider: "gke" | "generic";
  mode: "none" | "job";
  releaseName?: string;
  poolNames: string[];
  poolAssignments: Record<string, string>;
  buildId?: string;
  activeBuildId?: string;
  previousBuildId?: string;
  activeDefaultPool?: string;
  previousDefaultPool?: string;
  establishedPools?: string[];
  /** CLI-only explicit retained fallback pool (never set by GitOps emit). */
  retainedFallbackPool?: string;
  /** Extra `<pool>-prev-service.yaml` versioned Services written by CLI deploy. */
  cliRetainedPrevServices?: { poolName: string; buildId: string }[];
}) {
  const {
    provider,
    mode,
    releaseName = "site",
    poolNames,
    poolAssignments,
    buildId = "new",
    activeBuildId,
    previousBuildId,
    activeDefaultPool,
    previousDefaultPool,
    establishedPools,
    retainedFallbackPool,
    cliRetainedPrevServices = [],
  } = options;
  const pools = new Map(
    poolNames.map((name) => [name, { name, outputs: [], config: {} } as PoolDefinition]),
  );
  const config: K8sAdapterConfig =
    provider === "gke"
      ? {
          provider: {
            gke: {
              gateway: {
                hosts: [{ hostname: "example.invalid", tls: { enabled: false } }],
              },
            },
          },
        }
      : {
          provider: {
            generic: {
              gateway: {
                hosts: [{ hostname: "example.invalid", tls: { enabled: false } }],
              },
            },
          },
        };
  const files = generateHelmChart({
    pools,
    buildId,
    nextVersion: "16.3.8",
    config,
    imageRegistry: "registry.invalid/app",
    routingManifest: {
      buildId,
      builtAt: "2026-01-01T00:00:00.000Z",
      basePath: "",
      i18n: null,
      nextVersion: "16.3.8",
      routeGraph: { rsc: {} },
      pathnames: Object.keys(poolAssignments),
      poolAssignments,
      pprRoutes: {},
      middleware: null,
    } as unknown as RoutingManifest,
    releaseName,
    internalSecret: "s".repeat(64),
  });

  // Mirror deploy.ts:2117 writing `<pool>-prev-service.yaml` into the chart templates dir.
  for (const prev of cliRetainedPrevServices) {
    files[`templates/${prev.poolName}-prev-service.yaml`] = renderService({
      poolName: prev.poolName,
      buildId: prev.buildId,
      releaseName,
    });
  }

  const root = mkdtempSync(path.join(tmpdir(), "legacy-pool-routing-"));
  try {
    for (const [relative, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      writeFileSync(path.join(root, relative), body);
    }
    const helmArgs = [
      "template",
      releaseName,
      root,
      "--set",
      "global.networkPolicy.strict=false",
      "--set",
      `cutover.mode=${mode}`,
      ...(activeBuildId !== undefined ? ["--set-string", `activeBuildId=${activeBuildId}`] : []),
      ...(previousBuildId !== undefined
        ? ["--set-string", `previousBuildId=${previousBuildId}`]
        : []),
      ...(activeDefaultPool !== undefined
        ? ["--set-string", `activeDefaultPool=${activeDefaultPool}`]
        : []),
      ...(previousDefaultPool !== undefined
        ? ["--set-string", `previousDefaultPool=${previousDefaultPool}`]
        : []),
      ...(establishedPools !== undefined
        ? ["--set-json", `establishedPools=${JSON.stringify(establishedPools)}`]
        : []),
      ...(retainedFallbackPool !== undefined
        ? ["--set-string", `retainedFallbackPool=${retainedFallbackPool}`]
        : []),
    ];
    const rendered = execFileSync(helm!, helmArgs, { encoding: "utf8" });
    const rules = parseAppRouteRules(rendered, `${releaseName}-routes`);
    const services = parseAllServices(rendered);

    // Council R1 invariant: every HTTPRoute backendRef must name a Service present in this
    // render, EXCEPT when CLI deploy explicitly supplied `retainedFallbackPool` (whose stable
    // Service CLI preserved out-of-band via `retainRemovedPoolResources`).
    const cliRetainedService = retainedFallbackPool
      ? sanitizeK8sName(`${releaseName}-${retainedFallbackPool}`)
      : undefined;
    for (const rule of rules) {
      const existsInRender = services.has(rule.backend);
      const isExplicitCliRetained =
        cliRetainedService !== undefined && rule.backend === cliRetainedService;
      expect(
        existsInRender || isExplicitCliRetained,
        `HTTPRoute backendRef "${rule.backend}" does not exist in rendered Services [${[...services.keys()].join(", ")}]`,
      ).toBe(true);
    }

    return { rendered, rules, services };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("resolveEstablishedPools and findUnestablishedPools", () => {
  it("treats first deploy as having every incoming pool established", () => {
    const established = resolveEstablishedPools({
      previousBuildId: null,
      previousPools: undefined,
      pools: ["web", "api"],
    });
    expect(established).toEqual(["web", "api"]);
    expect(findUnestablishedPools(["web", "api"], established)).toEqual([]);
  });

  it("keeps only the predecessor pools established during an upgrade that adds a pool", () => {
    const established = resolveEstablishedPools({
      previousBuildId: "old",
      previousPools: ["web"],
      pools: ["web", "api"],
    });
    expect(established).toEqual(["web"]);
    expect(findUnestablishedPools(["web", "api"], established)).toEqual(["api"]);
  });

  it("fails safe to [] when an offline upgrade has no prior pool topology", () => {
    const established = resolveEstablishedPools({
      previousBuildId: "old",
      previousPools: undefined,
      pools: ["web", "api"],
    });
    expect(established).toEqual([]);
    expect(findUnestablishedPools(["web", "api"], established)).toEqual(["web", "api"]);
  });

  it("treats rebuilt-cluster empty previousPools as first deploy only when opted in", () => {
    expect(
      resolveEstablishedPools({
        previousBuildId: "old",
        previousPools: [],
        pools: ["web", "api"],
        emptyPreviousMeansFirstDeploy: true,
      }),
    ).toEqual(["web", "api"]);
    expect(
      resolveEstablishedPools({
        previousBuildId: "old",
        previousPools: [],
        pools: ["web", "api"],
      }),
    ).toEqual([]);
  });
});

describe("switchTrafficToNewBuild — RBAC-aligned previous-pool redirects", () => {
  it("skips removed pools outside authorizedPreviousPools without attempting a forbidden patch", async () => {
    const patched: string[] = [];
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      const service = args[2]!;
      if (args[0] === "get" && args[1] === "service") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            spec: {
              selector: {
                "app.kubernetes.io/name": "site",
                "app.kubernetes.io/component": service.replace("site-", ""),
                "app.kubernetes.io/version": "old",
              },
            },
          }),
        };
      }
      if (args[0] === "patch" && args[1] === "service") {
        patched.push(service);
        if (service === "site-stale") {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "Error from server (Forbidden): services is forbidden",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    await switchTrafficToNewBuild({
      releaseName: "site",
      namespace: "apps",
      safeBuildId: "new",
      expectedCurrentBuildId: "old",
      pools: ["web"],
      previousPools: ["web", "stale", "bundle-prev"],
      authorizedPreviousPools: ["web", "bundle-prev"],
      hasPortableOrigin: false,
      defaultPool: "web",
      deps: {
        restoreEdgeToPreviousBuild: async () => ({ attempted: false, restored: false, error: "" }),
        edgeStatusLines: () => [],
      },
      restoreWarmedHpas: async () => {},
    });

    expect(patched).toEqual(["site-web", "site-bundle-prev"]);
    expect(patched).not.toContain("site-stale");
  });

  it("skips a removed-pool Forbidden patch in Job mode without reverting, while still failing closed on incoming pools", async () => {
    let forbidService = "site-oldpool";
    vi.mocked(execCapture).mockImplementation(async (_cmd, args) => {
      const service = args[2]!;
      if (args[0] === "get" && args[1] === "service") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            spec: {
              selector: {
                "app.kubernetes.io/name": "site",
                "app.kubernetes.io/component": service.replace("site-", ""),
                "app.kubernetes.io/version": "old",
              },
            },
          }),
        };
      }
      if (args[0] === "patch" && args[1] === "service") {
        if (service === forbidService) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Error from server (Forbidden): services "${service}" is forbidden`,
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const restoreEdge = vi.fn(async () => ({ attempted: true, restored: true, error: "" }));
    // Forbidden on a removed pool in Job mode -> skipped cleanly, cutover succeeds.
    await expect(
      switchTrafficToNewBuild({
        releaseName: "site",
        namespace: "apps",
        safeBuildId: "new",
        expectedCurrentBuildId: "old",
        pools: ["web"],
        previousPools: ["oldpool"],
        authorizedPreviousPools: ["oldpool"],
        hasPortableOrigin: false,
        defaultPool: "web",
        deps: { restoreEdgeToPreviousBuild: restoreEdge, edgeStatusLines: () => [] },
        restoreWarmedHpas: async () => {},
      }),
    ).resolves.toBeUndefined();
    expect(restoreEdge).not.toHaveBeenCalled();

    // Forbidden on an INCOMING pool -> still fails closed and reverts!
    forbidService = "site-web";
    await expect(
      switchTrafficToNewBuild({
        releaseName: "site",
        namespace: "apps",
        safeBuildId: "new",
        expectedCurrentBuildId: "old",
        pools: ["web"],
        previousPools: ["oldpool"],
        authorizedPreviousPools: ["oldpool"],
        hasPortableOrigin: false,
        defaultPool: "web",
        deps: { restoreEdgeToPreviousBuild: restoreEdge, edgeStatusLines: () => [] },
        restoreWarmedHpas: async () => {},
      }),
    ).rejects.toBeInstanceOf(CutoverExitError);
    expect(restoreEdge).toHaveBeenCalledOnce();
  });
});

// Exercises the real generated chart through `helm template` (mirroring native-pool-routing.test.ts)
// rather than approximating Go-template conditionals in TS. Every render asserts the R1 invariant:
// every backendRef names a Service present in the same render (except an explicit CLI retainedFallbackPool).
describe.skipIf(!helm)(
  "legacy GKE/generic HTTPRoute pool routing before promotion (B1 + R1)",
  () => {
    it.each(["none", "job"] as const)(
      "first deploy (%s) renders every pool's path, header, and catch-all rules directly",
      (mode) => {
        const { rules, services } = renderLegacyChart({
          provider: "gke",
          mode,
          poolNames: ["web", "api"],
          poolAssignments: {
            "/about": "web",
            "/api/report": "api",
            "/[slug]": "api",
          },
        });
        expect(rules).toContainEqual({ pathPrefix: "/api", backend: "site-api" });
        expect(rules).toContainEqual({ pathPrefix: "/about", backend: "site-web" });
        expect(rules).toContainEqual({ headerPool: "api", backend: "site-api" });
        expect(rules).toContainEqual({ headerPool: "web", backend: "site-web" });
        expect(rules.at(-1)).toEqual({ pathPrefix: "/", backend: "site-api" });
        expect(services.get("site-api")).toEqual({ component: "api", version: "new" });
        expect(services.get("site-web")).toEqual({ component: "web", version: "new" });
      },
    );

    it.each([
      { provider: "gke" as const, mode: "none" as const },
      { provider: "gke" as const, mode: "job" as const },
      { provider: "generic" as const, mode: "none" as const },
      { provider: "generic" as const, mode: "job" as const },
    ])(
      "$provider/$mode omits rules for a newly added pool before promotion so zero-endpoint Services never take traffic",
      ({ provider, mode }) => {
        const { rules, services } = renderLegacyChart({
          provider,
          mode,
          poolNames: ["web", "api"],
          poolAssignments: {
            "/about": "web",
            "/api/report": "api",
            "/[slug]": "web",
          },
          activeBuildId: mode === "job" ? "new" : "old",
          previousBuildId: "old",
          activeDefaultPool: "web",
          previousDefaultPool: "web",
          establishedPools: ["web"],
        });

        const readyPods = [
          { component: "web", version: "old" },
          { component: "web", version: "new" },
          { component: "api", version: "new" },
        ];
        // site-api selects (api, old) — zero ready pods until E1.
        expect(services.get("site-api")).toEqual({ component: "api", version: "old" });
        expect(readyPods).not.toContainEqual(services.get("site-api"));

        // No rule in the rendered HTTPRoute may target site-api before cutover.
        expect(rules.some((r) => r.backend === "site-api")).toBe(false);
        expect(rules.some((r) => r.pathPrefix === "/api")).toBe(false);
        expect(rules.some((r) => r.headerPool === "api")).toBe(false);
        expect(rules).toContainEqual({ pathPrefix: "/about", backend: "site-web" });
        expect(rules).toContainEqual({ headerPool: "web", backend: "site-web" });
        expect(rules.at(-1)).toEqual({ pathPrefix: "/", backend: "site-web" });
        for (const rule of rules) {
          expect(readyPods).toContainEqual(services.get(rule.backend));
        }
      },
    );

    it.each(["none", "job"] as const)(
      "gke/%s falls back the catch-all to the established default pool when a new pool owns /[slug], then restores it once established",
      (mode) => {
        const poolAssignments = {
          "/about": "web",
          "/api/report": "api",
          "/[slug]": "api",
        };
        // Pre-cutover: api is not established yet.
        const before = renderLegacyChart({
          provider: "gke",
          mode,
          poolNames: ["web", "api"],
          poolAssignments,
          activeBuildId: mode === "job" ? "new" : "old",
          previousBuildId: "old",
          activeDefaultPool: "web",
          previousDefaultPool: "web",
          establishedPools: ["web"],
        });
        expect(before.rules.some((r) => r.backend === "site-api")).toBe(false);
        expect(before.rules.at(-1)).toEqual({ pathPrefix: "/", backend: "site-web" });
        expect(before.services.get("site-web")).toEqual({ component: "web", version: "old" });

        // Post-cutover / next deploy: api is now established.
        const after = renderLegacyChart({
          provider: "gke",
          mode,
          poolNames: ["web", "api"],
          poolAssignments,
          activeBuildId: "new",
          previousBuildId: "new",
          activeDefaultPool: "web",
          previousDefaultPool: "web",
          establishedPools: ["web", "api"],
        });
        expect(after.rules).toContainEqual({ pathPrefix: "/api", backend: "site-api" });
        expect(after.rules).toContainEqual({ headerPool: "api", backend: "site-api" });
        expect(after.rules.at(-1)).toEqual({ pathPrefix: "/", backend: "site-api" });
      },
    );

    it.each(["none", "job"] as const)(
      "R1 partial rename (A {web,api} default web -> B {app,api} catch-all app) under %s falls back catch-all to rendered site-api, never pruned site-web",
      (mode) => {
        const { rules, services } = renderLegacyChart({
          provider: "gke",
          mode,
          poolNames: ["app", "api"],
          poolAssignments: {
            "/api/report": "api",
            "/dashboard/page": "app",
            "/[slug]": "app",
          },
          activeBuildId: mode === "job" ? "new" : "old",
          previousBuildId: "old",
          activeDefaultPool: "web",
          previousDefaultPool: "web",
          establishedPools: ["web", "api"],
        });

        const readyPods = [
          { component: "web", version: "old" },
          { component: "api", version: "old" },
          { component: "app", version: "new" },
          { component: "api", version: "new" },
        ];
        // site-web is NOT rendered by chart B!
        expect(services.has("site-web")).toBe(false);
        // Catch-all picks site-api (both established AND rendered by chart B) — zero 503s AND no dangling ref!
        expect(rules.some((r) => r.backend === "site-web")).toBe(false);
        expect(rules.some((r) => r.backend === "site-app")).toBe(false);
        expect(rules.at(-1)).toEqual({ pathPrefix: "/", backend: "site-api" });
        for (const rule of rules) {
          expect(services.has(rule.backend)).toBe(true);
          expect(readyPods).toContainEqual(services.get(rule.backend));
        }
      },
    );

    it.each(["none", "job"] as const)(
      "R1 disjoint rename on GitOps (A {oldpool} -> B {newpool}) under %s falls back catch-all to rendered site-newpool instead of pruned site-oldpool",
      (mode) => {
        const { rules, services } = renderLegacyChart({
          provider: "gke",
          mode,
          poolNames: ["newpool"],
          poolAssignments: { "/app/page": "newpool", "/[slug]": "newpool" },
          activeBuildId: mode === "job" ? "new" : "old",
          previousBuildId: "old",
          activeDefaultPool: "oldpool",
          previousDefaultPool: "oldpool",
          establishedPools: ["oldpool"],
          // GitOps emit never sets retainedFallbackPool.
          retainedFallbackPool: "",
        });

        // site-oldpool is NOT rendered by chart B; catch-all stays on site-newpool (rendered by B)
        // so E1 self-heals instead of stranding `/` on a pruned Service until the next build.
        expect(services.has("site-oldpool")).toBe(false);
        expect(services.has("site-newpool")).toBe(true);
        expect(rules).toEqual([{ pathPrefix: "/", backend: "site-newpool" }]);
      },
    );

    it.each(["none", "job"] as const)(
      "gke/%s keeps established pool rules when removing a pool",
      (mode) => {
        const { rules, services } = renderLegacyChart({
          provider: "gke",
          mode,
          poolNames: ["web"],
          poolAssignments: { "/about": "web", "/[slug]": "web" },
          activeBuildId: mode === "job" ? "new" : "old",
          previousBuildId: "old",
          activeDefaultPool: "web",
          previousDefaultPool: "web",
          establishedPools: ["web", "api"],
        });
        expect(rules).toContainEqual({ pathPrefix: "/about", backend: "site-web" });
        expect(rules).toContainEqual({ headerPool: "web", backend: "site-web" });
        expect(rules.at(-1)).toEqual({ pathPrefix: "/", backend: "site-web" });
        expect(services.get("site-web")).toEqual({ component: "web", version: "old" });
      },
    );

    it.each([
      {
        label: "a pool that is not established (GitOps override reopening R1)",
        establishedPools: [] as string[],
        retainedFallbackPool: "ghost",
      },
      {
        label: "a multi-line value (YAML injection)",
        establishedPools: ["oldpool"],
        retainedFallbackPool: "oldpool\n  extra: injected",
      },
    ])("the chart refuses retainedFallbackPool set to $label", (bad) => {
      expect(() =>
        renderLegacyChart({
          provider: "gke",
          mode: "none",
          poolNames: ["newpool"],
          poolAssignments: { "/app/page": "newpool", "/[slug]": "newpool" },
          activeBuildId: "old",
          previousBuildId: "old",
          activeDefaultPool: "oldpool",
          previousDefaultPool: "oldpool",
          establishedPools: bad.establishedPools,
          retainedFallbackPool: bad.retainedFallbackPool,
        }),
      ).toThrow(/retainedFallbackPool/);
    });

    it("CLI deploy disjoint rename (oldpool -> newpool) uses explicit retainedFallbackPool, renders oldpool-prev-service, and stays available through E1, failed E1, and rollback", async () => {
      const { rules, services } = renderLegacyChart({
        provider: "gke",
        mode: "none",
        poolNames: ["newpool"],
        poolAssignments: { "/app/page": "newpool", "/[slug]": "newpool" },
        activeBuildId: "old",
        previousBuildId: "old",
        activeDefaultPool: "oldpool",
        previousDefaultPool: "oldpool",
        establishedPools: ["oldpool"],
        retainedFallbackPool: "oldpool",
        cliRetainedPrevServices: [{ poolName: "oldpool", buildId: "old" }],
      });

      // CLI deploy explicitly retained site-oldpool (via retainRemovedPoolResources) and rendered
      // site-oldpool-old (`oldpool-prev-service.yaml`) into the chart.
      expect(rules).toEqual([{ pathPrefix: "/", backend: "site-oldpool" }]);
      expect(services.get("site-newpool")).toEqual({ component: "newpool", version: "old" });
      expect(services.get("site-oldpool-old")).toEqual({ component: "oldpool", version: "old" });

      // Simulate cluster selectors: site-oldpool (retained) + site-newpool (newly created).
      const selectors = new Map<string, Record<string, string>>([
        [
          "site-oldpool",
          {
            "app.kubernetes.io/name": "site",
            "app.kubernetes.io/component": "oldpool",
            "app.kubernetes.io/version": "old",
          },
        ],
        [
          "site-newpool",
          {
            "app.kubernetes.io/name": "site",
            "app.kubernetes.io/component": "newpool",
            "app.kubernetes.io/version": "old",
          },
        ],
      ]);
      let failOldpoolPatch = false;
      vi.mocked(execCapture).mockImplementation(async (_command, args) => {
        const service = args[2]!;
        if (args[0] === "get" && args[1] === "service") {
          const current = selectors.get(service);
          if (!current) return { exitCode: 0, stdout: "", stderr: "" };
          return {
            exitCode: 0,
            stderr: "",
            stdout:
              args.includes("-o") && args[args.indexOf("-o") + 1] === "name"
                ? `service/${service}`
                : JSON.stringify({ spec: { selector: current } }),
          };
        }
        expect(args.slice(0, 2)).toEqual(["patch", "service"]);
        const patch = JSON.parse(args[args.indexOf("-p") + 1]!) as {
          op: string;
          value: Record<string, string>;
        }[];
        expect(patch[0]!.value).toEqual(selectors.get(service));
        if (failOldpoolPatch && service === "site-oldpool") {
          return { exitCode: 1, stdout: "", stderr: "injected patch failure" };
        }
        selectors.set(service, patch[1]!.value);
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      const restoreEdge = vi.fn(async () => ({ attempted: true, restored: true, error: "" }));
      const promote = () =>
        switchTrafficToNewBuild({
          releaseName: "site",
          namespace: "apps",
          safeBuildId: "new",
          expectedCurrentBuildId: "old",
          pools: ["newpool"],
          previousPools: ["oldpool"],
          hasPortableOrigin: false,
          defaultPool: "newpool",
          deps: { restoreEdgeToPreviousBuild: restoreEdge, edgeStatusLines: () => [] },
          restoreWarmedHpas: async () => {},
        });

      // Failed promotion restores site-newpool and leaves site-oldpool on oldpool/old.
      failOldpoolPatch = true;
      await expect(promote()).rejects.toBeInstanceOf(CutoverExitError);
      expect(selectors.get("site-oldpool")).toMatchObject({
        "app.kubernetes.io/component": "oldpool",
        "app.kubernetes.io/version": "old",
      });
      expect(selectors.get("site-newpool")).toMatchObject({
        "app.kubernetes.io/component": "newpool",
        "app.kubernetes.io/version": "old",
      });

      // Successful promotion flips BOTH site-newpool and retained site-oldpool to newpool/new,
      // so scaling down oldpool-old in E5 never 503s the pre-refresh catch-all.
      failOldpoolPatch = false;
      await promote();
      expect(selectors.get("site-newpool")).toMatchObject({
        "app.kubernetes.io/component": "newpool",
        "app.kubernetes.io/version": "new",
      });
      expect(selectors.get("site-oldpool")).toMatchObject({
        "app.kubernetes.io/component": "newpool",
        "app.kubernetes.io/version": "new",
      });

      // Rollback restores both Services to oldpool/old cleanly.
      const state = {
        buildId: "new",
        previousBuildId: "old",
        poolTopologies: { old: ["oldpool"], new: ["newpool"] },
      };
      const revert = await snapshotRevertSelectors({
        releaseName: "site",
        namespace: "apps",
        poolNames: ["oldpool"],
        currentPoolNames: ["newpool"],
        previousBuildId: "old",
        state,
      });
      await flipSelectorsToPreviousBuild({
        releaseName: "site",
        namespace: "apps",
        currentBuildId: "new",
        previousBuildId: "old",
        safePreviousBuild: "old",
        plan: revert,
        state,
        registry: undefined,
      });
      expect(selectors.get("site-oldpool")).toMatchObject({
        "app.kubernetes.io/component": "oldpool",
        "app.kubernetes.io/version": "old",
      });
      expect(selectors.get("site-newpool")).toMatchObject({
        "app.kubernetes.io/component": "oldpool",
        "app.kubernetes.io/version": "old",
      });
    });

    it("handles boolean/numeric pool names, empty establishedPools, and >63-char fallback truncation", () => {
      // Boolean/numeric pool names (N61): --set-json keeps string types so `has` matches.
      const boolRender = renderLegacyChart({
        provider: "gke",
        mode: "none",
        poolNames: ["true", "123"],
        poolAssignments: { "/a": "true", "/b": "123", "/[slug]": "123" },
        activeBuildId: "old",
        activeDefaultPool: "true",
        establishedPools: ["true"],
      });
      expect(boolRender.rules).toContainEqual({ pathPrefix: "/a", backend: "site-true" });
      expect(boolRender.rules).toContainEqual({ headerPool: "true", backend: "site-true" });
      expect(boolRender.rules.some((r) => r.backend === "site-123")).toBe(false);
      expect(boolRender.rules.at(-1)).toEqual({ pathPrefix: "/", backend: "site-true" });

      // Unknown predecessor topology (`establishedPools: []`): omits all per-pool rules and
      // falls back catch-all to a rendered Service (never an unrendered pool).
      const emptyRender = renderLegacyChart({
        provider: "gke",
        mode: "job",
        poolNames: ["web", "api"],
        poolAssignments: { "/api/x": "api", "/about": "web", "/[slug]": "api" },
        previousBuildId: "old",
        previousDefaultPool: "web",
        establishedPools: [],
      });
      expect(emptyRender.rules).toEqual([{ pathPrefix: "/", backend: "site-web" }]);

      // Unknown predecessor with unrendered previousDefaultPool falls back to catchAllPool (`site-api`).
      const emptyUnrenderedDefault = renderLegacyChart({
        provider: "gke",
        mode: "job",
        poolNames: ["web", "api"],
        poolAssignments: { "/api/x": "api", "/about": "web", "/[slug]": "api" },
        previousBuildId: "old",
        previousDefaultPool: "oldpool",
        establishedPools: [],
      });
      expect(emptyUnrenderedDefault.rules).toEqual([{ pathPrefix: "/", backend: "site-api" }]);

      // Long release + fallback pool (> 63 chars): matches sanitizeK8sName truncation.
      const longRelease = "a".repeat(38);
      const longFallback = "p".repeat(24) + "-" + "q".repeat(10);
      const longRender = renderLegacyChart({
        provider: "gke",
        mode: "none",
        releaseName: longRelease,
        poolNames: ["api"],
        poolAssignments: { "/api/x": "api", "/[slug]": "api" },
        activeBuildId: "old",
        activeDefaultPool: longFallback,
        establishedPools: [longFallback],
        retainedFallbackPool: longFallback,
      });
      expect(longRender.rules.at(-1)).toEqual({
        pathPrefix: "/",
        backend: sanitizeK8sName(`${longRelease}-${longFallback}`),
      });
    });
  },
);
