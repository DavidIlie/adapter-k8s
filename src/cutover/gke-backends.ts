import { setTimeout as delay } from "node:timers/promises";
import { execCapture, EXEC_TIMEOUTS } from "../cli/exec.js";
import {
  assertSafeGcpResourceName,
  assertSafeProjectId,
  assertSafeRegion,
  forwardingRuleIpFilter,
} from "../emit/templates/utils.js";

interface Backend {
  name: string;
  region?: string;
  backends?: { group?: string }[];
}
export interface BackendRef {
  name: string;
  region?: string;
}

/** Read-only Compute access. The Job uses Workload Identity; the CLI uses its pinned project. */
export class GkeBackends {
  private token: string | undefined;
  private expires = 0;
  constructor(private readonly project: string) {
    assertSafeProjectId(project);
  }

  async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.expires) return this.token;
    if (process.env.KUBERNETES_SERVICE_HOST) {
      const response = await fetch(
        "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
        {
          headers: { "Metadata-Flavor": "Google" },
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!response.ok)
        throw new Error(`GKE cutover identity token request failed (${response.status})`);
      const body = (await response.json()) as { access_token?: unknown; expires_in?: number };
      if (typeof body.access_token !== "string" || !body.access_token)
        throw new Error("Missing GKE cutover identity token");
      this.token = body.access_token;
    } else {
      const result = await execCapture(
        "gcloud",
        ["auth", "print-access-token", `--project=${this.project}`, "--quiet"],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (result.exitCode !== 0 || !result.stdout.trim())
        throw new Error("Could not authenticate GKE backend health checks");
      this.token = result.stdout.trim();
    }
    this.expires = Date.now() + 60_000;
    return this.token;
  }

  private async get(resource: string, query = "", body?: object): Promise<any> {
    const token = await this.accessToken();
    const response = await fetch(
      `https://compute.googleapis.com/compute/v1/projects/${this.project}/${resource}${query}`,
      {
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) throw new Error(`Compute ${resource} returned HTTP ${response.status}`);
    return response.json();
  }

  async forwardingRules(addressName: string): Promise<{ name: string; target?: string }[]> {
    assertSafeGcpResourceName(addressName, "global address name");
    const { address } = await this.get(`global/addresses/${addressName}`);
    if (typeof address !== "string" || !address) return [];
    // Validated and quoted by the shared builder (see forwardingRuleIpFilter); the response is
    // still matched exactly against `address` below.
    const filter = forwardingRuleIpFilter(address);
    const found: { name: string; target?: string }[] = [];
    let page: string | undefined;
    for (let count = 0; count < 100; count++) {
      const query = new URLSearchParams({ filter });
      if (page) query.set("pageToken", page);
      const response = await this.get("global/forwardingRules", `?${query}`);
      for (const rule of response.items ?? []) {
        if (rule.IPAddress === address && typeof rule.name === "string") found.push(rule);
      }
      page = response.nextPageToken;
      if (!page) return found;
    }
    throw new Error("Global forwarding-rule discovery exceeded its pagination budget");
  }

  async trafficExtensionRules(extensionName: string): Promise<string[]> {
    assertSafeGcpResourceName(extensionName, "traffic extension name");
    const token = await this.accessToken();
    const response = await fetch(
      `https://networkservices.googleapis.com/v1/projects/${this.project}/locations/global/lbTrafficExtensions/${extensionName}`,
      {
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) throw new Error(`Traffic Extension returned HTTP ${response.status}`);
    const body = (await response.json()) as { forwardingRules?: string[] };
    return (body.forwardingRules ?? []).map((rule) => rule.split("/").at(-1)!);
  }

  /**
   * Every url-map behind the release IP, plus the target proxies that could not be read. A
   * skipped proxy's url-map is NOT invalidated, so the caller must say so (integration review
   * F3) — skipping silently let a half-done purge print "complete ✓".
   */
  async cdnUrlMaps(addressName: string): Promise<{ urlMaps: string[]; unreadable: string[] }> {
    const maps = new Set<string>();
    const unreadable: string[] = [];
    for (const rule of await this.forwardingRules(addressName)) {
      const target = rule.target?.match(
        /(?:^|\/)global\/(targetHttpProxies|targetHttpsProxies)\/([a-z0-9-]+)$/,
      );
      if (!target) continue;
      const [, kind, name] = target;
      assertSafeGcpResourceName(name!, "target proxy name");
      // N27 parity with resolveCdnUrlMaps (the CLI path): one unreadable proxy must not
      // abandon the others. The release IP fronts both the http:80 redirect proxy and the
      // https:443 serving proxy; throwing here skipped every url-map, including the one
      // that actually holds the outgoing build's cached entries.
      let urlMap: unknown;
      try {
        ({ urlMap } = await this.get(`global/${kind}/${name}`));
      } catch (error) {
        unreadable.push(`${kind}/${name} (${String((error as Error)?.message ?? error)})`);
        continue;
      }
      if (typeof urlMap === "string") {
        const map = urlMap.split("/").at(-1)!;
        assertSafeGcpResourceName(map, "URL map name");
        maps.add(map);
      }
    }
    return { urlMaps: [...maps], unreadable };
  }

  async invalidateCache(map: string, tag: string | undefined, timeoutMs: number): Promise<void> {
    assertSafeGcpResourceName(map, "URL map name");
    let operation = await this.get(
      `global/urlMaps/${map}/invalidateCache`,
      "",
      tag ? { cacheTags: [tag] } : { path: "/*" },
    );
    const name = operation.name;
    if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name)) {
      throw new Error("Compute returned an invalid CDN invalidation operation");
    }
    const deadline = Date.now() + timeoutMs;
    while (operation.status !== "DONE" && Date.now() < deadline) {
      await delay(1000);
      operation = await this.get(`global/operations/${name}`);
    }
    if (operation.status !== "DONE" || operation.error)
      throw new Error("CDN invalidation did not succeed");
  }

  async discover(neg: string): Promise<BackendRef[]> {
    assertSafeGcpResourceName(neg, "NEG name");
    const found: BackendRef[] = [];
    let page: string | undefined;
    for (let count = 0; count < 100; count++) {
      const result = await this.get(
        "aggregated/backendServices",
        page ? `?pageToken=${encodeURIComponent(page)}` : "",
      );
      for (const scope of Object.values(result.items ?? {}) as { backendServices?: Backend[] }[]) {
        for (const backend of scope.backendServices ?? []) {
          const matches = backend.backends?.some(({ group }) => {
            if (typeof group !== "string") return false;
            const url = new URL(group);
            return (
              url.origin === "https://www.googleapis.com" &&
              url.pathname.startsWith(`/compute/v1/projects/${this.project}/zones/`) &&
              url.pathname.endsWith(`/networkEndpointGroups/${neg}`)
            );
          });
          if (!matches) continue;
          assertSafeGcpResourceName(backend.name, "backend service name");
          const region = backend.region?.split("/").at(-1);
          if (region) assertSafeRegion(region);
          found.push({ name: backend.name, ...(region ? { region } : {}) });
        }
      }
      page = result.nextPageToken;
      if (!page) return found;
    }
    throw new Error("GKE backend discovery exceeded its pagination budget");
  }

  async healthy(ref: BackendRef, neg: string): Promise<Set<string>> {
    assertSafeGcpResourceName(ref.name, "backend service name");
    assertSafeGcpResourceName(neg, "NEG name");
    if (ref.region) assertSafeRegion(ref.region);
    const scope = ref.region ? `regions/${ref.region}` : "global";
    const backend = await this.get(`${scope}/backendServices/${ref.name}`);
    const healthy = new Set<string>();
    // The chart's policy may still be propagating. Do not retire outgoing capacity
    // until the backend actually has connection draining enabled.
    if (!(backend.connectionDraining?.drainingTimeoutSec >= 60)) return healthy;
    for (const { group } of backend.backends ?? []) {
      if (typeof group !== "string") throw new Error("Invalid backend group");
      const url = new URL(group);
      if (
        url.origin !== "https://www.googleapis.com" ||
        !url.pathname.startsWith(`/compute/v1/projects/${this.project}/zones/`) ||
        !url.pathname.endsWith(`/networkEndpointGroups/${neg}`)
      )
        continue;
      const token = await this.accessToken();
      const response = await fetch(
        `https://compute.googleapis.com/compute/v1/projects/${this.project}/${scope}/backendServices/${ref.name}/getHealth`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ group }),
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!response.ok) throw new Error(`GKE backend health API returned HTTP ${response.status}`);
      const body = (await response.json()) as {
        healthStatus?: { ipAddress?: string; port?: number; healthState?: string }[];
      };
      for (const endpoint of body.healthStatus ?? []) {
        if (endpoint.healthState === "HEALTHY" && endpoint.port === 3000 && endpoint.ipAddress)
          healthy.add(endpoint.ipAddress);
      }
    }
    return healthy;
  }
}
