// The drain/rollout profile: what a chart renders by default per target, how config
// `rollout` overrides it, and that every number is validated where it is consumed.
import { execFile, execFileSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { generateHelmChart } from "../../src/emit/helm.js";
import { validateConfig } from "../../src/config.js";
import { renderDeployment } from "../../src/emit/templates/deployment.js";
import { renderRoutingServiceDeployment } from "../../src/emit/templates/routing-service-deployment.js";
import {
  applicationDrainSeconds,
  assertSafeRolloutProfile,
  ENDPOINT_SLICE_ROLLOUT_PROFILE,
  GKE_NEG_ROLLOUT_PROFILE,
  resolveRolloutProfile,
  TERMINAL_FLUSH_CUSHION_SECONDS,
} from "../../src/emit/templates/rollout-profile.js";
import {
  compileTarget,
  defineTarget,
  envoyGatewayIngressSources,
  envoyNativeRouting,
  gatewayApiExposure,
  gkeCluster,
  kubernetesCluster,
  portableRouting,
} from "../../src/target/index.js";
import type { K8sAdapterConfig, PoolDefinition, RoutingManifest } from "../../src/types.js";

const routingManifest = {
  routeGraph: { rsc: {} },
  pathnames: ["/"],
  i18n: null,
  buildId: "b1",
  basePath: "",
  middleware: { filePath: "middleware.js" },
  poolAssignments: { "/": "web" },
  pprRoutes: {},
  nextVersion: "16.3.8",
} as unknown as RoutingManifest;

const pools = new Map<string, PoolDefinition>([
  ["web", { name: "web", outputs: [], config: { routes: ["appPages"] } }],
]);

function legacyChart(config: Record<string, unknown>): Record<string, string> {
  return generateHelmChart({
    pools,
    buildId: "b1",
    nextVersion: "16.3.8",
    config: { pools: {}, ...config } as unknown as K8sAdapterConfig,
    imageRegistry: "registry.example.com/ns",
    routingManifest,
    releaseName: "site",
    internalSecret: "s".repeat(64),
  });
}

const envoyExposure = () =>
  gatewayApiExposure({
    className: "envoy",
    hosts: [{ hostname: "example.invalid", tls: { enabled: false } }],
    ingressSources: envoyGatewayIngressSources({
      namespace: "envoy-gateway-system",
      gatewayClasses: ["envoy"],
    }),
  });

function targetChart(
  target: ReturnType<typeof defineTarget>,
  rollout?: K8sAdapterConfig["rollout"],
): Record<string, string> {
  const compiled = compileTarget(target, {
    releaseName: "site",
    namespace: "apps",
    buildId: "b1",
    imageRegistry: "registry.invalid/app",
    pools: ["web"],
    defaultPool: "web",
    failurePolicy: "closed",
    infrastructure: { projectId: "p-123456", region: "us-central1" },
  });
  return generateHelmChart({
    pools,
    buildId: "b1",
    nextVersion: "16.3.8",
    config: { pools: {}, target, ...(rollout ? { rollout } : {}) } as unknown as K8sAdapterConfig,
    imageRegistry: "registry.invalid/app",
    routingManifest,
    releaseName: "site",
    internalSecret: "s".repeat(64),
    compiledTarget: compiled,
  });
}

const poolPreStop = (yaml: string) =>
  /name: pool-server[^]*?command: \["\/bin\/sh", "-c", "sleep (\d+)"\]/.exec(yaml)?.[1];

describe("resolveRolloutProfile", () => {
  it("keeps Google's NEG drain numbers for a GKE load balancer", () => {
    expect(resolveRolloutProfile(undefined, "gke-neg")).toEqual({
      preStopDrainSeconds: 120,
      terminationGracePeriodSeconds: 210,
      minReadySeconds: 30,
    });
  });

  it("gives EndpointSlice followers a short preStop and the same post-preStop window", () => {
    const profile = resolveRolloutProfile(undefined, "endpoint-slice");
    expect(profile).toEqual({
      preStopDrainSeconds: 15,
      terminationGracePeriodSeconds: 105,
      minReadySeconds: 10,
    });
    // The process gets the same 90s after preStop on both profiles, so in-flight work drains
    // identically; only the load-balancer wait differs.
    expect(profile.terminationGracePeriodSeconds - profile.preStopDrainSeconds).toBe(
      GKE_NEG_ROLLOUT_PROFILE.terminationGracePeriodSeconds -
        GKE_NEG_ROLLOUT_PROFILE.preStopDrainSeconds,
    );
  });

  it("derives an unset grace period from the preStop actually in effect", () => {
    // Raising only the preStop must not shrink the window the pod drains in.
    expect(resolveRolloutProfile({ preStopDrainSeconds: 60 }, "endpoint-slice")).toEqual({
      preStopDrainSeconds: 60,
      terminationGracePeriodSeconds: 150,
      minReadySeconds: 10,
    });
  });

  it("rejects a grace period that would SIGKILL the pod inside its own drain", () => {
    expect(() => resolveRolloutProfile({ terminationGracePeriodSeconds: 130 }, "gke-neg")).toThrow(
      /leaves 10s after the 120s preStop drain.*at least 150/s,
    );
    expect(() =>
      resolveRolloutProfile(
        { preStopDrainSeconds: 20, terminationGracePeriodSeconds: 45 },
        "endpoint-slice",
      ),
    ).toThrow(/leaves 25s/);
    expect(
      resolveRolloutProfile(
        { preStopDrainSeconds: 10, terminationGracePeriodSeconds: 45 },
        "endpoint-slice",
      ),
    ).toMatchObject({ preStopDrainSeconds: 10, terminationGracePeriodSeconds: 45 });
  });

  it("rejects anything that is not a bounded integer", () => {
    for (const bad of [
      { preStopDrainSeconds: 121 },
      { preStopDrainSeconds: -1 },
      { preStopDrainSeconds: 1.5 },
      { preStopDrainSeconds: "15; rm -rf /" },
      { terminationGracePeriodSeconds: 901 },
      { minReadySeconds: 301 },
      { minReadySeconds: "10\n  hostNetwork: true" },
      { drainSeconds: 10 },
    ]) {
      expect(
        () => resolveRolloutProfile(bad as never, "endpoint-slice"),
        JSON.stringify(bad),
      ).toThrow(/rollout/);
    }
    expect(() => resolveRolloutProfile([] as never, "endpoint-slice")).toThrow(/must be an object/);
  });

  it("derives the application drain from the window, in both directions", () => {
    expect(applicationDrainSeconds(GKE_NEG_ROLLOUT_PROFILE)).toBe(60);
    expect(applicationDrainSeconds(ENDPOINT_SLICE_ROLLOUT_PROFILE)).toBe(60);
    const drainFor = (window: number) =>
      applicationDrainSeconds({
        preStopDrainSeconds: 10,
        terminationGracePeriodSeconds: 10 + window,
        minReadySeconds: 0,
      });
    for (const window of [30, 35, 45, 60, 75, 89, 90, 300, 890]) {
      const drain = drainFor(window);
      // At least half the window is work, and it always ends before the kubelet's SIGKILL.
      expect(drain, `window ${window}`).toBeGreaterThanOrEqual(Math.floor(window / 2));
      expect(drain, `window ${window}`).toBeLessThan(window);
    }
    expect(drainFor(30)).toBe(15);
    expect(drainFor(90)).toBe(60);
    // Widening the window widens the drain: the grace period is the operator's knob, now
    // that the env var behind it is adapter-owned.
    expect(drainFor(300)).toBe(270);
  });
});

describe("templates render the resolved profile", () => {
  const profile = {
    preStopDrainSeconds: 10,
    terminationGracePeriodSeconds: 45,
    minReadySeconds: 5,
  };

  it("pool Deployment: every container's hook, the grace period and minReadySeconds", () => {
    const yaml = renderDeployment({
      poolName: "web",
      buildId: "b1",
      releaseName: "site",
      middleCache: true,
      rollout: profile,
    });
    expect(yaml).toContain("terminationGracePeriodSeconds: 45");
    expect(yaml).toContain("minReadySeconds: 5");
    // Google: "Containers without the hook will exit as soon as the Pod is deleted" — the
    // pool server, the middle cache and the compression proxy must all sleep the same time.
    const sleeps = [...yaml.matchAll(/"sleep (\d+)[";]/g)].map((match) => match[1]);
    expect(sleeps).toEqual(["10", "10", "10"]);
    expect(yaml).not.toMatch(/sleep 120/);
    // 35s after preStop: the compression proxy drains for up to 17s wall-clock (exiting early
    // after two consecutive zero active-connection samples) and always keeps the 2s flush cushion
    // for the pool server's terminal frames.
    expect(yaml).toMatch(/end=\$\(\(SECONDS\+17\)\); z=0; while .*done; sleep 2"\]/);
    // Both containers that run a drain clock read the same budget: the pool server and the
    // middle cache in front of it (which used a hardcoded 60s and cut the drain short).
    expect(yaml.match(/name: ADAPTER_K8S_SHUTDOWN_GRACE_MS\n {14}value: "17000"/g)).toHaveLength(2);
  });

  it("sets the pool server's drain budget itself and refuses a user value", () => {
    const yaml = renderDeployment({
      poolName: "web",
      buildId: "b1",
      releaseName: "site",
      rollout: profile,
    });
    // 35s after preStop -> 17s of work, so the process exits before the kubelet's SIGKILL.
    expect(yaml.match(/name: ADAPTER_K8S_SHUTDOWN_GRACE_MS\n {14}value: "17000"/g)).toHaveLength(1);
    // Adapter-owned, and not by virtue of where user env happens to be rendered: Kubernetes
    // takes the LAST duplicate, so "ours comes later" would silently become "theirs wins" the
    // day the order changes. A user value is refused outright, at the template...
    expect(() =>
      renderDeployment({
        poolName: "web",
        buildId: "b1",
        releaseName: "site",
        rollout: profile,
        env: { ADAPTER_K8S_SHUTDOWN_GRACE_MS: "300000" },
      }),
    ).toThrow(
      /pool "web" env sets ADAPTER_K8S_SHUTDOWN_GRACE_MS, which the adapter sets itself.*raise rollout\.terminationGracePeriodSeconds/s,
    );
    // ...and at config load, for the top-level map and for a pool's.
    const base = {
      pools: { web: { routes: ["appPages"] } },
      provider: {
        generic: { gateway: { hosts: [{ hostname: "app.example.com", tls: { enabled: false } }] } },
      },
    };
    expect(() =>
      validateConfig({ ...base, env: { ADAPTER_K8S_SHUTDOWN_GRACE_MS: "300000" } }),
    ).toThrow(
      // Both maps get the actionable message, not the generic reserved-name one that the
      // top-level map hit first once ADAPTER_K8S_SHUTDOWN_GRACE_MS joined the reserved list.
      /adapter config env sets ADAPTER_K8S_SHUTDOWN_GRACE_MS.*raise rollout\.terminationGracePeriodSeconds/s,
    );
    expect(() =>
      validateConfig({
        ...base,
        pools: { web: { routes: ["appPages"], env: { ADAPTER_K8S_SHUTDOWN_GRACE_MS: "1" } } },
      }),
    ).toThrow(
      /pool "web" env sets ADAPTER_K8S_SHUTDOWN_GRACE_MS.*raise rollout\.terminationGracePeriodSeconds/s,
    );
  });

  it("gives the pool server, Envoy's drain and Envoy's linger the same number", () => {
    // One drain figure per pod. `--drain-time-s` was a fixed 60 while the proxy's post-drain
    // sleep followed the window, so on a short window SIGTERM ended Envoy before its gradual
    // drain had ramped far enough to have closed its connections. The linger adds the
    // terminal-flush cushion: at exactly the budget the pool server is only starting to send
    // its last SSE/WebSocket frames, and a SIGTERM to Envoy at that second raced them.
    for (const [rollout, seconds] of [
      [GKE_NEG_ROLLOUT_PROFILE, 60],
      [ENDPOINT_SLICE_ROLLOUT_PROFILE, 60],
      [profile, 17],
      // A WIDER window is how an operator gives long responses more time: it must follow.
      [{ preStopDrainSeconds: 15, terminationGracePeriodSeconds: 225, minReadySeconds: 0 }, 180],
    ] as const) {
      const yaml = renderDeployment({
        poolName: "web",
        buildId: "b1",
        releaseName: "site",
        rollout,
      });
      expect(yaml, String(seconds)).toMatch(
        new RegExp(`name: ADAPTER_K8S_SHUTDOWN_GRACE_MS\\n {14}value: "${seconds * 1000}"`),
      );
      expect(yaml, String(seconds)).toMatch(
        new RegExp(`- --drain-time-s\\n {12}- "${seconds}"\\n`),
      );
      expect(yaml, String(seconds)).toMatch(
        new RegExp(
          `end=\\$\\(\\(SECONDS\\+${seconds}\\)\\); z=0; while .*downstream_\\(cx\\|rq\\)_active.*done; sleep ${TERMINAL_FLUSH_CUSHION_SECONDS}"\\]`,
        ),
      );
      // And the whole sequence, cushion included, still ends well inside the grace period.
      expect(
        rollout.preStopDrainSeconds + seconds + TERMINAL_FLUSH_CUSHION_SECONDS,
      ).toBeLessThanOrEqual(rollout.terminationGracePeriodSeconds - 13);

      // The extracted bash preStop script must parse cleanly under bash -n.
      const scriptMatch = /command: \["\/bin\/bash", "-c", ("[^]*?")\]/.exec(yaml);
      expect(scriptMatch).not.toBeNull();
      const script = JSON.parse(scriptMatch![1]!) as string;
      expect(() => execFileSync("/bin/bash", ["-n", "-c", script])).not.toThrow();
      expect(script).toContain(`sleep ${rollout.preStopDrainSeconds};`);
      expect(script).toContain(`SECONDS+${seconds}`);
      expect(script).toContain(`sleep ${TERMINAL_FLUSH_CUSHION_SECONDS}`);
    }
  });

  describe("compression preStop behavioural drain loop (real bash)", () => {
    function extractEmittedPreStop(rollout: {
      preStopDrainSeconds: number;
      terminationGracePeriodSeconds: number;
      minReadySeconds: number;
    }): string {
      const yaml = renderDeployment({
        poolName: "web",
        buildId: "b1",
        releaseName: "site",
        rollout,
      });
      const m = /command: \["\/bin\/bash", "-c", ("[^]*?")\]/.exec(yaml);
      if (!m) throw new Error("compression preStop command not found");
      return JSON.parse(m[1]!) as string;
    }

    function runBash(script: string): Promise<{ elapsedMs: number; code: number }> {
      return new Promise((resolve, reject) => {
        const start = performance.now();
        execFile("/bin/bash", ["-c", script], { timeout: 25_000 }, (err) => {
          const elapsedMs = performance.now() - start;
          if (err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code !== "number") {
            reject(err);
            return;
          }
          resolve({
            elapsedMs,
            code: err ? Number((err as { code?: number }).code ?? 1) : 0,
          });
        });
      });
    }

    async function startStubAdmin(onStats: (statsCallIndex: number) => string | "hang"): Promise<{
      port: number;
      drainCalls: () => number;
      statsCalls: () => number;
      close: () => Promise<void>;
    }> {
      let drains = 0;
      let stats = 0;
      const openSockets = new Set<import("node:net").Socket>();
      const server = createServer((socket) => {
        openSockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => openSockets.delete(socket));
        let buf = "";
        socket.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (!buf.includes("\r\n\r\n")) return;
          if (buf.startsWith("POST /drain_listeners?graceful")) {
            drains++;
            socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK");
            return;
          }
          if (buf.startsWith("GET /stats")) {
            stats++;
            const body = onStats(stats);
            if (body === "hang") {
              // Deliberately leave connection open without writing to test `read -t 2`.
              return;
            }
            socket.end(
              `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
            );
            return;
          }
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address() as AddressInfo;
      return {
        port,
        drainCalls: () => drains,
        statsCalls: () => stats,
        close: () =>
          new Promise<void>((r) => {
            for (const s of openSockets) s.destroy();
            server.close(() => r());
          }),
      };
    }

    // Rewrite only the loopback admin port (9901 -> ephemeral stub port) and shorten the
    // drain window / cushion so the exact emitted bash control flow runs fast and hermetically.
    function bindScript(drainSeconds: number, port: number, cushionSeconds = 0): string {
      const emitted = extractEmittedPreStop({
        preStopDrainSeconds: 0,
        terminationGracePeriodSeconds: Math.max(30, drainSeconds + 30),
        minReadySeconds: 0,
      });
      return emitted
        .replaceAll("/dev/tcp/127.0.0.1/9901", `/dev/tcp/127.0.0.1/${port}`)
        .replace(/SECONDS\+\d+/, `SECONDS+${drainSeconds}`)
        .replace(/sleep \d+$/, `sleep ${cushionSeconds}`);
    }

    it("requires two consecutive zero samples before exiting early when idle", async () => {
      const stub = await startStubAdmin(
        () =>
          "http.compression.downstream_cx_active: 0\nhttp.compression.downstream_rq_active: 0\n",
      );
      try {
        const { code, elapsedMs } = await runBash(bindScript(10, stub.port, 0));
        expect(code).toBe(0);
        expect(stub.drainCalls()).toBe(1);
        // Must take at least 2 consecutive zero samples (1s apart), never exit on 1 sample,
        // and still finish well before the 10s drain ceiling.
        expect(stub.statsCalls()).toBe(2);
        expect(elapsedMs).toBeGreaterThanOrEqual(900);
        expect(elapsedMs).toBeLessThan(5000);
      } finally {
        await stub.close();
      }
    });

    it("waits while connections are held and resets the zero counter on a transient zero", async () => {
      // Call 1: zero (z=1), Call 2: active (z=0!), Call 3: zero (z=1), Call 4: zero (z=2 -> exit).
      const responses = [
        "http.compression.downstream_cx_active: 0\nhttp.compression.downstream_rq_active: 0\n",
        "http.compression.downstream_cx_active: 1\nhttp.compression.downstream_rq_active: 0\n",
        "http.compression.downstream_cx_active: 0\nhttp.compression.downstream_rq_active: 0\n",
        "http.compression.downstream_cx_active: 0\nhttp.compression.downstream_rq_active: 0\n",
      ];
      const stub = await startStubAdmin((n) => responses[n - 1] ?? responses.at(-1)!);
      try {
        const { code, elapsedMs } = await runBash(bindScript(10, stub.port, 0));
        expect(code).toBe(0);
        expect(stub.statsCalls()).toBe(4);
        expect(elapsedMs).toBeGreaterThanOrEqual(2800);
        expect(elapsedMs).toBeLessThan(7000);
      } finally {
        await stub.close();
      }
    });

    it("falls back to the full drainSeconds budget when the admin port is unreachable (M1)", async () => {
      // Bind and immediately close a port so connections are guaranteed refused.
      const probe = createServer();
      await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
      const { port } = probe.address() as AddressInfo;
      await new Promise<void>((r) => probe.close(() => r()));

      const { code, elapsedMs } = await runBash(bindScript(3, port, 0));
      expect(code).toBe(0);
      // Must NOT exit immediately on connect failure — must wait the full 3s drain budget. Bash's
      // $SECONDS ticks on wall-clock second boundaries, so a shell started late in a second ends
      // ~1 s early (measured ~2.0 s at .995 s into the second); 1900 still proves no early exit.
      expect(elapsedMs).toBeGreaterThanOrEqual(1900);
      expect(elapsedMs).toBeLessThan(6000);
    });

    it("bounds a hung admin server via read -t and wall-clock SECONDS", async () => {
      const stub = await startStubAdmin(() => "hang");
      try {
        const { code, elapsedMs } = await runBash(bindScript(3, stub.port, 0));
        expect(code).toBe(0);
        expect(stub.statsCalls()).toBeGreaterThanOrEqual(1);
        // Bounded near drainSeconds (read -t 2 + wall-clock $SECONDS), never hanging. $SECONDS
        // rounding can end it up to ~1 s early, hence 1900 rather than 2800.
        expect(elapsedMs).toBeGreaterThanOrEqual(1900);
        expect(elapsedMs).toBeLessThan(7000);
      } finally {
        await stub.close();
      }
    });
  });

  it("routing Deployment: readiness-withdrawal delay, env mirror, grace and minReadySeconds", () => {
    const yaml = renderRoutingServiceDeployment({
      releaseName: "site",
      buildId: "b1",
      imageRegistry: "registry.example.com/ns",
      rollout: profile,
    });
    expect(yaml).toContain("terminationGracePeriodSeconds: 45");
    expect(yaml).toContain("minReadySeconds: 5");
    expect(yaml).toContain("Math.max(0, 10000 - (Date.now() - start))");
    expect(yaml).toMatch(/name: ROUTING_DRAIN_DELAY_MS\n\s+value: "10000"/);
  });

  it("validates the profile at the point of consumption", () => {
    const injected = {
      preStopDrainSeconds: '10"]\n          privileged: true' as unknown as number,
      terminationGracePeriodSeconds: 60,
      minReadySeconds: 5,
    };
    expect(() =>
      renderDeployment({ poolName: "web", buildId: "b1", releaseName: "site", rollout: injected }),
    ).toThrow(/rollout\.preStopDrainSeconds/);
    expect(() =>
      renderRoutingServiceDeployment({
        releaseName: "site",
        buildId: "b1",
        imageRegistry: "registry.example.com/ns",
        rollout: injected,
      }),
    ).toThrow(/rollout\.preStopDrainSeconds/);
    expect(() =>
      assertSafeRolloutProfile({
        preStopDrainSeconds: 60,
        terminationGracePeriodSeconds: 60,
        minReadySeconds: 0,
      }),
    ).toThrow(/leaves 0s/);
  });
});

describe("generateHelmChart picks the profile from what routes to the pods", () => {
  it("legacy provider.generic (Envoy Gateway) no longer inherits the GKE drain", () => {
    const files = legacyChart({
      provider: {
        generic: { gateway: { hosts: [{ hostname: "app.example.com", tls: { enabled: false } }] } },
      },
    });
    for (const file of [
      "templates/web-deployment.yaml",
      "templates/routing-service-deployment.yaml",
    ]) {
      expect(files[file], file).toContain("terminationGracePeriodSeconds: 105");
      expect(files[file], file).toContain("minReadySeconds: 10");
    }
    expect(poolPreStop(files["templates/web-deployment.yaml"]!)).toBe("15");
    expect(files["templates/routing-service-deployment.yaml"]).toMatch(
      /name: ROUTING_DRAIN_DELAY_MS\n\s+value: "15000"/,
    );
  });

  it("legacy provider.gke keeps 120s / 210s / 30s byte for byte", () => {
    const files = legacyChart({ provider: { gke: {} } });
    const yaml = files["templates/web-deployment.yaml"]!;
    expect(yaml).toContain("terminationGracePeriodSeconds: 210");
    expect(yaml).toContain("minReadySeconds: 30");
    expect(poolPreStop(yaml)).toBe("120");
  });

  it("a kubernetesCluster target on Envoy Gateway gets the short profile on both tiers", () => {
    const files = targetChart(
      defineTarget({
        cluster: kubernetesCluster(),
        exposure: envoyExposure(),
        routing: envoyNativeRouting({ gatewayClassName: "envoy" }),
      }),
    );
    expect(poolPreStop(files["templates/web-deployment.yaml"]!)).toBe("15");
    expect(files["templates/routing-service-deployment.yaml"]).toContain(
      "terminationGracePeriodSeconds: 105",
    );
  });

  it("a portable target gets the short profile", () => {
    const files = targetChart(
      defineTarget({
        cluster: kubernetesCluster(),
        exposure: envoyExposure(),
        routing: portableRouting(),
      }),
    );
    expect(poolPreStop(files["templates/web-deployment.yaml"]!)).toBe("15");
  });

  it("any GKE signal keeps the long profile, because guessing short there drops requests", () => {
    const files = targetChart(
      defineTarget({
        cluster: gkeCluster({ projectId: "p-123456", region: "us-central1" }),
        exposure: envoyExposure(),
        routing: portableRouting(),
      }),
    );
    const yaml = files["templates/web-deployment.yaml"]!;
    expect(poolPreStop(yaml)).toBe("120");
    expect(yaml).toContain("terminationGracePeriodSeconds: 210");
  });

  it("config rollout overrides the target default on every Deployment", () => {
    const files = targetChart(
      defineTarget({
        cluster: gkeCluster({ projectId: "p-123456", region: "us-central1" }),
        exposure: envoyExposure(),
        routing: envoyNativeRouting({ gatewayClassName: "envoy" }),
      }),
      { preStopDrainSeconds: 20, minReadySeconds: 0 },
    );
    const pool = files["templates/web-deployment.yaml"]!;
    expect(poolPreStop(pool)).toBe("20");
    expect(pool).toContain("terminationGracePeriodSeconds: 110");
    expect(pool).toContain("minReadySeconds: 0");
    expect(files["templates/routing-service-deployment.yaml"]).toContain(
      "terminationGracePeriodSeconds: 110",
    );
  });

  it("rejects a grace period that cannot hold the target's default preStop", () => {
    // 100s is a fine grace period behind Envoy Gateway and a broken one behind a GKE NEG:
    // only the render, which knows the target, can tell.
    expect(() =>
      legacyChart({ provider: { gke: {} }, rollout: { terminationGracePeriodSeconds: 100 } }),
    ).toThrow(/after the 120s preStop drain/);
  });
});

describe("validateConfig", () => {
  const base = {
    pools: { web: { routes: ["appPages"] } },
    provider: {
      generic: { gateway: { hosts: [{ hostname: "app.example.com", tls: { enabled: false } }] } },
    },
  };

  it("accepts a partial rollout block", () => {
    expect(() => validateConfig({ ...base, rollout: { preStopDrainSeconds: 5 } })).not.toThrow();
    expect(() => validateConfig({ ...base, rollout: {} })).not.toThrow();
  });

  it("rejects unknown keys, non-integers and an impossible pair", () => {
    expect(() => validateConfig({ ...base, rollout: { preStop: 5 } })).toThrow(
      /rollout\.preStop is not a supported option/,
    );
    expect(() => validateConfig({ ...base, rollout: { minReadySeconds: "30" } })).toThrow(
      /rollout\.minReadySeconds/,
    );
    expect(() =>
      validateConfig({
        ...base,
        rollout: { preStopDrainSeconds: 60, terminationGracePeriodSeconds: 70 },
      }),
    ).toThrow(/leaves 10s/);
  });
});
