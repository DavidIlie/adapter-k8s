// tests/config.test.ts
import { describe, it, expect, vi } from "vitest";
import {
  validateConfig,
  applyDefaults,
  multiPoolCpuBudgetWarning,
  resolvePoolsConfig,
  SINGLE_POOL_NAME,
} from "../src/config.js";
import { parseCpuQuantityMillicores } from "../src/emit/templates/utils.js";
import { classifyIntoPools } from "../src/classify.js";
import { generateHelmChart } from "../src/emit/helm.js";
import type { K8sAdapterConfig, PoolDefinition, RoutingManifest } from "../src/types.js";

describe("validateConfig", () => {
  it.each([null, true, [], "yes"])("rejects malformed experimental config %j", (experimental) => {
    expect(() => validateConfig({ experimental })).toThrow(/experimental must be an object/);
  });

  it.each(["true", 1, null])("rejects a non-boolean experimental.goRoutes %j", (goRoutes) => {
    expect(() => validateConfig({ experimental: { goRoutes } })).toThrow(
      /experimental\.goRoutes must be a boolean/,
    );
  });

  it("rejects an unknown experimental flag instead of ignoring it", () => {
    expect(() => validateConfig({ experimental: { goRoute: true } })).toThrow(
      /experimental\.goRoute is not a supported option\. Supported: goRoutes\./,
    );
  });

  it.each([
    null,
    true,
    [],
    {},
    { enabled: "yes" },
    { enabled: true, gracePeriodSeconds: 0 },
    { enabled: true, gracePeriodSeconds: 3601 },
    { enabled: true, gracePeriodSeconds: 1.5 },
  ])("rejects malformed retention config %j", (retention) => {
    expect(() => validateConfig({ retention })).toThrow(/retention requires/);
  });

  it.each([null, true, [], {}, { enabled: "yes" }])(
    "rejects malformed compression config %j",
    (compression) => {
      expect(() => validateConfig({ compression })).toThrow(
        /compression must be an object with a boolean enabled field/,
      );
    },
  );

  it("validates compression.resources and rejects unknown keys or invalid quantities", () => {
    const base = {
      pools: { web: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api" as const,
            className: "gke",
            hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
          },
        },
      },
    };
    expect(() =>
      validateConfig({
        ...base,
        compression: {
          resources: { cpu: "50m", memory: "64Mi", cpuLimit: "250m", memoryLimit: "128Mi" },
        },
      }),
    ).not.toThrow();
    expect(() =>
      validateConfig({
        ...base,
        compression: { enabled: true, resources: { cpu: "50m", cpuLimit: false } },
      }),
    ).not.toThrow();
    expect(() =>
      validateConfig({
        ...base,
        compression: { enabled: true, resources: { memoryLimit: false as any } },
      }),
    ).toThrow(/compression\.resources\.memoryLimit cannot be false/);
    expect(() =>
      validateConfig({
        ...base,
        compression: { enabled: true, resources: { cpu: '50m"\n  injected: true' } },
      }),
    ).toThrow(/Invalid Kubernetes quantity/);
    expect(() =>
      validateConfig({
        ...base,
        compression: { enabled: true, bogus: 1 } as any,
      }),
    ).toThrow(/compression\.bogus is not a supported option/);
    // S2: reject effective request > limit (both explicit pairs and partial overrides against defaults).
    expect(() =>
      validateConfig({
        ...base,
        compression: { enabled: true, resources: { cpu: "2" } },
      }),
    ).toThrow(
      /compression\.resources\.cpu \("2"\) exceeds compression\.resources\.cpuLimit \("1"\)/,
    );
    expect(() =>
      validateConfig({
        ...base,
        compression: { enabled: true, resources: { cpu: "300m", cpuLimit: "200m" } },
      }),
    ).toThrow(
      /compression\.resources\.cpu \("300m"\) exceeds compression\.resources\.cpuLimit \("200m"\)/,
    );
    expect(() =>
      validateConfig({
        ...base,
        compression: { enabled: true, resources: { memory: "256Mi" } },
      }),
    ).toThrow(
      /compression\.resources\.memory \("256Mi"\) exceeds compression\.resources\.memoryLimit \("128Mi"\)/,
    );
    expect(() =>
      validateConfig({
        ...base,
        compression: { enabled: true, resources: { memory: "256Mi", memoryLimit: "192Mi" } },
      }),
    ).toThrow(
      /compression\.resources\.memory \("256Mi"\) exceeds compression\.resources\.memoryLimit \("192Mi"\)/,
    );
    // cpuLimit: false permits any CPU request.
    expect(() =>
      validateConfig({
        ...base,
        compression: { enabled: true, resources: { cpu: "2", cpuLimit: false } },
      }),
    ).not.toThrow();
  });

  it("throws error if pools is missing", () => {
    const config = { provider: { gke: {} } } as any;
    expect(() => validateConfig(config)).toThrow(/pools is required/);
  });

  it("throws error if pools is empty", () => {
    const config = { pools: {}, provider: { gke: {} } } as any;
    expect(() => validateConfig(config)).toThrow(/at least one pool must be defined/);
  });

  it("throws error if provider is missing", () => {
    const config = { pools: { ssr: { routes: ["appPages"] } } } as any;
    expect(() => validateConfig(config)).toThrow(/target is required/);
  });

  it("throws error if a pool has no routes", () => {
    const config: K8sAdapterConfig = {
      pools: { ssr: { routes: [] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke-l7-global-external-managed",
            hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
          },
        },
      },
    };
    expect(() => validateConfig(config)).toThrow(/pool "ssr" must have at least one route/);
  });

  it.each([0, -1, 1.5, 86_401, Number.NaN])(
    "rejects invalid pool response-head timeout %s",
    (timeout) => {
      const config = {
        pools: { ssr: { routes: ["appPages"], timeout } },
        provider: {
          gke: {
            gateway: {
              type: "gateway-api",
              className: "gke",
              hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
            },
          },
        },
      } as K8sAdapterConfig;
      expect(() => validateConfig(config)).toThrow(/timeout must be an integer from 1 to 86400/);
    },
  );

  it("throws error if hosts is missing or empty", () => {
    const config = {
      pools: { ssr: { routes: ["appPages"] } },
      provider: { gke: { gateway: { hosts: [] } } },
    } as any;
    expect(() => validateConfig(config)).toThrow(/at least one host/);
  });

  it("rejects a hostname that would break out of the quoted YAML scalar", () => {
    // The hostname is interpolated into gateway.ts as "- "<hostname>"" — a quote+newline
    // injects arbitrary chart YAML. validateConfig must reject it at the boundary.
    const makeConfig = (hostname: string): K8sAdapterConfig =>
      ({
        pools: { ssr: { routes: ["appPages"] } },
        provider: {
          gke: {
            gateway: {
              type: "gateway-api",
              className: "gke",
              hosts: [{ hostname, tls: { enabled: true } }],
            },
          },
        },
      }) as K8sAdapterConfig;

    expect(() => validateConfig(makeConfig('app.example.com"\nmalicious: true'))).toThrow(
      /Invalid hostname/,
    );
    expect(() => validateConfig(makeConfig("app.example.com;rm -rf /"))).toThrow(
      /Invalid hostname/,
    );
    expect(() => validateConfig(makeConfig("UPPER.example.com"))).toThrow(/Invalid hostname/);
    expect(() => validateConfig(makeConfig("app.example.com"))).not.toThrow();
    expect(() => validateConfig(makeConfig("localhost"))).not.toThrow();
  });

  it("allows wildcard hostnames (Certificate Manager supports them)", () => {
    const config: K8sAdapterConfig = {
      pools: { ssr: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke-l7-global-external-managed",
            hosts: [{ hostname: "*.example.com", tls: { enabled: true, managedCert: true } }],
          },
        },
      },
    };
    expect(() => validateConfig(config)).not.toThrow();
  });

  it("passes for a valid config with multiple hosts", () => {
    const config: K8sAdapterConfig = {
      pools: { ssr: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke-l7-global-external-managed",
            hosts: [
              { hostname: "app.example.com", tls: { enabled: true, managedCert: true } },
              { hostname: "api.example.com", tls: { enabled: true, managedCert: true } },
            ],
          },
        },
      },
    };
    expect(() => validateConfig(config)).not.toThrow();
  });

  it.each([
    ["image optimizer", { imageOptimizer: { enabled: true, mode: "sidecar" } }],
    ["skew protection", { skewProtection: { enabled: true, duration: "5m" } }],
    ["Wasm routing", { routeExtension: { mode: "wasm" } }],
  ])("rejects the removed %s placeholder", (_name, extra) => {
    const config = {
      pools: { ssr: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
      ...extra,
    } as unknown as K8sAdapterConfig;

    expect(() => validateConfig(config)).toThrow(/not a supported adapter config option/i);
  });

  it("caps the pool count at 15 (HTTPRoute 16-rule budget)", () => {
    // Gateway API caps an HTTPRoute at 16 rules; the generated route reserves one
    // header rule per pool plus the catch-all. 16 pools can't be routed at all.
    const pools = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [`pool-${i}`, { routes: ["appPages"] }]),
    );
    const config: K8sAdapterConfig = {
      pools,
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
    };
    expect(() => validateConfig(config)).toThrow(/16 pools.*maximum is 15|maximum is 15/);
    expect(() => validateConfig(config)).toThrow(/16 rules/);

    // 15 pools is the (degenerate but valid) ceiling.
    const atCap: K8sAdapterConfig = {
      ...config,
      pools: Object.fromEntries(
        Array.from({ length: 15 }, (_, i) => [`pool-${i}`, { routes: ["appPages"] }]),
      ),
    };
    expect(() => validateConfig(atCap)).not.toThrow();
  });

  it("caps pool-name length at 40 chars (K8s 63-char resource-name budget)", () => {
    const makeConfig = (name: string): K8sAdapterConfig => ({
      pools: { [name]: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
    });
    expect(() => validateConfig(makeConfig("a".repeat(41)))).toThrow(/too long.*max 40/);
    expect(() => validateConfig(makeConfig("a".repeat(40)))).not.toThrow();
  });

  it("reserves the pool name 'routing-service' for the routing tier", () => {
    // The chart renders the routing tier's Service as `${release}-routing-service` —
    // exactly the active-Service name a pool called "routing-service" would get: two
    // same-named Services in one chart. Mirrors the deploy-time reservation
    // (assertSafePoolName in cli/deploy.ts).
    const config: K8sAdapterConfig = {
      pools: { "routing-service": { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
    };
    expect(() => validateConfig(config)).toThrow(/reserved for the routing tier/);
  });

  it("reserves the pool name 'origin' for the portable entrypoint", () => {
    const config: K8sAdapterConfig = {
      pools: { origin: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: false } }],
          },
        },
      },
    };
    expect(() => validateConfig(config)).toThrow(/reserved for the portable entrypoint/);
  });

  it("requires defaultPool to name a configured pool", () => {
    const config: K8sAdapterConfig = {
      pools: { web: { routes: ["appPages"] } },
      defaultPool: "missing",
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: false } }],
          },
        },
      },
    };
    expect(() => validateConfig(config)).toThrow(/defaultPool.*configured pool/);
  });

  it("enforces the combined release+pool budget when the release name is known", () => {
    // sanitizeK8sName truncates `${release}-${pool}-${buildId}` to 63 (59 for the
    // -hpa/-hcp variants): at least 8 build-id chars must survive, i.e.
    // release + 1 + pool + 1 + 8 <= 59. Two individually-valid 40-char names
    // together truncate the build id away ENTIRELY — guaranteed blue/green collision.
    const makeConfig = (name: string): K8sAdapterConfig => ({
      pools: { [name]: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
    });

    // 40 + 1 + 40 + 1 = 82 — no build-id chars survive.
    expect(() => validateConfig(makeConfig("p".repeat(40)), "r".repeat(40))).toThrow(
      /leave too little room for the build id/,
    );
    // The error states the arithmetic.
    expect(() => validateConfig(makeConfig("p".repeat(40)), "r".repeat(40))).toThrow(
      /40 \+ 1 \+ 40 \+ 1 = 82/,
    );
    // Exactly at the boundary: 40 + 1 + 9 + 1 + 8 = 59 — allowed.
    expect(() => validateConfig(makeConfig("p".repeat(9)), "r".repeat(40))).not.toThrow();
    // One char over the boundary — rejected.
    expect(() => validateConfig(makeConfig("p".repeat(10)), "r".repeat(40))).toThrow(
      /leave too little room for the build id/,
    );
    // Normal-length combinations pass.
    expect(() => validateConfig(makeConfig("ssr"), "my-app")).not.toThrow();
    // Without a release name (not derivable yet) only the per-field caps apply.
    expect(() => validateConfig(makeConfig("p".repeat(40)))).not.toThrow();
  });
});

describe("cache config", () => {
  const withCache = (cache: K8sAdapterConfig["cache"]): K8sAdapterConfig =>
    ({
      pools: { ssr: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
      cache,
    }) as K8sAdapterConfig;

  it("accepts cache.enabled with managed provisioning (no url)", () => {
    expect(() => validateConfig(withCache({ enabled: true }))).not.toThrow();
  });

  it("accepts a valid BYO redis:// or rediss:// url", () => {
    expect(() =>
      validateConfig(withCache({ enabled: true, url: "redis://cache:6379" })),
    ).not.toThrow();
    expect(() =>
      validateConfig(withCache({ enabled: true, url: "rediss://cache:6380" })),
    ).not.toThrow();
  });

  it("rejects a non-redis cache.url", () => {
    expect(() => validateConfig(withCache({ enabled: true, url: "http://cache:6379" }))).toThrow(
      /redis:\/\//,
    );
  });

  it.each([0, 301, 1.5])("rejects invalid managed cache size %s", (sizeGb) => {
    expect(() => validateConfig(withCache({ enabled: true, memorystore: { sizeGb } }))).toThrow(
      /sizeGb must be an integer from 1 to 300/,
    );
  });

  it("rejects invalid managed cache region, tier, and auth values", () => {
    expect(() =>
      validateConfig(withCache({ enabled: true, memorystore: { region: "BAD region" } })),
    ).toThrow(/Invalid region/);
    expect(() =>
      validateConfig(withCache({ enabled: true, memorystore: { tier: "PREMIUM" as never } })),
    ).toThrow(/tier must be/);
    expect(() =>
      validateConfig(withCache({ enabled: true, memorystore: { auth: "yes" as never } })),
    ).toThrow(/auth must be a boolean/);
  });

  it("does not guess whether evaluated cache credentials came from literals or the environment", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const previousAuth = process.env.VALKEY_AUTH;
    const previousUrl = process.env.VALKEY_URL;
    try {
      process.env.VALKEY_AUTH = "from-env";
      process.env.VALKEY_URL = "redis://:from-env@cache:6379";
      validateConfig(
        withCache({
          enabled: true,
          password: process.env.VALKEY_AUTH,
          url: process.env.VALKEY_URL,
        }),
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      if (previousAuth === undefined) delete process.env.VALKEY_AUTH;
      else process.env.VALKEY_AUTH = previousAuth;
      if (previousUrl === undefined) delete process.env.VALKEY_URL;
      else process.env.VALKEY_URL = previousUrl;
    }
  });
});

describe("applyDefaults", () => {
  it("applies default containerStrategy and provider settings", () => {
    const config: K8sAdapterConfig = {
      pools: { ssr: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
    };
    const result = applyDefaults(config);
    expect(result.containerStrategy).toBe("traced-assets");
    expect(result.provider.gke.cdn?.enabled).toBe(false);
    expect(result.cache?.enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// N60 (SECURITY) — resource/scaling validation. Nothing under `pools.*.resources`,
// `pools.*.scaling`, `routingService.resources` or `routingService.scaling` was validated:
// not here, not in the templates. VERIFIED by rendering — a memoryLimit of
// `512Mi"\n      hostNetwork: true\n      …` produced VALID YAML with `hostNetwork: true`
// on the pod, which per N19 (network-policy.ts) voids BOTH NetworkPolicy postures.
// ---------------------------------------------------------------------------
describe("N60: resource and scaling validation", () => {
  const withPool = (pool: Record<string, unknown>): K8sAdapterConfig =>
    ({
      pools: { ssr: { routes: ["appPages"], ...pool } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
    }) as K8sAdapterConfig;

  const withRoutingService = (routingService: Record<string, unknown>): K8sAdapterConfig =>
    ({ ...withPool({}), routingService }) as K8sAdapterConfig;

  const POD_SPEC_INJECTION =
    '512Mi"\n      hostNetwork: true\n      shareProcessNamespace: true\n      _pad: "';

  it("rejects the verified pod-spec injection payload in every pool resource field", () => {
    for (const field of ["cpu", "memory", "cpuLimit", "memoryLimit"]) {
      expect(() =>
        validateConfig(withPool({ resources: { [field]: POD_SPEC_INJECTION } })),
      ).toThrow(/Invalid Kubernetes quantity/);
      expect(() =>
        validateConfig(withPool({ resources: { [field]: POD_SPEC_INJECTION } })),
      ).toThrow(new RegExp(`pool "ssr"\\.resources\\.${field}`));
    }
  });

  it("rejects the UNQUOTED routing-tier sink payload (needed no quote-escaping at all)", () => {
    expect(() =>
      validateConfig(
        withRoutingService({ resources: { cpu: "250m\n              INJECTED: yes" } }),
      ),
    ).toThrow(/routingService\.resources\.cpu/);
    for (const field of ["memory", "cpuLimit", "memoryLimit"]) {
      expect(() =>
        validateConfig(withRoutingService({ resources: { [field]: POD_SPEC_INJECTION } })),
      ).toThrow(/Invalid Kubernetes quantity/);
    }
  });

  it("accepts the quantity forms an operator actually writes", () => {
    expect(() =>
      validateConfig(
        withPool({
          resources: { cpu: "250m", memory: "512Mi", cpuLimit: "2", memoryLimit: "1Gi" },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateConfig(withRoutingService({ resources: { cpu: "1.5", memory: "2Gi" } })),
    ).not.toThrow();
  });

  it("requires integer scaling values (the HPA sink is a bare YAML scalar)", () => {
    expect(() =>
      validateConfig(withPool({ scaling: { min: "1\n  INJECTED: yes", max: 3, targetCPU: 80 } })),
    ).toThrow(/pool "ssr"\.scaling\.min/);
    expect(() =>
      validateConfig(withPool({ scaling: { min: 1.5, max: 3, targetCPU: 80 } })),
    ).toThrow(/scaling\.min/);
    expect(() => validateConfig(withPool({ scaling: { min: 1, max: 3, targetCPU: 0 } }))).toThrow(
      /scaling\.targetCPU/,
    );
    // >100 is VALID: averageUtilization is a percentage of REQUESTED cpu, so a pool that
    // requests 250m and runs happily at 500m targets 200. The old cap rejected working configs.
    expect(() =>
      validateConfig(withRoutingService({ scaling: { min: 2, max: 10, targetCPU: 150 } })),
    ).not.toThrow();
    expect(() =>
      validateConfig(withRoutingService({ scaling: { min: 2, max: 10, targetCPU: 10_001 } })),
    ).toThrow(/routingService\.scaling\.targetCPU/);
    expect(() =>
      validateConfig(withPool({ scaling: { min: 2, max: 10, targetCPU: 70 } })),
    ).not.toThrow();
  });

  it("rejects scaling.min > scaling.max (the API server would reject the HPA)", () => {
    expect(() => validateConfig(withPool({ scaling: { min: 5, max: 2, targetCPU: 80 } }))).toThrow(
      /scaling\.min \(5\) is greater than pool "ssr"\.scaling\.max \(2\)/,
    );
    expect(() =>
      validateConfig(withRoutingService({ scaling: { min: 9, max: 3, targetCPU: 70 } })),
    ).toThrow(/routingService\.scaling\.min \(9\) is greater than/);
  });
});

// ---------------------------------------------------------------------------
// N61 — pool-name charset.
// ---------------------------------------------------------------------------
describe("N61: pool-name charset", () => {
  const withName = (name: string): K8sAdapterConfig =>
    ({
      pools: { [name]: { routes: ["appPages"] } },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
    }) as K8sAdapterConfig;

  it("rejects a leading or trailing hyphen (invalid K8s label value)", () => {
    // The old /^[a-z0-9-]+$/ accepted both.
    expect(() => validateConfig(withName("-api"))).toThrow(/Invalid pool name/);
    expect(() => validateConfig(withName("api-"))).toThrow(/Invalid pool name/);
  });

  it("still accepts YAML-boolean-looking names — the TEMPLATES quote them (N61)", () => {
    // Tightening the charset to exclude "on"/"no"/"true" would break real configs for no
    // reason; the fix is that every interpolation of a pool name is now quoted, which is
    // what the apiserver decode path actually requires.
    for (const n of ["on", "no", "y", "off", "true"]) {
      expect(() => validateConfig(withName(n))).not.toThrow();
    }
  });

  it("keeps the informative 40-char budget message ahead of the charset check", () => {
    expect(() => validateConfig(withName("a".repeat(41)))).toThrow(/too long.*max 40/);
  });
});

// ---------------------------------------------------------------------------
// GitOps PR1 — static NetworkPolicy CIDRs for `emit` (no cluster to discover from).
// ---------------------------------------------------------------------------
describe("imagePullSecrets config surface", () => {
  const withPullSecrets = (imagePullSecrets: unknown): K8sAdapterConfig =>
    ({
      pools: { ssr: { routes: ["appPages"] } },
      imagePullSecrets,
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
    }) as K8sAdapterConfig;

  it("accepts well-formed Secret names, and an absent key", () => {
    expect(() => validateConfig(withPullSecrets(["docker-regcred"]))).not.toThrow();
    expect(() => validateConfig(withPullSecrets(["a", "gh-cred-2", "reg.cred"]))).not.toThrow();
    expect(() => validateConfig(withPullSecrets(undefined))).not.toThrow();
    expect(() => validateConfig(withPullSecrets([]))).not.toThrow();
  });

  it("rejects a non-array value", () => {
    expect(() => validateConfig(withPullSecrets("docker-regcred"))).toThrow(
      /imagePullSecrets must be an array/,
    );
  });

  it("rejects names outside the K8s Secret-name charset — these land in every rendered pod spec", () => {
    // Uppercase, underscore, empty/invalid subdomain labels, edge hyphens, overlong labels, and
    // a YAML-breakout payload all refuse. Dots are valid separators in Secret names.
    for (const bad of [
      "Docker-Regcred",
      "reg_cred",
      "-regcred",
      "regcred-",
      "reg..cred",
      "reg.-cred",
      `${"a".repeat(64)}.cred`,
      'regcred"\n      hostNetwork: true',
      "",
      42,
    ]) {
      expect(() => validateConfig(withPullSecrets([bad]))).toThrow(/Invalid Secret name/);
    }
  });
});

describe("networkPolicy CIDR config surface", () => {
  const withNetworkPolicy = (networkPolicy: unknown): K8sAdapterConfig =>
    ({
      pools: { ssr: { routes: ["appPages"] } },
      networkPolicy,
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
    }) as K8sAdapterConfig;

  it("accepts well-formed pod and node CIDR lists", () => {
    expect(() =>
      validateConfig(
        withNetworkPolicy({ podCidrs: ["10.8.0.0/14"], nodeCidrs: ["10.0.0.0/16", "fd00::/64"] }),
      ),
    ).not.toThrow();
  });

  it("accepts either key alone, and an absent block", () => {
    expect(() => validateConfig(withNetworkPolicy({ nodeCidrs: ["10.0.0.0/16"] }))).not.toThrow();
    expect(() => validateConfig(withNetworkPolicy(undefined))).not.toThrow();
  });

  it("rejects a non-object block", () => {
    expect(() => validateConfig(withNetworkPolicy(["10.0.0.0/16"]))).toThrow(
      /networkPolicy must be an object/,
    );
  });

  it("rejects malformed CIDRs with the offending value named — these reach the rendered values verbatim", () => {
    expect(() => validateConfig(withNetworkPolicy({ nodeCidrs: ["10.0.0.0"] }))).toThrow(
      /networkPolicy\.nodeCidrs contains invalid CIDR\(s\): "10\.0\.0\.0"/,
    );
    expect(() =>
      validateConfig(withNetworkPolicy({ podCidrs: ['10.0.0.0/16",\n  injected: true'] })),
    ).toThrow(/networkPolicy\.podCidrs contains invalid CIDR/);
    expect(() => validateConfig(withNetworkPolicy({ podCidrs: [42] }))).toThrow(
      /networkPolicy\.podCidrs contains invalid CIDR/,
    );
    expect(() => validateConfig(withNetworkPolicy({ podCidrs: ["999.0.0.1/24"] }))).toThrow(
      /networkPolicy\.podCidrs contains invalid CIDR/,
    );
    expect(() => validateConfig(withNetworkPolicy({ podCidrs: ["10.0.0.0/33"] }))).toThrow(
      /networkPolicy\.podCidrs contains invalid CIDR/,
    );
    expect(() => validateConfig(withNetworkPolicy({ podCidrs: ["fe80::1%eth0/64"] }))).toThrow(
      /networkPolicy\.podCidrs contains invalid CIDR/,
    );
  });

  it("rejects a non-array CIDR list", () => {
    expect(() => validateConfig(withNetworkPolicy({ nodeCidrs: "10.0.0.0/16" }))).toThrow(
      /must be an array of CIDR strings/,
    );
  });
});

describe("pools: 'single' preset and multi-pool CPU budget warning", () => {
  const gkeProvider = {
    gke: {
      gateway: {
        type: "gateway-api" as const,
        className: "gke",
        hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
      },
    },
  };

  it("expands pools: 'single' into one app pool covering all output types", () => {
    const config: K8sAdapterConfig = { pools: "single", provider: gkeProvider };
    expect(() => validateConfig(config)).not.toThrow();
    const normalized = applyDefaults(config);
    expect(normalized.pools).toEqual({
      [SINGLE_POOL_NAME]: { routes: ["appPages", "appRoutes", "pages", "pagesApi"] },
    });
    expect(resolvePoolsConfig("single")).toEqual(normalized.pools);

    const classified = classifyIntoPools(
      {
        appPages: [{ id: "p1", pathname: "/", filePath: "a", type: "APP_PAGE" } as any],
        appRoutes: [{ id: "r1", pathname: "/api/x", filePath: "b", type: "APP_ROUTE" } as any],
        pages: [],
        pagesApi: [],
        staticFiles: [],
        prerenders: [],
        middleware: undefined,
      },
      config,
    );
    expect([...classified.keys()]).toEqual([SINGLE_POOL_NAME]);
    expect(classified.get(SINGLE_POOL_NAME)!.outputs).toHaveLength(2);
  });

  it("validates defaultPool against the expanded single pool and rejects unknown string presets", () => {
    expect(() =>
      validateConfig({ pools: "single", defaultPool: "app", provider: gkeProvider }),
    ).not.toThrow();
    expect(() =>
      validateConfig({ pools: "single", defaultPool: "web", provider: gkeProvider }),
    ).toThrow(/defaultPool "web" does not name a configured pool/);
    expect(() => validateConfig({ pools: "auto" as any, provider: gkeProvider })).toThrow(
      /pools must be "single" or an object/,
    );
  });

  it("parses Kubernetes CPU quantities into millicores", () => {
    expect(parseCpuQuantityMillicores("250m")).toBe(250);
    expect(parseCpuQuantityMillicores("0.5")).toBe(500);
    expect(parseCpuQuantityMillicores("1")).toBe(1000);
    expect(parseCpuQuantityMillicores("2.5")).toBe(2500);
    expect(parseCpuQuantityMillicores("512Mi")).toBeUndefined();
  });

  it("warns when a multi-pool layout splits CPU tightly and stays silent otherwise", () => {
    // Single pool never warns, even with a small CPU request.
    expect(multiPoolCpuBudgetWarning("single")).toBeUndefined();
    expect(
      multiPoolCpuBudgetWarning({
        web: { routes: ["appPages"], resources: { cpu: "250m", cpuLimit: "400m" } },
      }),
    ).toBeUndefined();

    // Adapter's own defaults (250m request, 1 core limit) and cpuLimit: false stay silent (S1).
    expect(
      multiPoolCpuBudgetWarning({
        ssr: { routes: ["appPages"] },
        api: { routes: ["appRoutes"] },
      }),
    ).toBeUndefined();
    expect(
      multiPoolCpuBudgetWarning({
        ssr: { routes: ["appPages"], resources: { cpu: "250m", cpuLimit: "1" } },
        api: { routes: ["appRoutes"], resources: { cpu: "250m", cpuLimit: false } },
      }),
    ).toBeUndefined();

    // Tight limit (< 1000m, e.g. uk-cluster's 400m split) warns and recommends pools: "single".
    const tightLimit = multiPoolCpuBudgetWarning({
      web: { routes: ["appPages"], resources: { cpu: "500m", cpuLimit: "1" } },
      heavy: { routes: ["/api/heavy"], resources: { cpu: "250m", cpuLimit: "400m" } },
    });
    expect(tightLimit).toMatch(/Multi-pool layout \(2 pools\)/);
    expect(tightLimit).toContain('pools: "single"');
    expect(tightLimit).toContain("heavy (cpuLimit 400m)");
    expect(tightLimit).not.toContain("web (");
  });

  it("emits the multi-pool CPU warning during generateHelmChart", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const routingManifest = {
      routeGraph: { rsc: {} },
      pathnames: ["/"],
      i18n: null,
      buildId: "b1",
      basePath: "",
      middleware: null,
      poolAssignments: { "/": "web" },
      pprRoutes: {},
      nextVersion: "16.3.8",
    } as unknown as RoutingManifest;
    const pools = new Map<string, PoolDefinition>([
      [
        "web",
        {
          name: "web",
          outputs: [],
          config: { routes: ["appPages"], resources: { cpu: "250m", cpuLimit: "400m" } },
        },
      ],
      [
        "heavy",
        {
          name: "heavy",
          outputs: [],
          config: { routes: ["appRoutes"], resources: { cpu: "250m", cpuLimit: "400m" } },
        },
      ],
    ]);
    try {
      generateHelmChart({
        pools,
        buildId: "b1",
        nextVersion: "16.3.8",
        config: {
          pools: {
            web: { routes: ["appPages"], resources: { cpu: "250m", cpuLimit: "400m" } },
            heavy: { routes: ["appRoutes"], resources: { cpu: "250m", cpuLimit: "400m" } },
          },
          provider: gkeProvider,
        },
        imageRegistry: "registry.invalid/app",
        routingManifest,
        releaseName: "site",
        internalSecret: "s".repeat(64),
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Multi-pool layout (2 pools)"));
    } finally {
      warn.mockRestore();
    }
  });
});

describe("validateConfig image controls", () => {
  const withImage = (image: unknown): K8sAdapterConfig =>
    ({
      pools: { default: { routes: ["appPages"] } },
      image,
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "test.com", tls: { enabled: true } }],
          },
        },
      },
    }) as K8sAdapterConfig;

  it("accepts validated baseImage and systemPackages", () => {
    expect(() =>
      validateConfig(
        withImage({
          baseImage: `node:24-trixie-slim@sha256:${"a".repeat(64)}`,
          systemPackages: ["libssl3t64", "ca-certificates"],
          repositoryPrefix: "apps/my-blog",
          routingServiceRepository: "routing-service",
        }),
      ),
    ).not.toThrow();
  });

  it("rejects unsafe baseImage and package names", () => {
    expect(() => validateConfig(withImage(["libssl3"]))).toThrow(/image must be an object/);
    expect(() => validateConfig(withImage({ baseImage: "node:24-slim\nRUN id" }))).toThrow(
      /Invalid image reference/,
    );
    expect(() => validateConfig(withImage({ systemPackages: "libssl3" }))).toThrow(
      /image\.systemPackages must be an array/,
    );
    expect(() => validateConfig(withImage({ systemPackages: ["libssl3 && curl evil"] }))).toThrow(
      /Invalid Debian package name/,
    );
    expect(() => validateConfig(withImage({ systemPackages: ["-y"] }))).toThrow(
      /Invalid Debian package name/,
    );
    expect(() => validateConfig(withImage({ repositoryPrefix: "Bad/Prefix:tag" }))).toThrow(
      /Invalid image\.repositoryPrefix/,
    );
    expect(() => validateConfig(withImage({ routingServiceRepository: "/leading-slash" }))).toThrow(
      /Invalid image\.routingServiceRepository/,
    );
  });
});

describe("validateConfig cache.ca and cache.existingSecret", () => {
  const samplePem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  const genericWithCache = (cache: unknown): K8sAdapterConfig =>
    ({
      pools: { default: { routes: ["appPages"] } },
      cache,
      provider: {
        generic: {
          gateway: {
            type: "gateway-api",
            className: "eg",
            hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
          },
        },
      },
    }) as K8sAdapterConfig;

  const gkeWithCache = (cache: unknown): K8sAdapterConfig =>
    ({
      pools: { default: { routes: ["appPages"] } },
      cache,
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke",
            hosts: [{ hostname: "app.example.com", tls: { enabled: true } }],
          },
        },
      },
    }) as K8sAdapterConfig;

  it("accepts cache.ca as a PEM string or { file } when cache.url uses rediss://", () => {
    expect(() =>
      validateConfig(
        genericWithCache({
          enabled: true,
          url: "rediss://valkey.internal:6379",
          ca: samplePem,
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateConfig(
        genericWithCache({
          enabled: true,
          url: "rediss://valkey.internal:6379",
          ca: { file: "./certs/valkey-ca.pem" },
        }),
      ),
    ).not.toThrow();
  });

  it("rejects cache.ca without rediss:// url, with private keys, or with file paths as bare strings", () => {
    // scheme error MUST NOT echo cache.url or embedded Redis credentials.
    const syntheticPassword = "SYNTHETIC_REDIS_PASSWORD_998877";
    let schemeErr: Error | null = null;
    try {
      validateConfig(
        genericWithCache({
          enabled: true,
          url: `redis://user:${syntheticPassword}@valkey.internal:6379`,
          ca: samplePem,
        }),
      );
    } catch (err) {
      schemeErr = err as Error;
    }
    expect(schemeErr).not.toBeNull();
    expect(schemeErr!.message).toMatch(/uses redis:\/\/ instead of rediss:\/\//);
    expect(schemeErr!.message).not.toContain(syntheticPassword);
    expect(schemeErr!.message).not.toContain("valkey.internal");

    expect(() =>
      validateConfig(
        gkeWithCache({
          enabled: true,
          ca: samplePem,
        }),
      ),
    ).toThrow(/requires a bring-your-own cache\.url/);

    expect(() =>
      validateConfig(
        genericWithCache({
          enabled: true,
          url: "rediss://valkey.internal:6379",
          ca: "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----",
        }),
      ),
    ).toThrow(/PRIVATE KEY/);

    expect(() =>
      validateConfig(
        genericWithCache({
          enabled: true,
          url: "rediss://valkey.internal:6379",
          ca: "./certs/valkey-ca.pem",
        }),
      ),
    ).toThrow(/\{ file: "\.\/certs\/valkey-ca\.pem" \}/);
  });

  it("accepts cache.existingSecret on provider.generic without cache.url", () => {
    expect(() =>
      validateConfig(
        genericWithCache({
          enabled: true,
          existingSecret: "app-valkey",
        }),
      ),
    ).not.toThrow();
  });

  it("rejects cache.existingSecret combined with url, password, ca, or memorystore, or with unsafe names", () => {
    expect(() =>
      validateConfig(
        genericWithCache({
          enabled: true,
          existingSecret: "app-valkey",
          url: "rediss://valkey.internal:6379",
        }),
      ),
    ).toThrow(/cache\.existingSecret cannot be combined with cache\.url/);

    expect(() =>
      validateConfig(
        gkeWithCache({
          enabled: true,
          existingSecret: "app-valkey",
          password: "pw",
          ca: samplePem,
          memorystore: { sizeGb: 1 },
        }),
      ),
    ).toThrow(/cache\.password, cache\.ca, cache\.memorystore/);

    expect(() =>
      validateConfig(
        genericWithCache({
          enabled: true,
          existingSecret: "BAD_SECRET\nNAME",
        }),
      ),
    ).toThrow(/Invalid Secret name/);
  });

  it("rejects image.routingServiceRepository colliding with a pool or shared repository", () => {
    expect(() =>
      validateConfig(
        {
          ...genericWithCache({ enabled: false }),
          image: { routingServiceRepository: "shop-default" },
        },
        "shop",
      ),
    ).toThrow(/Image repository collision/);

    expect(() =>
      validateConfig({
        ...genericWithCache({ enabled: false }),
        containerStrategy: "shared-image",
        image: { repositoryPrefix: "apps/shop", routingServiceRepository: "apps/shop" },
      }),
    ).toThrow(/Image repository collision/);
  });

  it("validates topology.zoneSpread as a boolean when configured", () => {
    expect(() =>
      validateConfig({
        ...genericWithCache({ enabled: false }),
        topology: { zoneSpread: true },
      }),
    ).not.toThrow();
    expect(() =>
      validateConfig({
        ...genericWithCache({ enabled: false }),
        topology: { zoneSpread: "yes" as unknown as boolean },
      }),
    ).toThrow(/topology\.zoneSpread must be a boolean/);
    expect(() =>
      validateConfig({
        ...genericWithCache({ enabled: false }),
        topology: [] as unknown as { zoneSpread?: boolean },
      }),
    ).toThrow(/topology must be an object/);
  });
});
