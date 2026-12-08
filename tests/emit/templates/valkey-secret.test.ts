import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertSafePemCertificate,
  renderValkeyEnv,
  renderValkeySecret,
  resolveCacheCa,
  VALKEY_AUTH_KEY,
  VALKEY_CA_KEY,
  VALKEY_URL_KEY,
} from "../../../src/emit/templates/valkey-secret.js";

describe("renderValkeySecret", () => {
  it("renders url only by default", () => {
    const yaml = renderValkeySecret({ releaseName: "my-app", url: "redis://10.0.0.1:6379" });
    expect(yaml).toContain(`${VALKEY_URL_KEY}: "redis://10.0.0.1:6379"`);
    expect(yaml).not.toContain(VALKEY_AUTH_KEY);
    expect(yaml).not.toContain(VALKEY_CA_KEY);
  });

  it("includes the AUTH string when provided", () => {
    const yaml = renderValkeySecret({
      releaseName: "my-app",
      url: "rediss://10.0.0.1:6379",
      password: "s3cr3t",
    });
    expect(yaml).toContain(`${VALKEY_AUTH_KEY}: "s3cr3t"`);
  });

  it("includes the server CA when provided (managed AUTH + in-transit encryption)", () => {
    const yaml = renderValkeySecret({
      releaseName: "my-app",
      url: "rediss://10.0.0.1:6379",
      password: "s3cr3t",
      ca: "-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----\n",
    });
    // JSON-quoted so the multi-line PEM survives as a single YAML scalar.
    expect(yaml).toContain(
      `${VALKEY_CA_KEY}: "-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----\\n"`,
    );
  });
});

describe("renderValkeyEnv", () => {
  it("injects VALKEY_URL / VALKEY_AUTH / VALKEY_CA_CERT as optional secret refs", () => {
    const env = renderValkeyEnv("my-app", "  ");
    for (const name of ["VALKEY_URL", "VALKEY_AUTH", "VALKEY_CA_CERT"]) {
      expect(env).toContain(`- name: ${name}`);
    }
    expect(env).toContain(`name: my-app-valkey`);
    expect(env).toContain(`key: ${VALKEY_CA_KEY}`);
    // Every ref is optional so a cache-less deploy never blocks pod startup.
    expect(env.match(/optional: true/g)).toHaveLength(3);
    expect(() => renderValkeyEnv("bad/release", "  ")).toThrow();
  });

  it("points all VALKEY_* secret refs at existingSecret when provided", () => {
    const env = renderValkeyEnv("my-app", "  ", "operator-valkey");
    expect(env.match(/name: "operator-valkey"/g)).toHaveLength(3);
    expect(env).not.toContain("my-app-valkey");
  });

  it("rejects unsafe existingSecret names at the point of consumption", () => {
    expect(() => renderValkeyEnv("my-app", "  ", "BAD_SECRET")).toThrow(/Invalid Secret name/);
  });
});

describe("assertSafePemCertificate / resolveCacheCa", () => {
  const samplePem = "-----BEGIN CERTIFICATE-----\nMIIBCg==\n-----END CERTIFICATE-----\n";
  let tmpDir: string | undefined;
  afterEach(() => {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it("accepts a PEM certificate string and rejects private keys and bare file paths", () => {
    expect(() => assertSafePemCertificate(samplePem)).not.toThrow();
    expect(() =>
      assertSafePemCertificate("-----BEGIN RSA PRIVATE KEY-----\nX\n-----END RSA PRIVATE KEY-----"),
    ).toThrow(/PRIVATE KEY/);
    expect(() => assertSafePemCertificate("./certs/ca.pem")).toThrow(
      /\{ file: "\.\/certs\/ca\.pem" \}/,
    );
    expect(() => assertSafePemCertificate("not-a-cert")).toThrow(/BEGIN CERTIFICATE/);
  });

  it("resolves inline PEM and relative { file } paths, failing on missing or non-PEM files", () => {
    expect(resolveCacheCa(undefined)).toBeUndefined();
    expect(resolveCacheCa(samplePem)).toBe(samplePem);

    tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-valkey-ca-"));
    writeFileSync(path.join(tmpDir, "ca.pem"), samplePem);
    writeFileSync(path.join(tmpDir, "bad.pem"), "not a pem");

    expect(resolveCacheCa({ file: "ca.pem" }, tmpDir)).toBe(samplePem);
    expect(() => resolveCacheCa({ file: "bad.pem" }, tmpDir)).toThrow(/BEGIN CERTIFICATE/);
    expect(() => resolveCacheCa({ file: "missing.pem" }, tmpDir)).toThrow(
      /Could not read cache\.ca file/,
    );
  });
});
