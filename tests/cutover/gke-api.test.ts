import { afterEach, expect, it, vi } from "vitest";
import { GkeBackends } from "../../src/cutover/gke-backends.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("uses pod identity for global readiness and tagged CDN invalidation", async () => {
  vi.stubEnv("KUBERNETES_SERVICE_HOST", "kubernetes");
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ access_token: "test-token" }))
    .mockResolvedValueOnce(Response.json({ forwardingRules: ["global/forwardingRules/frontend"] }))
    .mockResolvedValueOnce(Response.json({ address: "192.0.2.1" }))
    .mockResolvedValueOnce(
      Response.json({
        items: [
          {
            IPAddress: "192.0.2.1",
            name: "frontend",
            target: "global/targetHttpsProxies/proxy",
          },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json({ urlMap: "global/urlMaps/app-map" }))
    .mockResolvedValueOnce(Response.json({ name: "operation-1", status: "DONE" }));
  vi.stubGlobal("fetch", fetcher);
  const cloud = new GkeBackends("example-project");

  expect(await cloud.trafficExtensionRules("custom-policy")).toEqual(["frontend"]);
  expect(await cloud.cdnUrlMaps("app-ip")).toEqual({ urlMaps: ["app-map"], unreadable: [] });
  await cloud.invalidateCache("app-map", "old-build", 5000);

  expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/computeMetadata/v1/instance/service-accounts/default/token",
    "/v1/projects/example-project/locations/global/lbTrafficExtensions/custom-policy",
    "/compute/v1/projects/example-project/global/addresses/app-ip",
    "/compute/v1/projects/example-project/global/forwardingRules",
    "/compute/v1/projects/example-project/global/targetHttpsProxies/proxy",
    "/compute/v1/projects/example-project/global/urlMaps/app-map/invalidateCache",
  ]);
  expect(fetcher.mock.calls[5]?.[1]).toMatchObject({
    method: "POST",
    headers: { authorization: "Bearer test-token" },
    body: JSON.stringify({ cacheTags: ["old-build"] }),
  });
});

it("quotes the release IP in the forwarding-rule filter for both address families", async () => {
  vi.stubEnv("KUBERNETES_SERVICE_HOST", "kubernetes");
  for (const address of ["192.0.2.1", "2001:db8::1"]) {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ access_token: "test-token" }))
      .mockResolvedValueOnce(Response.json({ address }))
      .mockResolvedValueOnce(Response.json({ items: [{ IPAddress: address, name: "frontend" }] }));
    vi.stubGlobal("fetch", fetcher);
    const cloud = new GkeBackends("example-project");
    expect(await cloud.forwardingRules("app-ip")).toEqual([
      { IPAddress: address, name: "frontend" },
    ]);
    // An unquoted IPv6 literal's `:` is AIP-160's `has` operator → HTTP 400 on live GCP.
    expect(new URL(fetcher.mock.calls[2]![0]).searchParams.get("filter")).toBe(
      `IPAddress = "${address}"`,
    );
  }
});

it("refuses a non-IP address value instead of splicing it into the filter", async () => {
  vi.stubEnv("KUBERNETES_SERVICE_HOST", "kubernetes");
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ access_token: "test-token" }))
    .mockResolvedValueOnce(Response.json({ address: '1.2.3.4" OR name = "x' }));
  vi.stubGlobal("fetch", fetcher);
  await expect(new GkeBackends("example-project").forwardingRules("app-ip")).rejects.toThrow(
    /non-IP address/,
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("keeps resolving url-maps past an unreadable target proxy (N27)", async () => {
  vi.stubEnv("KUBERNETES_SERVICE_HOST", "kubernetes");
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ access_token: "test-token" }))
    .mockResolvedValueOnce(Response.json({ address: "192.0.2.1" }))
    .mockResolvedValueOnce(
      Response.json({
        items: [
          { IPAddress: "192.0.2.1", name: "redirect", target: "global/targetHttpProxies/http" },
          { IPAddress: "192.0.2.1", name: "serving", target: "global/targetHttpsProxies/https" },
        ],
      }),
    )
    .mockResolvedValueOnce(new Response("denied", { status: 403 }))
    .mockResolvedValueOnce(Response.json({ urlMap: "global/urlMaps/app-map" }));
  vi.stubGlobal("fetch", fetcher);
  // Skipped, but reported: its url-map is not purged, so the caller must not claim completion.
  expect(await new GkeBackends("example-project").cdnUrlMaps("app-ip")).toEqual({
    urlMaps: ["app-map"],
    unreadable: [
      "targetHttpProxies/http (Compute global/targetHttpProxies/http returned HTTP 403)",
    ],
  });
});
