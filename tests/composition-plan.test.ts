import { describe, expect, it } from "vitest";
import {
  assertKubernetesServerVersion,
  canonicalCompositionPlanJson,
  fingerprintCompositionPlan,
  parseAndFingerprintCompositionPlan,
  parseAndVerifyCompositionPlan,
  parseCompositionPlan,
  type CompositionPlan,
} from "../src/composition-plan/index.js";

const TARGET_FINGERPRINT = `sha256:${"a".repeat(64)}`;

function basePlan(): Record<string, unknown> {
  return {
    apiVersion: "adapter-k8s.nextjs.org/v1alpha1",
    kind: "CompositionPlan",
    metadata: { releaseName: "test-app", namespace: "test-app", buildId: "build-123" },
    target: {
      fingerprint: TARGET_FINGERPRINT,
      identity: { kind: "unverified", requireExplicitConfirmation: true },
      access: { kind: "kubeconfig-current-context", requireExplicitConfirmation: true },
      registry: {
        repository: "ghcr.io/davidilie/test-app",
        authentication: { kind: "ambient-credentials" },
        digestLookup: { kind: "oci-distribution" },
      },
    },
    requirements: {
      kubernetes: {
        minimumVersion: "1.33.0",
        resources: [{ apiVersion: "v1", resource: "services", optional: false }],
      },
    },
    operations: {
      resources: { objects: [], readiness: [] },
      network: {
        podCidrs: { kind: "not-required" },
        nodeCidrs: { kind: "kubernetes-node-addresses", addressTypes: ["InternalIP"] },
        missingSourcePolicy: "fail",
      },
      cache: { kind: "none" },
      cdn: { kind: "none" },
      routing: {
        protocol: "envoy-ext-proc-v3",
        failurePolicy: "closed",
        dataplane: { kind: "external-ext-proc", transport: "h2c", readiness: [] },
      },
      cleanup: {
        kubernetes: { strategy: "adapter-release-v1", contributedObjects: [] },
        external: [],
        retained: [],
      },
      diagnostics: [],
      logs: [],
    },
  };
}

function addGkeTrafficExtension(raw: Record<string, unknown>) {
  const operations = raw.operations as Record<string, unknown>;
  const routing = operations.routing as Record<string, unknown>;
  const dataplane = routing.dataplane as Record<string, unknown>;
  const registration = {
    kind: "gcp-traffic-extension-v1",
    projectId: "sample-project",
    extensionName: "test-app-traffic-ext",
    addressName: "test-app-ip",
  };
  const readiness = {
    kind: "gcp-traffic-extension",
    projectId: "sample-project",
    extensionName: "test-app-traffic-ext",
    addressName: "test-app-ip",
    requireEveryForwardingRule: true,
  };
  const gatewayAddress = { type: "NamedAddress", value: "test-app-ip" };
  dataplane.transport = "tls";
  dataplane.readiness = [readiness];
  routing.registration = registration;
  const resources = operations.resources as Record<string, unknown>;
  resources.objects = [
    {
      apiVersion: "gateway.networking.k8s.io/v1",
      kind: "Gateway",
      resource: "gateways",
      metadata: { name: "test-app-gateway", namespace: "test-app" },
      body: { spec: { addresses: [gatewayAddress] } },
    },
  ];
  return { routing, registration, readiness, gatewayAddress };
}

function telemetrySource(id = "provider.nginx-ingress"): Record<string, unknown> {
  return {
    id,
    producer: { kind: "ingress-controller", name: "nginx-ingress" },
    owner: "operator",
    activation: {
      kind: "otel-operator",
      instrumentation: {
        apiVersion: "opentelemetry.io/v1alpha1",
        resource: "instrumentations",
        name: "nginx-ingress",
        namespace: "test-app",
      },
    },
    protocols: ["prometheus"],
    propagation: ["tracecontext"],
    signals: [
      {
        kind: "metric",
        name: "nginx_ingress_controller_requests",
        instrument: "counter",
        unit: "{request}",
      },
    ],
    workloads: [
      {
        kind: "kubernetes-object",
        object: {
          apiVersion: "apps/v1",
          resource: "deployments",
          name: "ingress-nginx-controller",
          namespace: "test-app",
        },
      },
    ],
    attributes: { "adapter_k8s.provider.name": "nginx-ingress" },
  };
}

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .reverse()
      .map(([key, entry]) => [key, reverseKeys(entry)]),
  );
}

describe("composition plan schema & compatibility", () => {
  it("parses a closed v1alpha1 plan with optional declarative telemetry while preserving legacy plan digests", () => {
    const legacy = basePlan() as unknown as CompositionPlan;
    const legacyDigest = fingerprintCompositionPlan(legacy);
    const parsedLegacy = parseAndVerifyCompositionPlan(legacy, legacyDigest);
    expect(parsedLegacy.apiVersion).toBe("adapter-k8s.nextjs.org/v1alpha1");
    expect(parsedLegacy.operations.routing).not.toHaveProperty("registration");
    expect(parsedLegacy.operations).not.toHaveProperty("telemetry");

    const withTelemetry = basePlan();
    (withTelemetry.operations as Record<string, unknown>).telemetry = [telemetrySource()];
    expect(parseCompositionPlan(withTelemetry).operations.telemetry).toEqual([telemetrySource()]);
  });

  it("validates GKE traffic-extension registration fields and cross-resource topology invariants", () => {
    const raw = basePlan();
    const { registration } = addGkeTrafficExtension(raw);
    expect(parseCompositionPlan(raw).operations.routing.registration).toEqual(registration);

    registration.extensionName = "Not Valid";
    expect(() => parseCompositionPlan(raw)).toThrow(/traffic extension name/i);
    registration.extensionName = "test-app-traffic-ext";
    registration.addressName = "9-invalid";
    expect(() => parseCompositionPlan(raw)).toThrow(/global address name/i);
    registration.addressName = "test-app-ip";
    registration.kind = "exec-provider-plugin";
    expect(() => parseCompositionPlan(raw)).toThrow(/unknown routing registration operation/i);

    const readinessMismatch = basePlan();
    addGkeTrafficExtension(readinessMismatch).readiness.extensionName = "different-traffic-ext";
    expect(() => parseCompositionPlan(readinessMismatch)).toThrow(
      /must declare readiness matching/i,
    );

    const crossProject = basePlan();
    addGkeTrafficExtension(crossProject);
    (crossProject.target as Record<string, unknown>).identity = {
      kind: "gke-resource",
      projectId: "cluster-project",
      clusterName: "test-app-cluster",
      location: { kind: "region", name: "us-central1" },
    };
    expect(() => parseCompositionPlan(crossProject)).toThrow(
      /cross-project GKE traffic-extension registration is not supported/i,
    );

    const disconnectedAddress = basePlan();
    addGkeTrafficExtension(disconnectedAddress).gatewayAddress.value = "different-ip";
    expect(() => parseCompositionPlan(disconnectedAddress)).toThrow(
      /requires exactly one Gateway NamedAddress "test-app-ip"/i,
    );
  });

  it("rejects unsafe GCP routing resource names across CDN and diagnostics", () => {
    const raw = basePlan();
    const operations = raw.operations as Record<string, unknown>;
    operations.cdn = {
      kind: "gcp-cloud-cdn",
      projectId: "sample-project",
      addressName: "--format=json",
      invalidation: "recorded-cache-tag-or-full-path",
      failurePolicy: "warn",
    };
    expect(() => parseCompositionPlan(raw)).toThrow(/global address name/i);

    operations.cdn = { kind: "none" };
    operations.diagnostics = [
      {
        kind: "gcp-traffic-extension",
        projectId: "sample-project",
        extensionName: "--format=json",
        addressName: "test-app-ip",
      },
    ];
    expect(() => parseCompositionPlan(raw)).toThrow(/traffic extension name/i);

    operations.diagnostics = [
      { kind: "gcp-global-address", projectId: "sample-project", name: "9-invalid" },
    ];
    expect(() => parseCompositionPlan(raw)).toThrow(/global address name/i);
  });

  it("rejects duplicate or malformed telemetry contributions", () => {
    const duplicate = basePlan();
    (duplicate.operations as Record<string, unknown>).telemetry = [
      telemetrySource(),
      telemetrySource(),
    ];
    expect(() => parseCompositionPlan(duplicate)).toThrow(/duplicate source id/i);

    const malformed = basePlan();
    const source = telemetrySource();
    (source.signals as Array<Record<string, unknown>>)[0]!.name = "bad metric name";
    (malformed.operations as Record<string, unknown>).telemetry = [source];
    expect(() => parseCompositionPlan(malformed)).toThrow(/invalid OpenTelemetry metric name/i);
  });

  it("rejects unknown fields, unknown operation kinds, and unsupported plan versions", () => {
    expect(() => parseCompositionPlan({ ...basePlan(), command: "sh" })).toThrow(
      /unknown field.*command/i,
    );

    const nested = basePlan();
    (nested.operations as Record<string, unknown>).cache = { kind: "none", command: "gcloud" };
    expect(() => parseCompositionPlan(nested)).toThrow(
      /operations\.cache.*unknown field.*command/i,
    );

    const badKind = basePlan();
    (badKind.operations as Record<string, unknown>).cache = {
      kind: "exec-provider-plugin",
      module: "./provider.mjs",
    };
    expect(() => parseCompositionPlan(badKind)).toThrow(
      /unknown cache operation "exec-provider-plugin"/i,
    );

    const badVersion = basePlan();
    badVersion.apiVersion = "adapter-k8s.nextjs.org/v2";
    expect(() => parseCompositionPlan(badVersion)).toThrow(/expected.*v1alpha1/i);
  });

  it("enforces the Kubernetes 1.33+ compatibility floor without a maximum across plan and server checks", () => {
    for (const version of ["1.33.0", "1.36.0"]) {
      const plan = basePlan();
      (plan.requirements as { kubernetes: { minimumVersion: string } }).kubernetes.minimumVersion =
        version;
      expect(() => parseCompositionPlan(plan)).not.toThrow();
    }
    const tooOld = basePlan();
    (tooOld.requirements as { kubernetes: { minimumVersion: string } }).kubernetes.minimumVersion =
      "1.32.9";
    expect(() => parseCompositionPlan(tooOld)).toThrow(/requires Kubernetes 1\.33\.0 or newer/i);

    expect(() => assertKubernetesServerVersion("v1.33.4+k3s1", "1.33.0")).not.toThrow();
    expect(() => assertKubernetesServerVersion("v1.35.1-gke.100", "1.33.0")).not.toThrow();
    expect(() => assertKubernetesServerVersion("v1.32.8", "1.33.0")).toThrow(
      /older than.*1\.33\.0/i,
    );
  });

  it("rejects cross-namespace readiness and dataplane references", () => {
    const readiness = basePlan();
    (
      (readiness.operations as Record<string, unknown>).resources as Record<string, unknown>
    ).readiness = [
      {
        kind: "kubernetes-service-endpoints",
        service: { name: "foreign", namespace: "other", port: 3000 },
        minimumReady: 1,
      },
    ];
    expect(() => parseCompositionPlan(readiness)).toThrow(
      /resources\.readiness.*namespace test-app/i,
    );

    const dataplane = basePlan();
    const routing = (dataplane.operations as Record<string, unknown>).routing as Record<
      string,
      unknown
    >;
    routing.protocol = "pool-local-v1";
    routing.dataplane = {
      kind: "portable-http-origin",
      service: { name: "origin", namespace: "other", port: 3000 },
      targetPool: "default",
      readiness: [],
    };
    expect(() => parseCompositionPlan(dataplane)).toThrow(
      /dataplane\.service\.namespace.*namespace test-app/i,
    );
  });

  it("validates Kubernetes Service DNS-label, DNS-subdomain, and API group names", () => {
    for (const badSvc of ["service.name", "1service"]) {
      const plan = basePlan();
      (
        (plan.operations as Record<string, unknown>).resources as Record<string, unknown>
      ).readiness = [
        {
          kind: "kubernetes-service-endpoints",
          service: { name: badSvc, namespace: "test-app", port: 3000 },
          minimumReady: 1,
        },
      ];
      expect(() => parseCompositionPlan(plan)).toThrow(/invalid Service name/i);
    }

    const badManifestSvc = basePlan();
    (
      (badManifestSvc.operations as Record<string, unknown>).resources as Record<string, unknown>
    ).objects = [
      {
        apiVersion: "v1",
        kind: "Service",
        resource: "services",
        metadata: { name: "1service", namespace: "test-app" },
        body: { spec: { ports: [{ port: 3000 }] } },
      },
    ];
    expect(() => parseCompositionPlan(badManifestSvc)).toThrow(/invalid Service name/i);

    for (const badSubdomain of ["bad..name", "bad.-name", `${"a".repeat(64)}.example`]) {
      const plan = basePlan();
      addGkeTrafficExtension(plan);
      const objects = (
        (plan.operations as Record<string, unknown>).resources as Record<string, unknown>
      ).objects as Array<Record<string, unknown>>;
      (objects[0]!.metadata as Record<string, unknown>).name = badSubdomain;
      expect(() => parseCompositionPlan(plan)).toThrow(/Kubernetes object name/i);
    }

    const badGroup = basePlan();
    (badGroup.requirements as { kubernetes: { resources: unknown[] } }).kubernetes.resources = [
      { apiVersion: "bad..group/v1", resource: "widgets", optional: false },
    ];
    expect(() => parseCompositionPlan(badGroup)).toThrow(/Kubernetes API group/i);
  });

  it("accepts empty label/annotation values and rejects malformed Kubernetes metadata keys/values", () => {
    const valid = basePlan();
    ((valid.operations as Record<string, unknown>).resources as Record<string, unknown>).objects = [
      {
        apiVersion: "v1",
        kind: "ConfigMap",
        resource: "configmaps",
        metadata: {
          name: "settings.example.com",
          namespace: "test-app",
          labels: { "example.com/optional": "" },
          annotations: { "example.com/note": "" },
        },
        body: { data: { enabled: "true" } },
      },
    ];
    expect(parseCompositionPlan(valid).operations.resources.objects[0]?.metadata).toMatchObject({
      labels: { "example.com/optional": "" },
      annotations: { "example.com/note": "" },
    });

    for (const [labels, pattern] of [
      [{ "bad key": "value" }, /qualified name/i],
      [{ "example.com/component": "bad/value" }, /label value/i],
    ] as const) {
      const invalid = basePlan();
      (
        (invalid.operations as Record<string, unknown>).resources as Record<string, unknown>
      ).objects = [
        {
          apiVersion: "v1",
          kind: "ConfigMap",
          resource: "configmaps",
          metadata: { name: "settings", namespace: "test-app", labels },
          body: { data: { enabled: "true" } },
        },
      ];
      expect(() => parseCompositionPlan(invalid)).toThrow(pattern);
    }
  });

  it("fingerprints are key-order invariant, change on semantic edits, and fail closed on digest mismatch", () => {
    const first = parseAndFingerprintCompositionPlan(basePlan());
    const reversed = parseAndFingerprintCompositionPlan(reverseKeys(basePlan()));
    expect(reversed.digest).toBe(first.digest);
    expect(canonicalCompositionPlanJson(reversed.plan)).toBe(
      canonicalCompositionPlanJson(first.plan),
    );

    const changed = basePlan();
    (
      (changed.operations as Record<string, unknown>).routing as Record<string, unknown>
    ).failurePolicy = "open";
    expect(fingerprintCompositionPlan(parseCompositionPlan(changed))).not.toBe(first.digest);

    expect(parseAndVerifyCompositionPlan(basePlan(), first.digest).metadata.buildId).toBe(
      "build-123",
    );
    expect(() => parseAndVerifyCompositionPlan(basePlan(), `sha256:${"0".repeat(64)}`)).toThrow(
      /digest mismatch.*refusing to execute/i,
    );
  });
});
