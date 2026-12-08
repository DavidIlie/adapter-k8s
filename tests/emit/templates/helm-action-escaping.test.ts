// tests/emit/templates/helm-action-escaping.test.ts
//
// S5 (SECURITY). Everything under a chart's `templates/` directory is evaluated by Helm's Go
// template engine BEFORE the YAML is parsed. The routing manifest and the Valkey AUTH string
// are OPAQUE payloads embedded verbatim there — the manifest is built from the app's own
// `next.config` (headers/rewrites/redirects/matchers) — and `JSON.stringify` does not touch
// braces. So a response-header value of `{{ ... }}` was EXECUTED at `helm upgrade` time with
// the deployer's credentials, and `{{ lookup "v1" "Secret" … }}` reads a cluster Secret whose
// value handler.ts/dispatch.ts then serve as a response header.
//
// These tests render with REAL helm, because the whole finding is about what helm does with
// the file — a string assertion alone could not tell an escaped `{{` from an evaluated one.
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildHelmUpgradeArgs } from "../../../src/cli/deploy.js";
import { renderCutoverJob } from "../../../src/emit/templates/cutover-job.js";
import { renderRouteExtUpdateJob } from "../../../src/emit/templates/route-ext-update-job.js";
import { renderConfigMap } from "../../../src/emit/templates/configmap.js";
import { renderInternalSecret } from "../../../src/emit/templates/internal-secret.js";
import { renderRouteExtConfigMap } from "../../../src/emit/templates/route-ext-configmap.js";
import { escapeHelmActions } from "../../../src/emit/templates/utils.js";

function helmAvailable(): boolean {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

/** Render one templates/ file with real helm and return stdout (or the error text). */
function helmRender(
  fileBody: string,
  values = "",
  args: string[] = [],
): { ok: boolean; out: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "helm-escape-"));
  try {
    mkdirSync(path.join(dir, "templates"));
    writeFileSync(path.join(dir, "Chart.yaml"), "apiVersion: v2\nname: p\nversion: 0.0.0\n");
    writeFileSync(path.join(dir, "values.yaml"), values);
    writeFileSync(path.join(dir, "templates", "obj.yaml"), fileBody);
    try {
      return {
        ok: true,
        out: execFileSync("helm", ["template", "p", dir, ...args], { encoding: "utf8" }),
      };
    } catch (err) {
      const e = err as { stderr?: Buffer | string; message?: string };
      return { ok: false, out: String(e.stderr ?? e.message ?? "") };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("escapeHelmActions", () => {
  it("leaves text with no template action untouched (byte-identical)", () => {
    for (const v of ["", "plain", '{"a":1}', "a { b } c", "}}"]) {
      expect(escapeHelmActions(v)).toBe(v);
    }
  });

  it("rewrites every `{{`, not just the first", () => {
    expect(escapeHelmActions("{{a}} {{b}}")).toBe('{{ "{{" }}a}} {{ "{{" }}b}}');
  });
});

describe.skipIf(!helmAvailable())("real helm: opaque chart data is inert (S5)", () => {
  it("REGRESSION: an unescaped action in a ConfigMap value is executed by helm", () => {
    // The vulnerability itself, rendered — this is what the fix has to prevent. Built by
    // hand (not through renderConfigMap) so the assertion cannot silently pass if the
    // escaping is removed from the renderer.
    const body =
      "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: probe\ndata:\n" +
      '  routing-manifest.json: |\n    {\n      "value": "{{ mul 7 6 }}"\n    }\n';
    const { ok, out } = helmRender(body);
    expect(ok).toBe(true);
    expect(out).toContain('"42"'); // evaluated — the primitive is real
  });

  it("renderConfigMap emits the action as LITERAL TEXT", () => {
    const manifest = JSON.stringify(
      {
        headers: [
          { key: "x-arith", value: "{{ mul 7 6 }}" },
          { key: "x-lookup", value: '{{ index (lookup "v1" "Secret" "ns" "n").data "token" }}' },
        ],
      },
      null,
      2,
    );
    const { ok, out } = helmRender(
      renderConfigMap({
        name: "routing-manifest",
        releaseName: "nextjs",
        data: { "routing-manifest.json": manifest },
      }),
    );
    expect(ok).toBe(true);
    // Rendered output is byte-identical to what the app configured…
    expect(out).toContain("{{ mul 7 6 }}");
    // (the inner quotes arrive JSON-escaped, which is exactly how they were configured)
    expect(out).toContain('{{ index (lookup \\"v1\\" \\"Secret\\" \\"ns\\" \\"n\\").data');
    // …and nothing was evaluated.
    expect(out).not.toContain('"42"');
  });

  it("keeps null-like build identifiers in the rendered values", () => {
    const upgrade = buildHelmUpgradeArgs({
      releaseName: "my-app",
      chartPath: "unused",
      registry: "registry.example.com/my-app",
      buildId: "null",
      previousBuildId: null,
    });
    const settings = upgrade.flatMap((arg, index) =>
      arg === "--set-string" ? [arg, upgrade[index + 1]!] : [],
    );
    const { ok, out } = helmRender(
      renderConfigMap({ releaseName: "my-app", name: "probe", data: { existing: "probe" } }) +
        "  build: {{ .Values.build.id | quote }}\n" +
        "  selector: {{ .Values.activeBuildId | quote }}\n",
      "",
      settings,
    );
    expect(ok).toBe(true);
    expect(out).toContain('build: "null"');
    expect(out).toContain('selector: "null"');
  });

  it("retains the completed registration Job with or without the cutover Job", () => {
    const job = renderRouteExtUpdateJob({
      releaseName: "my-app",
      projectId: "my-project",
      buildId: "buildn",
    });
    const base = "global:\n  targetArchitecture: amd64\n";
    const gitops = helmRender(job, `${base}cutover:\n  mode: job\n`);
    const imperative = helmRender(job, base);
    expect(gitops.ok).toBe(true);
    expect(gitops.out).not.toContain("ttlSecondsAfterFinished");
    expect(imperative.ok).toBe(true);
    expect(imperative.out).not.toContain("ttlSecondsAfterFinished:");
  });

  it("renders distinct valid names for long force-promoted cutover Jobs", () => {
    const job = renderCutoverJob({ releaseName: "a".repeat(40), buildId: "buildn" });
    const { ok, out } = helmRender(
      job,
      "cutover:\n  mode: job\n  forcePromotion: true\n  image: example.com/cutover:latest\n",
    );
    expect(ok).toBe(true);
    expect(out.match(/^  name: ([a-z0-9-]+-force)$/m)?.[1]).toHaveLength(63);
  });

  it("keeps the Traffic Extension document and chain JSON literal", () => {
    const chain = JSON.stringify([
      {
        name: "nextjs-routing",
        matchCondition: { celExpression: "request.path == '/{{ mul 7 6 }}'" },
        extensions: [
          {
            name: "routing-service",
            authority: "nextjs-routing-service.default.svc.cluster.local",
            service: "projects/p-123456/global/backendServices/nextjs-routing-service",
            timeout: "5s",
            failOpen: false,
          },
        ],
      },
    ]);
    const { ok, out } = helmRender(
      renderRouteExtConfigMap({ releaseName: "nextjs", extensionChainJson: chain }),
    );
    expect(ok).toBe(true);
    expect(out).toContain(chain);
    expect(out.match(/\{\{ mul 7 6 \}\}/g)).toHaveLength(2);
  });

  it("the Secret template is inert too (its value comes from gcloud output)", () => {
    const { ok, out } = helmRender(
      renderInternalSecret({ releaseName: "nextjs", buildId: "abc123", secret: "{{ mul 7 6 }}" }),
    );
    expect(ok).toBe(true);
    expect(out).toContain("{{ mul 7 6 }}");
    expect(out).not.toContain("42");
  });

  it("a value that legitimately contains braces survives unchanged", () => {
    // Escaping (not rejecting) is the point: `{{` in an app's own config is legal and must
    // not fail the build or come out mangled.
    const css = "{{--brand}} and {{--accent}}";
    const { ok, out } = helmRender(
      renderConfigMap({ name: "c", releaseName: "nextjs", data: { "k.json": css } }),
    );
    expect(ok).toBe(true);
    expect(out).toContain(css);
  });
});
