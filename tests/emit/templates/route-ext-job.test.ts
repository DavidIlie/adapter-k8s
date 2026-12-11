import { describe, it, expect } from "vitest";
import {
  renderRouteExtUpdateJob,
  routeExtJobName,
} from "../../../src/emit/templates/route-ext-update-job.js";
import {
  renderRouteExtConfigMap,
  routeExtDocumentDigest,
} from "../../../src/emit/templates/route-ext-configmap.js";

const makeChain = (
  extOverrides: Record<string, unknown> = {},
  chainOverrides: Record<string, unknown> = {},
) =>
  JSON.stringify(
    [
      {
        name: "nextjs-routing",
        matchCondition: { celExpression: "true" },
        ...chainOverrides,
        extensions: [
          {
            name: "routing-service",
            authority: "my-app-routing-service.default.svc.cluster.local",
            service: "projects/my-project/global/backendServices/my-app-routing-service",
            timeout: "5s",
            supportedEvents: ["REQUEST_HEADERS"],
            failOpen: false,
            ...extOverrides,
          },
        ],
      },
    ],
    null,
    2,
  );

describe("renderRouteExtUpdateJob", () => {
  const BASE = { releaseName: "my-app", projectId: "my-project", buildId: "abc123" };

  it("renders hardened Job with pinned cloud-sdk digest, Workload Identity SA, all-FR attachment, and N73 field checks", () => {
    const yaml = renderRouteExtUpdateJob(BASE);

    // Job basics, immutable cloud-sdk digest, no TTL (GitOps retains completed Job).
    expect(yaml).toContain("kind: Job");
    expect(yaml).toContain("gcloud service-extensions lb-traffic-extensions import");
    expect(yaml).toContain("my-app-traffic-ext");
    expect(yaml).toContain("my-app-routing-neg");
    expect(yaml).toContain("add-backend");
    expect(yaml).toMatch(/google-cloud-cli@sha256:[0-9a-f]{64}/);
    expect(yaml).toContain('kubernetes.io/arch: "{{ .Values.global.targetArchitecture }}"');
    expect(yaml).not.toContain("ttlSecondsAfterFinished:");
    expect(yaml).not.toContain("imagePullSecrets");

    // Hardened non-root pod with writable /tmp config home, keeping Workload Identity SA automounted.
    expect(yaml).toContain("serviceAccountName: my-app-deploy-sa");
    expect(yaml).not.toContain("automountServiceAccountToken: false");
    expect(yaml).toContain("runAsNonRoot: true");
    expect(yaml).toContain("runAsUser: 65534");
    expect(yaml).toContain("fsGroup: 65534");
    expect(yaml).toContain("type: RuntimeDefault");
    expect(yaml).toContain("allowPrivilegeEscalation: false");
    expect(yaml).toContain("readOnlyRootFilesystem: true");
    expect(yaml).toContain('drop: ["ALL"]');
    expect(yaml).toMatch(/- name: CLOUDSDK_CONFIG\n\s+value: \/tmp\/\.config\/gcloud/);
    expect(yaml).toMatch(/volumes:[\s\S]*?name: tmp\n\s+emptyDir: \{\}/);

    // P1/P2: attaches to ALL forwarding rules (no --limit=1 / HTTPS-only bypass) and exits 1 on absence.
    expect(yaml).not.toContain("--limit=1");
    expect(yaml).not.toContain("targetHttpsProxies");
    expect(yaml).toContain("FORWARDING_RULE_PLACEHOLDER");
    expect(yaml).toContain("fr_list");
    expect(yaml).toContain("exit 1");
    expect(yaml).not.toContain("Skipping traffic extension");
    expect(yaml).toContain("only ${ATTACHED:-0}/$ZC zonal NEG(s) attached");

    // N73: verifies service, authority, and extension name before privileged import, with valid BRE sed.
    expect(yaml).toContain('EXPECT_DIGEST=""');
    expect(yaml).toContain(
      'EXPECT_SERVICE="projects/my-project/global/backendServices/my-app-routing-service"',
    );
    expect(yaml).toContain(
      'EXPECT_AUTHORITY="my-app-routing-service.{{ .Release.Namespace }}.svc.cluster.local"',
    );
    expect(yaml).toContain(`sed -n 's/^ *service: *"\\(.*\\)" *$/\\1/p' "$WORK_DIR/ext.yaml"`);
    expect(yaml).toContain(`sed -n 's/^ *authority: *"\\(.*\\)" *$/\\1/p' "$WORK_DIR/ext.yaml"`);
    expect(yaml).toContain(`grep -q '^name: "my-app-traffic-ext"$' "$WORK_DIR/ext.yaml"`);
    expect(yaml).toContain("Refusing to import");
    const importIdx = yaml.indexOf("lb-traffic-extensions import");
    for (const guard of [
      'if [ "$GOT_SERVICE" != "$EXPECT_SERVICE" ]',
      'if [ "$GOT_AUTHORITY" != "$EXPECT_AUTHORITY" ]',
    ]) {
      const idx = yaml.indexOf(guard);
      expect(idx).toBeGreaterThan(-1);
      expect(idx).toBeLessThan(importIdx);
    }
  });

  it("supports plan-selected extension/address names and imagePullSecrets", () => {
    const yaml = renderRouteExtUpdateJob({
      ...BASE,
      projectId: "routing-project",
      extensionName: "custom-traffic-ext",
      addressName: "custom-frontend-ip",
      pullSecrets: ["docker-regcred"],
    });
    expect(yaml).toContain("gcloud compute addresses describe custom-frontend-ip");
    expect(yaml).toMatch(/lb-traffic-extensions import\s+custom-traffic-ext/);
    expect(yaml).toContain("--project=routing-project");
    expect(yaml).not.toContain("my-app-traffic-ext");
    expect(yaml).not.toContain("my-app-ip");
    expect(yaml).toMatch(
      /serviceAccountName: my-app-deploy-sa\n\s+imagePullSecrets:\n\s+- name: "docker-regcred"\n/,
    );
  });

  it("derives collision-resistant <=63-char DNS-safe job names and annotates full buildId", () => {
    const buildId = "jpY1GCvqshOHB9PiQlgyf";
    const name = routeExtJobName("my-app", buildId);
    const yaml = renderRouteExtUpdateJob({ ...BASE, buildId });
    expect(name).toBe("my-app-route-ext-ca7026fd6961");
    expect(name.length).toBeLessThanOrEqual(63);
    expect(yaml).toContain(`name: ${name}`);
    expect(yaml).toContain(`adapter-k8s.dev/build-id: "${buildId}"`);

    const longRelease = "a".repeat(40);
    const a = routeExtJobName(longRelease, "aaaaaaaaaaaabbbb");
    const b = routeExtJobName(longRelease, "aaaaaaaaaaaacccc");
    expect(a).not.toBe(b);
    expect(a).toHaveLength(63);
    expect(routeExtJobName("my-app", "Feature/Branch_X.Y")).toMatch(
      /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/,
    );
  });

  // S9 (SECURITY): whole-document digest closes forwardingRule/CEL tampering that field checks miss.
  it("S9: pins mounted ConfigMap to SHA-256 digest covering CEL and requires forwarding-rule placeholder", () => {
    renderRouteExtConfigMap({ releaseName: "my-app", extensionChainJson: makeChain() });
    const digest = routeExtDocumentDigest();
    expect(digest).toMatch(/^[a-f0-9]{64}$/);

    const job = renderRouteExtUpdateJob({ ...BASE, documentDigest: digest });
    expect(job).toContain(`EXPECT_DIGEST="${digest}"`);
    expect(job).toContain('sha256sum "$WORK_DIR/route-extension.yaml"');
    expect(job).toContain("the mounted ConfigMap was modified after render");
    expect(job).toContain(`grep -q 'FORWARDING_RULE_PLACEHOLDER' "$WORK_DIR/route-extension.yaml"`);
    expect(job).toContain("forwarding rules must come from this Job's own");

    // Mutating CEL (same service/authority/name) must produce a different digest.
    renderRouteExtConfigMap({
      releaseName: "my-app",
      extensionChainJson: makeChain({}, { matchCondition: { celExpression: "false" } }),
    });
    expect(routeExtDocumentDigest()).not.toBe(digest);
  });

  it("rejects injection and malformed inputs at the template boundary", () => {
    expect(() => renderRouteExtUpdateJob({ ...BASE, documentDigest: "not-a-digest" })).toThrow(
      /Invalid Traffic Extension document digest/,
    );
    for (const releaseName of ['foo";rm -rf /;"', "-my-app", "my-app-"]) {
      expect(() => renderRouteExtUpdateJob({ ...BASE, releaseName })).toThrow(
        /Invalid releaseName/,
      );
    }
    expect(() => renderRouteExtUpdateJob({ ...BASE, buildId: 'abc"123' })).toThrow(
      /Invalid buildId/,
    );
    expect(() => renderRouteExtUpdateJob({ ...BASE, projectId: 'p";curl evil"' })).toThrow(
      /Invalid projectId/,
    );
    expect(() => renderRouteExtUpdateJob({ ...BASE, pullSecrets: ["Bad Name"] })).toThrow(
      /Invalid Secret name/,
    );
  });
});

describe("renderRouteExtConfigMap (N67)", () => {
  it("renders ConfigMap with single-quoted CEL round-trip and explicit failOpen policy", () => {
    const celExpression = "!(request.path == '/o\\'brien.txt')";
    const closed = renderRouteExtConfigMap({
      releaseName: "my-app",
      extensionChainJson: makeChain({ failOpen: false }, { matchCondition: { celExpression } }),
    });

    expect(closed).toContain("kind: ConfigMap");
    expect(closed).toContain("route-extension.yaml");
    expect(closed).toContain("loadBalancingScheme: EXTERNAL_MANAGED");
    expect(closed).toContain("my-app-traffic-ext");
    expect(closed).toContain("failOpen: false");

    // Single-quoted YAML escapes ' as '' so CEL \' round-trips cleanly.
    const match = closed.match(/^ +celExpression: '((?:[^']|'')*)'$/m);
    expect(match).not.toBeNull();
    expect(match![1]!.replace(/''/g, "'")).toBe(celExpression);
    expect(closed).not.toContain(`celExpression: "${celExpression}"`);

    const open = renderRouteExtConfigMap({
      releaseName: "my-app",
      extensionChainJson: makeChain({ failOpen: true }),
    });
    expect(open).toContain("failOpen: true");
  });

  it("N67: rejects missing/non-boolean failOpen and chain/extension cardinality mismatches", () => {
    const missingFailOpen = JSON.parse(makeChain());
    delete missingFailOpen[0].extensions[0].failOpen;
    expect(() =>
      renderRouteExtConfigMap({
        releaseName: "my-app",
        extensionChainJson: JSON.stringify(missingFailOpen),
      }),
    ).toThrow(/missing a boolean `failOpen`/);

    expect(() =>
      renderRouteExtConfigMap({
        releaseName: "my-app",
        extensionChainJson: makeChain({ failOpen: "true" }),
      }),
    ).toThrow(/missing a boolean `failOpen`/);

    const twoChains = JSON.parse(makeChain());
    twoChains.push(JSON.parse(makeChain())[0]);
    expect(() =>
      renderRouteExtConfigMap({
        releaseName: "my-app",
        extensionChainJson: JSON.stringify(twoChains),
      }),
    ).toThrow(/exactly one chain/);

    expect(() =>
      renderRouteExtConfigMap({ releaseName: "my-app", extensionChainJson: "[]" }),
    ).toThrow(/exactly one chain/);

    const twoExts = JSON.parse(makeChain());
    twoExts[0].extensions.push({ ...twoExts[0].extensions[0], name: "second" });
    expect(() =>
      renderRouteExtConfigMap({
        releaseName: "my-app",
        extensionChainJson: JSON.stringify(twoExts),
      }),
    ).toThrow(/exactly one extension/);
  });

  it("N67: rejects YAML scalar breakouts in releaseName, extension/chain fields, and forwardingRule", () => {
    expect(() =>
      renderRouteExtConfigMap({ releaseName: 'x"\nfoo: bar', extensionChainJson: makeChain() }),
    ).toThrow(/Invalid releaseName/);

    const payload = 'x"\n        failOpen: true\n        _pad: "';
    for (const field of ["authority", "service", "timeout", "name"] as const) {
      expect(() =>
        renderRouteExtConfigMap({
          releaseName: "my-app",
          extensionChainJson: makeChain({ [field]: payload }),
        }),
      ).toThrow(/Unsafe extension-chains\.json/);
    }
    expect(() =>
      renderRouteExtConfigMap({
        releaseName: "my-app",
        extensionChainJson: makeChain({}, { name: payload }),
      }),
    ).toThrow(/Unsafe extension-chains\.json chain name/);

    expect(() =>
      renderRouteExtConfigMap({
        releaseName: "my-app",
        extensionChainJson: makeChain(),
        forwardingRule: 'fr"\nextensionChains: []',
      }),
    ).toThrow(/Unsafe forwardingRule/);
  });
});
