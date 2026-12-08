// Re-emit reuse against the REAL sops binary. The mocked suite (emit.test.ts) cannot
// catch serializer drift: sops re-serializes YAML on decrypt (4-space indent, quotes
// stripped), which is exactly what broke the original textual plaintext comparison —
// every re-emit re-encrypted, making the documented "a changed secrets/ diff is never
// noise" guarantee false. Skips cleanly when sops/age are not installed (same pattern
// as the Docker-gated integration tests).
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { emitBundleSopsSecrets, preflightSopsEncryption } from "../../src/cli/emit.js";

const sopsAvailable = (() => {
  try {
    execFileSync("sops", ["--version"], { stdio: "ignore" });
    execFileSync("age-keygen", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!sopsAvailable)("sops re-emit reuse (real binary)", () => {
  it("keeps the prior encrypted file byte-identical when plaintext is unchanged", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "sops-reuse-"));
    try {
      const keyPath = path.join(repo, "age.key");
      execFileSync("age-keygen", ["-o", keyPath], { stdio: "ignore" });
      const recipient = readFileSync(keyPath, "utf-8").match(/public key: (age1\w+)/)![1];
      writeFileSync(
        path.join(repo, ".sops.yaml"),
        `creation_rules:\n  - path_regex: bundle/secrets/.*\\.sops\\.yaml$\n    encrypted_regex: ^(data|stringData)$\n    age: ${recipient}\n`,
      );
      process.env.SOPS_AGE_KEY_FILE = keyPath;
      const bundleDir = path.join(repo, "bundle");
      mkdirSync(bundleDir, { recursive: true });
      const plaintext = `apiVersion: v1\nkind: Secret\nmetadata:\n  name: "demo-ihs"\nstringData:\n  secret: "cafe0123"\n`;
      const configOpt = { configPath: path.join(repo, ".sops.yaml"), explicit: false };

      const first = await emitBundleSopsSecrets({
        bundleDir,
        sources: [{ fileName: "internal-secret", plaintext }],
        prior: new Map(),
        config: configOpt,
      });
      expect(first).toEqual(["secrets/internal-secret.sops.yaml"]);
      const firstBytes = readFileSync(
        path.join(bundleDir, "secrets/internal-secret.sops.yaml"),
        "utf-8",
      );

      // Re-emit with identical plaintext: the prior file must be reused byte-identically.
      const prior = new Map([["internal-secret.sops.yaml", firstBytes]]);
      rmSync(path.join(bundleDir, "secrets"), { recursive: true, force: true });
      await emitBundleSopsSecrets({
        bundleDir,
        sources: [{ fileName: "internal-secret", plaintext }],
        prior,
        config: configOpt,
      });
      const secondBytes = readFileSync(
        path.join(bundleDir, "secrets/internal-secret.sops.yaml"),
        "utf-8",
      );
      expect(secondBytes).toBe(firstBytes);
      // No temp check file left behind.
      expect(
        existsSync(path.join(bundleDir, "secrets/internal-secret.reemit-check.sops.yaml")),
      ).toBe(false);

      // Changed plaintext: must re-encrypt (different bytes) and decrypt to the new value.
      const changed = plaintext.replace("cafe0123", "beef4567");
      rmSync(path.join(bundleDir, "secrets"), { recursive: true, force: true });
      await emitBundleSopsSecrets({
        bundleDir,
        sources: [{ fileName: "internal-secret", plaintext: changed }],
        prior: new Map([["internal-secret.sops.yaml", firstBytes]]),
        config: configOpt,
      });
      const thirdBytes = readFileSync(
        path.join(bundleDir, "secrets/internal-secret.sops.yaml"),
        "utf-8",
      );
      expect(thirdBytes).not.toBe(firstBytes);
      const dec = execFileSync("sops", ["--decrypt", "bundle/secrets/internal-secret.sops.yaml"], {
        cwd: repo,
        env: { ...process.env, SOPS_AGE_KEY_FILE: keyPath },
      }).toString();
      expect(dec).toContain("beef4567");
    } finally {
      delete process.env.SOPS_AGE_KEY_FILE;
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it("encrypts to an age recipient on a FIRST emit, when the final bundle dir does not exist yet", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "sops-age-first-"));
    try {
      const key = path.join(repo, "age.key");
      execFileSync("age-keygen", ["-o", key], { stdio: "ignore" });
      const r = readFileSync(key, "utf-8").match(/public key: (age1\w+)/)![1]!;
      // Mirror forward emit: the final bundle dir is absent; ciphertext goes to a staging dir.
      const bundleDir = path.join(repo, ".k8s-adapter", "gitops");
      const stagingDir = path.join(repo, ".k8s-adapter", ".gitops-staging-test");
      mkdirSync(stagingDir, { recursive: true });
      expect(existsSync(bundleDir)).toBe(false);
      const plaintext = `apiVersion: v1\nkind: Secret\nmetadata:\n  name: "demo-ihs"\nstringData:\n  secret: "first-emit-secret"\n`;

      const written = await emitBundleSopsSecrets({
        bundleDir,
        writeBundleDir: stagingDir,
        sources: [{ fileName: "internal-secret", plaintext }],
        prior: new Map(),
        ageRecipients: [r],
      });
      expect(written).toEqual(["secrets/internal-secret.sops.yaml"]);
      const encrypted = readFileSync(
        path.join(stagingDir, "secrets/internal-secret.sops.yaml"),
        "utf-8",
      );
      expect(encrypted).toContain("ENC[AES256_GCM,");
      expect(encrypted).not.toContain("first-emit-secret");
      expect(existsSync(bundleDir)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it("encrypts directly to multiple age recipients without .sops.yaml even when a conflicting parent .sops.yaml exists", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "sops-age-direct-"));
    try {
      const key1 = path.join(repo, "age1.key");
      const key2 = path.join(repo, "age2.key");
      execFileSync("age-keygen", ["-o", key1], { stdio: "ignore" });
      execFileSync("age-keygen", ["-o", key2], { stdio: "ignore" });
      const r1 = readFileSync(key1, "utf-8").match(/public key: (age1\w+)/)![1]!;
      const r2 = readFileSync(key2, "utf-8").match(/public key: (age1\w+)/)![1]!;
      // Plant a conflicting parent .sops.yaml whose path_regex does NOT match bundle/secrets/.
      writeFileSync(
        path.join(repo, ".sops.yaml"),
        `creation_rules:\n  - path_regex: ^kubernetes/.*\\.sops\\.yaml$\n    age: ${r1}\n`,
      );
      const bundleDir = path.join(repo, "bundle");
      mkdirSync(bundleDir, { recursive: true });
      const plaintext = `apiVersion: v1\nkind: Secret\nmetadata:\n  name: "demo-ihs"\nstringData:\n  secret: "cafe0123"\n`;

      const written = await emitBundleSopsSecrets({
        bundleDir,
        sources: [{ fileName: "internal-secret", plaintext }],
        prior: new Map(),
        ageRecipients: [r1, r2],
      });
      expect(written).toEqual(["secrets/internal-secret.sops.yaml"]);
      const outPath = path.join(bundleDir, "secrets/internal-secret.sops.yaml");
      const encrypted = readFileSync(outPath, "utf-8");
      // Metadata remains plaintext for Flux/Kustomize; stringData is encrypted.
      expect(encrypted).toContain("kind: Secret");
      expect(encrypted).toContain("name: demo-ihs");
      expect(encrypted).not.toContain("cafe0123");
      expect(encrypted).toContain("ENC[AES256_GCM,");
      expect(encrypted).toContain(r1);
      expect(encrypted).toContain(r2);

      // Both recipients can decrypt independently.
      for (const keyFile of [key1, key2]) {
        const dec = execFileSync("sops", ["--config", os.devNull, "--decrypt", outPath], {
          env: { ...process.env, SOPS_AGE_KEY_FILE: keyFile },
        }).toString();
        expect(dec).toContain("cafe0123");
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it("(real sops) rejects a .sops.yaml rule that encrypts only metadata and leaves stringData in cleartext", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "sops-cleartext-"));
    try {
      const keyPath = path.join(repo, "age.key");
      execFileSync("age-keygen", ["-o", keyPath], { stdio: "ignore" });
      const recipient = readFileSync(keyPath, "utf-8").match(/public key: (age1\w+)/)![1]!;
      // Misconfigured rule: encrypts only `metadata`, leaving `stringData` completely cleartext.
      const sopsConfigPath = path.join(repo, ".sops.yaml");
      writeFileSync(
        sopsConfigPath,
        `creation_rules:\n  - path_regex: bundle/secrets/.*\\.sops\\.yaml$\n    encrypted_regex: ^metadata$\n    age: ${recipient}\n`,
      );
      const bundleDir = path.join(repo, "bundle");
      const plaintext =
        `apiVersion: v1\nkind: Secret\nmetadata:\n  name: "demo-ihs"\n` +
        `stringData:\n  secret: "TOP_SECRET_CLEARTEXT_MARKER"\n`;

      await expect(
        preflightSopsEncryption({
          bundleDir,
          bundleDirRelative: "bundle",
          target: { kind: "config", configPath: sopsConfigPath, explicit: false },
        }),
      ).rejects.toThrow(/rejected unsafe output/i);

      await expect(
        emitBundleSopsSecrets({
          bundleDir,
          sources: [{ fileName: "internal-secret", plaintext }],
          prior: new Map(),
          config: { configPath: sopsConfigPath, explicit: false },
        }),
      ).rejects.toThrow(/failed validation/i);
      expect(existsSync(path.join(bundleDir, "secrets", "internal-secret.sops.yaml"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it("(real sops) preflight probes real output basenames (accepts internal-secret-only rule, rejects probe-only rule)", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "sops-basename-"));
    try {
      const keyPath = path.join(repo, "age.key");
      execFileSync("age-keygen", ["-o", keyPath], { stdio: "ignore" });
      const recipient = readFileSync(keyPath, "utf-8").match(/public key: (age1\w+)/)![1]!;
      const bundleDir = path.join(repo, "bundle");
      const sopsConfigPath = path.join(repo, ".sops.yaml");

      // Valid rule matching ONLY internal-secret.sops.yaml must PASS preflight.
      writeFileSync(
        sopsConfigPath,
        `creation_rules:\n  - path_regex: bundle/secrets/internal-secret\\.sops\\.yaml$\n    encrypted_regex: ^(data|stringData)$\n    age: ${recipient}\n`,
      );
      await expect(
        preflightSopsEncryption({
          bundleDir,
          bundleDirRelative: "bundle",
          target: { kind: "config", configPath: sopsConfigPath, explicit: false },
        }),
      ).resolves.toBeUndefined();

      // Rule matching ONLY the old synthetic probe basename must FAIL preflight.
      writeFileSync(
        sopsConfigPath,
        `creation_rules:\n  - path_regex: bundle/secrets/adapter-k8s-preflight\\.sops\\.yaml$\n    encrypted_regex: ^(data|stringData)$\n    age: ${recipient}\n`,
      );
      await expect(
        preflightSopsEncryption({
          bundleDir,
          bundleDirRelative: "bundle",
          target: { kind: "config", configPath: sopsConfigPath, explicit: false },
        }),
      ).rejects.toThrow(/Pre-build SOPS dry-run encryption failed for internal-secret\.sops\.yaml/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it("(real sops) valkey-secret preflight probes full schema (url, auth, ca) and rejects partial encrypted_regex", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "sops-valkey-schema-"));
    try {
      const keyPath = path.join(repo, "age.key");
      execFileSync("age-keygen", ["-o", keyPath], { stdio: "ignore" });
      const recipient = readFileSync(keyPath, "utf-8").match(/public key: (age1\w+)/)![1]!;
      const bundleDir = path.join(repo, "bundle");
      const sopsConfigPath = path.join(repo, ".sops.yaml");

      // Misconfigured rule: encrypts only `secret` and `url`, leaving `auth` and `ca` cleartext.
      writeFileSync(
        sopsConfigPath,
        `creation_rules:\n  - path_regex: bundle/secrets/.*\\.sops\\.yaml$\n    encrypted_regex: ^(secret|url)$\n    age: ${recipient}\n`,
      );
      await expect(
        preflightSopsEncryption({
          bundleDir,
          bundleDirRelative: "bundle",
          target: { kind: "config", configPath: sopsConfigPath, explicit: false },
          probeFileNames: ["internal-secret.sops.yaml", "valkey-secret.sops.yaml"],
        }),
      ).rejects.toThrow(/rejected unsafe output for valkey-secret\.sops\.yaml/i);

      // Complete `^(data|stringData)$` rule encrypts url, auth, and ca -> passes preflight.
      writeFileSync(
        sopsConfigPath,
        `creation_rules:\n  - path_regex: bundle/secrets/.*\\.sops\\.yaml$\n    encrypted_regex: ^(data|stringData)$\n    age: ${recipient}\n`,
      );
      await expect(
        preflightSopsEncryption({
          bundleDir,
          bundleDirRelative: "bundle",
          target: { kind: "config", configPath: sopsConfigPath, explicit: false },
          probeFileNames: ["internal-secret.sops.yaml", "valkey-secret.sops.yaml"],
        }),
      ).resolves.toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it("(real sops) rotating recipient A -> B re-encrypts even when CI holds BOTH private keys", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "sops-rotate-"));
    const prevKeyFile = process.env.SOPS_AGE_KEY_FILE;
    try {
      const keyA = path.join(repo, "ageA.key");
      const keyB = path.join(repo, "ageB.key");
      const combinedKeys = path.join(repo, "combined.key");
      execFileSync("age-keygen", ["-o", keyA], { stdio: "ignore" });
      execFileSync("age-keygen", ["-o", keyB], { stdio: "ignore" });
      const rawA = readFileSync(keyA, "utf-8");
      const rawB = readFileSync(keyB, "utf-8");
      const rA = rawA.match(/public key: (age1\w+)/)![1]!;
      const rB = rawB.match(/public key: (age1\w+)/)![1]!;
      // CI holds BOTH A and B keys simultaneously during rotation.
      writeFileSync(combinedKeys, `${rawA}\n${rawB}\n`, { mode: 0o600 });
      process.env.SOPS_AGE_KEY_FILE = combinedKeys;

      const bundleDir = path.join(repo, "bundle");
      mkdirSync(bundleDir, { recursive: true });
      const plaintext =
        `apiVersion: v1\nkind: Secret\nmetadata:\n  name: "demo-ihs"\n` +
        `stringData:\n  secret: "cafe0123"\n`;

      // Initial emit encrypted to recipient A.
      await emitBundleSopsSecrets({
        bundleDir,
        sources: [{ fileName: "internal-secret", plaintext }],
        prior: new Map(),
        ageRecipients: [rA],
      });
      const outPath = path.join(bundleDir, "secrets/internal-secret.sops.yaml");
      const bytesForA = readFileSync(outPath, "utf-8");
      expect(bytesForA).toContain(rA);
      expect(bytesForA).not.toContain(rB);

      // Rotate to recipient B with IDENTICAL plaintext and both keys in SOPS_AGE_KEY_FILE.
      rmSync(path.join(bundleDir, "secrets"), { recursive: true, force: true });
      await emitBundleSopsSecrets({
        bundleDir,
        sources: [{ fileName: "internal-secret", plaintext }],
        prior: new Map([["internal-secret.sops.yaml", bytesForA]]),
        ageRecipients: [rB],
      });
      const bytesForB = readFileSync(outPath, "utf-8");
      expect(bytesForB).not.toBe(bytesForA);
      expect(bytesForB).toContain(rB);
      expect(bytesForB).not.toContain(rA);

      // Controller with ONLY key B can decrypt; old key A can NO LONGER decrypt.
      const decByB = execFileSync("sops", ["--config", os.devNull, "--decrypt", outPath], {
        env: { ...process.env, SOPS_AGE_KEY_FILE: keyB },
      }).toString();
      expect(decByB).toContain("cafe0123");
      expect(() =>
        execFileSync("sops", ["--config", os.devNull, "--decrypt", outPath], {
          env: { ...process.env, SOPS_AGE_KEY_FILE: keyA },
          stdio: "pipe",
        }),
      ).toThrow();
    } finally {
      if (prevKeyFile === undefined) delete process.env.SOPS_AGE_KEY_FILE;
      else process.env.SOPS_AGE_KEY_FILE = prevKeyFile;
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);
});
