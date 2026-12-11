// tests/cli/cdn-invalidate.test.ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveCdnUrlMaps,
  invalidateCdnBuildTag,
  type Runner,
} from "../../src/cli/cdn-invalidate.js";
import { cdnTagForBuildId } from "../../src/cdn-tags.js";

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr = "boom") => ({ exitCode: 1, stdout: "", stderr });

/** A Runner driven by a route table keyed on a substring of the joined args. */
function fakeRunner(routes: Array<[string, ReturnType<typeof ok>]>): {
  run: Runner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const run: Runner = async (_cmd, args) => {
    calls.push(args);
    const j = args.join(" ");
    for (const [needle, res] of routes) if (j.includes(needle)) return res;
    return fail("unexpected: " + j);
  };
  return { run, calls };
}

describe("resolveCdnUrlMaps", () => {
  it("N27: resolves and deduplicates every http/https url-map behind the release IP, tolerating one unreadable proxy", async () => {
    const dual = fakeRunner([
      ["addresses describe", ok("34.1.2.3")],
      [
        "forwarding-rules list",
        ok(
          ".../targetHttpProxies/rel-http\n.../targetHttpsProxies/rel-https\n.../targetHttpsProxies/rel-https-2\n",
        ),
      ],
      ["target-http-proxies describe", ok(".../urlMaps/rel-redirect-map")],
      ["target-https-proxies describe", ok(".../urlMaps/rel-main-map")],
    ]);
    expect(await resolveCdnUrlMaps("proj", "rel", dual.run)).toEqual([
      "rel-redirect-map",
      "rel-main-map",
    ]);

    const partial = fakeRunner([
      ["addresses describe", ok("34.1.2.3")],
      [
        "forwarding-rules list",
        ok(".../targetHttpProxies/rel-http\n.../targetHttpsProxies/rel-https\n"),
      ],
      ["target-http-proxies describe", fail("permission denied")],
      ["target-https-proxies describe", ok(".../urlMaps/rel-main-map")],
    ]);
    expect(await resolveCdnUrlMaps("proj", "rel", partial.run)).toEqual(["rel-main-map"]);
  });

  it("returns empty when address, forwarding rules, proxy describe, or target type cannot be resolved", async () => {
    expect(
      await resolveCdnUrlMaps("proj", "rel", fakeRunner([["addresses describe", fail()]]).run),
    ).toEqual([]);

    expect(
      await resolveCdnUrlMaps(
        "proj",
        "rel",
        fakeRunner([
          ["addresses describe", ok("34.1.2.3")],
          ["forwarding-rules list", fail()],
        ]).run,
      ),
    ).toEqual([]);

    const unknown = fakeRunner([
      ["addresses describe", ok("34.1.2.3")],
      ["forwarding-rules list", ok("https://www.googleapis.com/x/targetGrpcProxies/rel-proxy")],
    ]);
    expect(await resolveCdnUrlMaps("proj", "rel", unknown.run)).toEqual([]);
    expect(
      unknown.calls.some(
        (c) => c.join(" ").includes("describe") && c.join(" ").includes("rel-proxy"),
      ),
    ).toBe(false);

    expect(
      await resolveCdnUrlMaps(
        "proj",
        "rel",
        fakeRunner([
          ["addresses describe", ok("34.1.2.3")],
          ["forwarding-rules list", ok(".../targetHttpProxies/rel-proxy")],
          ["target-http-proxies describe", fail()],
        ]).run,
      ),
    ).toEqual([]);
  });
});

describe("invalidateCdnBuildTag", () => {
  let dir: string;
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);
  const happyRoutes: Array<[string, ReturnType<typeof ok>]> = [
    ["addresses describe", ok("34.1.2.3")],
    ["forwarding-rules list", ok(".../targetHttpsProxies/p")],
    ["target-https-proxies describe", ok(".../urlMaps/um")],
    ["invalidate-cdn-cache", ok("Completed invalidation")],
  ];

  beforeEach(() => {
    dir = path.join(os.tmpdir(), `cdn-inv-${Date.now()}-${Math.random()}`);
    mkdirSync(dir, { recursive: true });
    logs.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const invalidateCall = (calls: string[][]) =>
    calls.find((c) => c.includes("invalidate-cdn-cache"));

  it("M13: invalidates the recorded tag synchronously with a 10-minute timeout (never guessing current derivation)", async () => {
    writeFileSync(
      path.join(dir, "cdn-invalidation.json"),
      JSON.stringify({ invalidateOnDeploy: true }),
    );
    const recorded = `build-${"ab".repeat(32)}`;
    expect(recorded).not.toBe(cdnTagForBuildId("old42"));

    const calls: string[][] = [];
    const seenOpts: Array<{ timeoutMs?: number }> = [];
    const run: Runner = async (_cmd, args, opts) => {
      calls.push(args);
      const j = args.join(" ");
      if (j.includes("invalidate-cdn-cache")) {
        seenOpts.push(opts ?? {});
        return ok("Completed invalidation");
      }
      if (j.includes("addresses describe")) return ok("34.1.2.3");
      if (j.includes("forwarding-rules list")) return ok(".../targetHttpsProxies/p");
      if (j.includes("target-https-proxies describe")) return ok(".../urlMaps/um");
      return fail("unexpected: " + j);
    };

    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      recordedTag: recorded,
      run,
      log,
    });

    const call = invalidateCall(calls)!;
    expect(call).toEqual(expect.arrayContaining([`--tags=${recorded}`, "um"]));
    expect(call).not.toContain("--async");
    expect(call.join(" ")).not.toContain(cdnTagForBuildId("old42"));
    expect(call.join(" ")).not.toContain("--path");
    expect(seenOpts).toEqual([{ timeoutMs: 10 * 60 * 1000 }]);
  });

  it("M13: falls back to full --path=/* purge when recordedTag is missing or malformed (never splicing untrusted tags)", async () => {
    const missing = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run: missing.run,
      log,
    });
    const missingCall = invalidateCall(missing.calls)!;
    expect(missingCall).toContain("--path=/*");
    expect(missingCall.join(" ")).not.toContain("--tags");
    expect(missingCall.join(" ")).not.toContain(cdnTagForBuildId("old42"));
    expect(logs.some((l) => /full purge/.test(l))).toBe(true);

    logs.length = 0;
    const malformed = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      recordedTag: "build-XYZ,evil-tag",
      run: malformed.run,
      log,
    });
    const malformedCall = invalidateCall(malformed.calls)!;
    expect(malformedCall).toContain("--path=/*");
    expect(malformedCall.join(" ")).not.toContain("evil");
    expect(logs.some((l) => /malformed/.test(l))).toBe(true);
  });

  it("N27: purges every url-map behind the IP and continues non-fatally if one map fails", async () => {
    const makeMultiRunner = (failRedirect: boolean) => {
      const invalidated: string[] = [];
      const run: Runner = async (_cmd, args) => {
        const j = args.join(" ");
        if (j.includes("addresses describe")) return ok("34.1.2.3");
        if (j.includes("forwarding-rules list")) {
          return ok(".../targetHttpProxies/rel-http\n.../targetHttpsProxies/rel-https\n");
        }
        if (j.includes("target-http-proxies describe")) return ok(".../urlMaps/rel-redirect-map");
        if (j.includes("target-https-proxies describe")) return ok(".../urlMaps/rel-main-map");
        if (j.includes("invalidate-cdn-cache")) {
          const map = args[args.indexOf("invalidate-cdn-cache") + 1]!;
          invalidated.push(map);
          return failRedirect && map === "rel-redirect-map" ? fail("quota") : ok("done");
        }
        return fail("unexpected: " + j);
      };
      return { run, invalidated };
    };

    const allOk = makeMultiRunner(false);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run: allOk.run,
      log,
    });
    expect(allOk.invalidated).toEqual(["rel-redirect-map", "rel-main-map"]);
    expect(logs.some((l) => /invalidation complete .*2 url-maps/.test(l))).toBe(true);

    logs.length = 0;
    const partialFail = makeMultiRunner(true);
    await expect(
      invalidateCdnBuildTag({
        projectId: "proj-12345",
        releaseName: "rel",
        outputDir: dir,
        buildId: "old42",
        run: partialFail.run,
        log,
      }),
    ).resolves.toBeUndefined();
    expect(partialFail.invalidated).toEqual(["rel-redirect-map", "rel-main-map"]);
    expect(logs.some((l) => /failed for rel-redirect-map/.test(l))).toBe(true);
    expect(logs.some((l) => /invalidation complete/.test(l))).toBe(false);
  });

  it("F3: reports an unreadable proxy and never claims the purge is complete", async () => {
    const run = fakeRunner([
      ["addresses describe", ok("34.1.2.3")],
      [
        "forwarding-rules list",
        ok(".../targetHttpProxies/rel-http\n.../targetHttpsProxies/rel-https\n"),
      ],
      ["target-http-proxies describe", ok(".../urlMaps/rel-redirect-map")],
      ["target-https-proxies describe", fail("HTTP 503 backendError")],
      ["invalidate-cdn-cache", ok("Completed invalidation")],
    ]).run;

    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    const out = logs.join("\n");
    expect(out).toMatch(
      /INCOMPLETE: could not read 1 target proxy .*target-https-proxies\/rel-https \(HTTP 503 backendError\)/,
    );
    expect(out).toContain("PARTIAL: 1 url-map invalidated, 1 target proxy unreadable");
    expect(out).not.toContain("complete ✓");
  });

  it("L14/S21: strips terminal control sequences from captured gcloud stderr", async () => {
    const { run } = fakeRunner([
      ...happyRoutes.slice(0, 3),
      ["invalidate-cdn-cache", fail("\x1b[2Jforged\x07 \x1b[31mERROR\x1b[0m")],
    ]);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run,
      log,
    });
    const all = logs.join("\n");
    expect(all).toContain("CDN invalidation failed");
    expect(all).toContain("forged");
    // oxlint-disable-next-line no-control-regex -- asserting control chars are GONE
    expect(all).not.toMatch(/\x1b|\x07/);
  });

  it("skips when buildId is absent, sidecar opts out, or url-map cannot be resolved, and defaults ON on malformed sidecar", async () => {
    const noBuild = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: undefined,
      run: noBuild.run,
      log,
    });
    expect(invalidateCall(noBuild.calls)).toBeUndefined();

    writeFileSync(
      path.join(dir, "cdn-invalidation.json"),
      JSON.stringify({ invalidateOnDeploy: false }),
    );
    const optOut = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run: optOut.run,
      log,
    });
    expect(invalidateCall(optOut.calls)).toBeUndefined();

    writeFileSync(path.join(dir, "cdn-invalidation.json"), "{not json");
    const malformedSidecar = fakeRunner(happyRoutes);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run: malformedSidecar.run,
      log,
    });
    expect(invalidateCall(malformedSidecar.calls)).toBeDefined();

    const noMap = fakeRunner([["addresses describe", fail()]]);
    await invalidateCdnBuildTag({
      projectId: "proj-12345",
      releaseName: "rel",
      outputDir: dir,
      buildId: "old42",
      run: noMap.run,
      log,
    });
    expect(invalidateCall(noMap.calls)).toBeUndefined();
    expect(logs.some((l) => /could not resolve ANY url-map/.test(l))).toBe(true);
  });
});
