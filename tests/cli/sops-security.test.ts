// tests/cli/sops-security.test.ts
//
// Hermetic regression tests for SOPS security findings (Slice 0a′):
//  - assertSafeAgeRecipient NEVER echoes supplied private/plugin/malformed values
//  - assertSopsEncryptedSecretYaml fails closed on cleartext or encrypted identity fields;
//                withPreservedFile preserves existing secrets across real-basename preflight probes
//  - extractNormalizedSopsPolicy detects recipient/key-group/policy rotations
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertSafeAgeRecipient } from "../../src/cli/emit.js";
import {
  assertSopsEncryptedSecretYaml,
  extractNormalizedSopsPolicy,
  withPreservedFile,
} from "../../src/cli/sops-yaml.js";

describe("assertSafeAgeRecipient redacts every invalid value", () => {
  const MARKER = "SYNTHETIC_SECRET_MARKER_987654321";

  const badInputs: Array<{ name: string; value: string; pattern: RegExp }> = [
    {
      name: "bare private key",
      value: `AGE-SECRET-KEY-1${MARKER}`,
      pattern: /age PRIVATE key/i,
    },
    {
      name: "leading whitespace before private key",
      value: `   \tAGE-SECRET-KEY-1${MARKER}`,
      pattern: /age PRIVATE key/i,
    },
    {
      name: "pasted multiline age key file",
      value: `# created: 2026-01-01T00:00:00Z\n# public key: age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq\nAGE-SECRET-KEY-1${MARKER}\n`,
      pattern: /age PRIVATE key/i,
    },
    {
      name: "age plugin identity",
      value: `AGE-PLUGIN-YUBIKEY-1${MARKER}`,
      pattern: /plugin identity/i,
    },
    {
      name: "whitespace-padded lowercase plugin identity",
      value: `  age-plugin-fido2-${MARKER}`,
      pattern: /plugin identity/i,
    },
    {
      name: "arbitrary malformed value / PEM key",
      value: `-----BEGIN PRIVATE KEY-----\n${MARKER}\n-----END PRIVATE KEY-----`,
      pattern: /redacted/i,
    },
  ];

  for (const { name, value, pattern } of badInputs) {
    it(`rejects ${name} without echoing any part of the supplied secret`, () => {
      let thrown: unknown;
      try {
        assertSafeAgeRecipient(value);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).toMatch(pattern);
      expect(message).not.toContain(MARKER);
      expect(message).not.toContain(value.trim());
    });
  }

  it("accepts a valid 62-char Bech32 public age recipient", () => {
    expect(() =>
      assertSafeAgeRecipient("age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"),
    ).not.toThrow();
  });
});

describe("assertSopsEncryptedSecretYaml fails closed on cleartext or encrypted identity", () => {
  const plaintext = [
    "apiVersion: v1",
    "kind: Secret",
    "metadata:",
    "  name: demo-ihs-build1",
    "type: Opaque",
    "stringData:",
    '  secret: "TOP_SECRET_VALUE"',
    '  auth: "ANOTHER_SECRET"',
  ].join("\n");

  const validEncrypted = [
    "apiVersion: v1",
    "kind: Secret",
    "metadata:",
    "    name: demo-ihs-build1",
    "type: Opaque",
    "stringData:",
    "    secret: ENC[AES256_GCM,data:abc,iv:def,tag:ghi,type:str]",
    "    auth: ENC[AES256_GCM,data:jkl,iv:mno,tag:pqr,type:str]",
    "sops:",
    "    age:",
    "        - recipient: age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
    "          enc: |",
    "            -----BEGIN AGE ENCRYPTED FILE-----",
    "            AAAA",
    "            -----END AGE ENCRYPTED FILE-----",
    "    encrypted_regex: ^(data|stringData)$",
    "    mac: ENC[AES256_GCM,data:mac,iv:iv,tag:tag,type:str]",
    "    version: 3.12.1",
  ].join("\n");

  it("accepts properly encrypted Secret YAML with readable identity fields", () => {
    expect(() =>
      assertSopsEncryptedSecretYaml(validEncrypted, plaintext, "internal-secret.sops.yaml"),
    ).not.toThrow();
  });

  it("rejects output with sops block when stringData is left in cleartext (and never echoes secret)", () => {
    const cleartextWithSops = validEncrypted.replace(
      "secret: ENC[AES256_GCM,data:abc,iv:def,tag:ghi,type:str]",
      'secret: "TOP_SECRET_VALUE"',
    );
    let err: Error | null = null;
    try {
      assertSopsEncryptedSecretYaml(cleartextWithSops, plaintext, "internal-secret.sops.yaml");
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(err!.message).toContain("stringData.secret");
    expect(err!.message).toMatch(/UNENCRYPTED/i);
    expect(err!.message).not.toContain("TOP_SECRET_VALUE");
  });

  it("rejects output where metadata.name or apiVersion/kind were encrypted", () => {
    const encryptedMetadata = validEncrypted.replace(
      "name: demo-ihs-build1",
      "name: ENC[AES256_GCM,data:enc,iv:iv,tag:tag,type:str]",
    );
    expect(() =>
      assertSopsEncryptedSecretYaml(encryptedMetadata, plaintext, "internal-secret.sops.yaml"),
    ).toThrow(/metadata\.name/i);

    const encryptedKind = validEncrypted.replace(
      "kind: Secret",
      "kind: ENC[AES256_GCM,data:enc,iv:iv,tag:tag,type:str]",
    );
    expect(() =>
      assertSopsEncryptedSecretYaml(encryptedKind, plaintext, "internal-secret.sops.yaml"),
    ).toThrow(/kind: Secret/i);
  });

  it("rejects duplicate stringData sections or multi-document smuggling", () => {
    const duplicateKey = `${validEncrypted}\nstringData:\n  secret: "CLEARTEXT"\n`;
    expect(() =>
      assertSopsEncryptedSecretYaml(duplicateKey, plaintext, "internal-secret.sops.yaml"),
    ).toThrow(/not valid Secret YAML/i);

    const multiDoc = `${validEncrypted}\n---\napiVersion: v1\nkind: Secret\nstringData:\n  secret: "CLEARTEXT"\n`;
    expect(() =>
      assertSopsEncryptedSecretYaml(multiDoc, plaintext, "internal-secret.sops.yaml"),
    ).toThrow(/not valid Secret YAML/i);
  });

  it("withPreservedFile restores an existing encrypted secret even when the probe throws", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sops-preserve-"));
    try {
      const target = path.join(dir, "internal-secret.sops.yaml");
      writeFileSync(target, "ORIGINAL_ENCRYPTED_CONTENT", { mode: 0o600 });
      await expect(
        withPreservedFile(target, async () => {
          writeFileSync(target, "PROBE_PLAINTEXT");
          throw new Error("probe failed");
        }),
      ).rejects.toThrow("probe failed");
      expect(readFileSync(target, "utf-8")).toBe("ORIGINAL_ENCRYPTED_CONTENT");

      // Also cleans up when no prior file existed.
      const fresh = path.join(dir, "fresh.sops.yaml");
      await withPreservedFile(fresh, async () => {
        writeFileSync(fresh, "TEMP");
      });
      expect(existsSync(fresh)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("extractNormalizedSopsPolicy detects recipient and policy rotations", () => {
  const makeDoc = (opts: {
    recipients: string[];
    mac: string;
    lastmodified: string;
    encryptedRegex?: string;
    shamirThreshold?: number;
  }): string => {
    const ageEntries = opts.recipients
      .map(
        (r, i) =>
          `        - recipient: ${r}\n          enc: |\n            -----BEGIN AGE ENCRYPTED FILE-----\n            BLOB_${i}_${opts.mac}\n            -----END AGE ENCRYPTED FILE-----`,
      )
      .join("\n");
    return [
      "apiVersion: v1",
      "kind: Secret",
      "metadata:",
      "    name: demo-ihs",
      "stringData:",
      "    secret: ENC[AES256_GCM,data:abc,iv:def,tag:ghi,type:str]",
      "sops:",
      ...(opts.shamirThreshold ? [`    shamir_threshold: ${opts.shamirThreshold}`] : []),
      "    age:",
      ageEntries,
      `    lastmodified: "${opts.lastmodified}"`,
      `    mac: ENC[AES256_GCM,data:${opts.mac},iv:iv,tag:tag,type:str]`,
      `    encrypted_regex: ${opts.encryptedRegex ?? "^(data|stringData)$"}`,
      "    version: 3.12.1",
    ].join("\n");
  };

  const rA = "age1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const rB = "age1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

  it("matches identical recipients and policy despite fresh MAC, enc blob, and lastmodified", () => {
    const doc1 = makeDoc({
      recipients: [rA, rB],
      mac: "mac1",
      lastmodified: "2026-01-01T00:00:00Z",
    });
    const doc2 = makeDoc({
      recipients: [rB, rA],
      mac: "mac2",
      lastmodified: "2026-02-02T00:00:00Z",
    });
    const p1 = extractNormalizedSopsPolicy(doc1);
    const p2 = extractNormalizedSopsPolicy(doc2);
    expect(p1).not.toBeNull();
    expect(p1).toBe(p2);
  });

  it("differs on recipient rotation (A -> B), recipient addition (A -> A+B), or policy changes", () => {
    const onlyA = extractNormalizedSopsPolicy(
      makeDoc({ recipients: [rA], mac: "m1", lastmodified: "2026-01-01T00:00:00Z" }),
    );
    const onlyB = extractNormalizedSopsPolicy(
      makeDoc({ recipients: [rB], mac: "m2", lastmodified: "2026-01-01T00:00:00Z" }),
    );
    const bothAB = extractNormalizedSopsPolicy(
      makeDoc({ recipients: [rA, rB], mac: "m3", lastmodified: "2026-01-01T00:00:00Z" }),
    );
    const diffRegex = extractNormalizedSopsPolicy(
      makeDoc({
        recipients: [rA],
        mac: "m4",
        lastmodified: "2026-01-01T00:00:00Z",
        encryptedRegex: "^data$",
      }),
    );
    const withShamir = extractNormalizedSopsPolicy(
      makeDoc({
        recipients: [rA, rB],
        mac: "m5",
        lastmodified: "2026-01-01T00:00:00Z",
        shamirThreshold: 2,
      }),
    );

    expect(onlyA).not.toBe(onlyB);
    expect(onlyA).not.toBe(bothAB);
    expect(onlyA).not.toBe(diffRegex);
    expect(bothAB).not.toBe(withShamir);
  });
});
