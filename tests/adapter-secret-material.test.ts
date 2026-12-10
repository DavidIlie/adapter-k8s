// tests/adapter-secret-material.test.ts
//
// The internal dispatch secret's operator key (`.k8s-adapter/internal-secret.key`) and the
// gitignore rule that keeps the whole state directory out of commits. The documented GitOps
// flow (docs/gitops.md) runs `next build` on the application PR BEFORE `adapter-k8s init`
// ever ran — so the build itself must enforce both, not init alone.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  statSync,
  existsSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { deriveInternalSecret, ensureStateDirGitignored } from "../src/adapter.js";
import { findGitIgnoreRule, STATE_DIR_GITIGNORE_RULES } from "../src/state-gitignore.js";

const EXPECTED_RULES = `${STATE_DIR_GITIGNORE_RULES.join("\n")}\n`;

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-secret-"));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  delete process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY;
});

describe("ensureStateDirGitignored", () => {
  it("creates a .gitignore ignoring state/secrets while allowing gitops bundles", () => {
    ensureStateDirGitignored(tmpDir);
    expect(readFileSync(path.join(tmpDir, ".gitignore"), "utf-8")).toBe(EXPECTED_RULES);
  });

  it("appends to an existing .gitignore, repairing a missing trailing newline", () => {
    writeFileSync(path.join(tmpDir, ".gitignore"), "node_modules/\n.next");
    ensureStateDirGitignored(tmpDir);
    expect(readFileSync(path.join(tmpDir, ".gitignore"), "utf-8")).toBe(
      `node_modules/\n.next\n${EXPECTED_RULES}`,
    );
  });

  it("is idempotent and respects existing .k8s-adapter/ or .k8s-adapter/* user rules", () => {
    for (const existing of [
      "node_modules/\n.k8s-adapter/\n",
      "node_modules/\n.k8s-adapter/*\n!.k8s-adapter/gitops/\n",
      "node_modules/\n/.k8s-adapter/*\n!.k8s-adapter/gitops/\n",
      "node_modules/\n.k8s-adapter\n",
    ]) {
      const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-gitignore-"));
      try {
        writeFileSync(path.join(dir, ".gitignore"), existing);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        ensureStateDirGitignored(dir);
        ensureStateDirGitignored(dir);
        expect(readFileSync(path.join(dir, ".gitignore"), "utf-8")).toBe(existing);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("keeps all secret/state files ignored under git while allowing gitops bundle dirs", () => {
    ensureStateDirGitignored(tmpDir);
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });

    const mustBeIgnored = [
      ".k8s-adapter/internal-secret.key",
      ".k8s-adapter/infrastructure.json",
      ".k8s-adapter/infrastructure.staging.json",
      ".k8s-adapter/state.json",
      ".k8s-adapter/state.staging.json",
      ".k8s-adapter/output/build-metadata.json",
      ".k8s-adapter/output/chart/templates/internal-secret.yaml",
      ".k8s-adapter/output/chart/templates/valkey-secret.yaml",
      ".k8s-adapter/output.staging/build-metadata.json",
      ".k8s-adapter/.gitops-rollback-staging-abc/values/values.yaml",
      ".k8s-adapter/gitops.key",
    ];
    const mustBeCommittable = [
      ".k8s-adapter/gitops/chart/Chart.yaml",
      ".k8s-adapter/gitops/values/values.yaml",
      ".k8s-adapter/gitops/secrets/internal-secret.sops.yaml",
      ".k8s-adapter/gitops.staging/chart/Chart.yaml",
    ];

    for (const rel of [...mustBeIgnored, ...mustBeCommittable]) {
      const full = path.join(tmpDir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, "test\n");
    }

    const ignoredOut = execFileSync("git", ["check-ignore", ...mustBeIgnored], {
      cwd: tmpDir,
      encoding: "utf-8",
    })
      .trim()
      .split("\n");
    expect(ignoredOut).toEqual(mustBeIgnored);

    // git check-ignore exits 1 when NONE of the passed paths are ignored.
    let committableIgnored = false;
    try {
      execFileSync("git", ["check-ignore", ...mustBeCommittable], {
        cwd: tmpDir,
        encoding: "utf-8",
      });
      committableIgnored = true;
    } catch (err: any) {
      expect(err.status).toBe(1);
    }
    expect(committableIgnored).toBe(false);
  });

  it("fails closed when .gitignore cannot be updated but the state directory is writable", () => {
    // A directory at this path makes readFileSync fail while leaving projectDir writable. This
    // pins the partial-permission case that would otherwise mint committable secret material.
    mkdirSync(path.join(tmpDir, ".gitignore"));
    expect(() => ensureStateDirGitignored(tmpDir)).toThrow(
      /Could not add.*Refusing to generate secret material/,
    );
    expect(() => mkdirSync(path.join(tmpDir, ".k8s-adapter"))).not.toThrow();
  });

  it("fails closed in a git repo when a later negation (!*.key) re-includes secret files", () => {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    writeFileSync(
      path.join(tmpDir, ".gitignore"),
      ".k8s-adapter/*\n!.k8s-adapter/gitops/\n!*.key\n",
    );
    expect(() => ensureStateDirGitignored(tmpDir)).toThrow(
      /Git is NOT ignoring secret-bearing path\(s\).*internal-secret\.key.*refusing to generate secret material/s,
    );
  });

  it("fails closed in a git repo when !.k8s-adapter/* undoes .k8s-adapter/*", () => {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    writeFileSync(path.join(tmpDir, ".gitignore"), ".k8s-adapter/*\n!.k8s-adapter/*\n");
    expect(() => ensureStateDirGitignored(tmpDir)).toThrow(
      /Git is NOT ignoring secret-bearing path\(s\).*internal-secret\.key/s,
    );
  });

  it("fails closed in a git repo when a nested .k8s-adapter/.gitignore re-includes secrets", () => {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    writeFileSync(
      path.join(tmpDir, ".gitignore"),
      ".k8s-adapter/*\n!.k8s-adapter/gitops/\n!.k8s-adapter/gitops.*/\n",
    );
    mkdirSync(path.join(tmpDir, ".k8s-adapter"), { recursive: true });
    writeFileSync(path.join(tmpDir, ".k8s-adapter", ".gitignore"), "!*\n");
    expect(() => ensureStateDirGitignored(tmpDir)).toThrow(
      /Git is NOT ignoring secret-bearing path\(s\).*internal-secret\.key.*output\/chart\/templates\/internal-secret\.yaml/s,
    );
  });

  it("warns when newly written rules are still overridden for gitops/ by a parent .gitignore", () => {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    writeFileSync(path.join(tmpDir, ".gitignore"), ".k8s-adapter/\n");
    const appDir = path.join(tmpDir, "apps", "web");
    mkdirSync(appDir, { recursive: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => ensureStateDirGitignored(appDir)).not.toThrow();
    const warned = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(warned).toContain('git is still ignoring ".k8s-adapter/gitops/"');
    expect(warned).toContain(".gitignore:1:.k8s-adapter/");
  });

  it("findGitIgnoreRule reports the matching rule when a bundle path is ignored and null when committable", () => {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    writeFileSync(path.join(tmpDir, ".gitignore"), ".k8s-adapter/\n");
    expect(findGitIgnoreRule(tmpDir, ".k8s-adapter/gitops/emit-metadata.json")).toBe(
      ".gitignore:1:.k8s-adapter/",
    );

    writeFileSync(path.join(tmpDir, ".gitignore"), EXPECTED_RULES);
    expect(findGitIgnoreRule(tmpDir, ".k8s-adapter/gitops/emit-metadata.json")).toBeNull();
    expect(findGitIgnoreRule(tmpDir, ".k8s-adapter/gitops.staging/emit-metadata.json")).toBeNull();
  });
});

describe("deriveInternalSecret", () => {
  it("derives distinct dispatch credentials for identical releases in separate namespaces", async () => {
    const a = await deriveInternalSecret(tmpDir, "my-app", "buildn", "tenant-a");
    const b = await deriveInternalSecret(tmpDir, "my-app", "buildn", "tenant-b");
    expect(a).not.toBe(b);
  });

  const keyPath = () => path.join(tmpDir, ".k8s-adapter", "internal-secret.key");

  it("mints a 256-bit key file with mode 0600 on first use", async () => {
    const secret = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    const key = readFileSync(keyPath(), "utf-8");
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    // macOS/Linux: exactly 0600 (owner rw only).
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
  });

  it("is deterministic per (release, buildId) and unrelated across builds", async () => {
    const a1 = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    const a2 = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    const b = await deriveInternalSecret(tmpDir, "my-app", "buildm");
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
  });

  it("TIGHTENS a pre-existing loose-mode key file — writeFile's mode is creation-only", async () => {
    // Restored-from-backup / hand-created case: the file exists, is empty (so a fresh key
    // is written into it), and is world-readable.
    mkdirSync(path.dirname(keyPath()), { recursive: true });
    writeFileSync(keyPath(), "", { mode: 0o644 });
    // Explicitly chmod so a strict host umask (e.g. 0007) does not strip group/world read bits
    // before we assert the pre-existing file started loose.
    chmodSync(keyPath(), 0o644);
    expect(statSync(keyPath()).mode & 0o777).toBe(0o644);
    await deriveInternalSecret(tmpDir, "my-app", "buildn");
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
  });

  it("also tightens a loose PRE-EXISTING key that is simply read back", async () => {
    mkdirSync(path.dirname(keyPath()), { recursive: true });
    writeFileSync(keyPath(), `${"ab".repeat(32)}\n`, { mode: 0o644 });
    chmodSync(keyPath(), 0o644);
    const secret = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
    // The existing key drove the derivation (rotation only ever happens by operator choice).
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
  });

  it("honors ADAPTER_K8S_INTERNAL_SECRET_KEY over the key file (CI secret store)", async () => {
    process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "ci-held-key-0123456789abcdef0123456789abcd";
    const secret = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    // The env key is used INSTEAD of the file: no key file is minted.
    expect(existsSync(keyPath())).toBe(false);
    delete process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY;
    const fileSecret = await deriveInternalSecret(tmpDir, "my-app", "buildn");
    expect(secret).not.toBe(fileSecret);
  });

  it("refuses an internal secret key shorter than 32 bytes from the env or the key file", async () => {
    process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "a";
    await expect(deriveInternalSecret(tmpDir, "my-app", "buildn")).rejects.toThrow(
      /ADAPTER_K8S_INTERNAL_SECRET_KEY.*shorter than 32 bytes/,
    );
    process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "x".repeat(31);
    await expect(deriveInternalSecret(tmpDir, "my-app", "buildn")).rejects.toThrow(/32 bytes/);
    process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "x".repeat(32);
    await expect(deriveInternalSecret(tmpDir, "my-app", "buildn")).resolves.toMatch(
      /^[0-9a-f]{64}$/,
    );
    delete process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY;
    mkdirSync(path.dirname(keyPath()), { recursive: true });
    writeFileSync(keyPath(), "short-key\n", { mode: 0o600 });
    await expect(deriveInternalSecret(tmpDir, "my-app", "buildn")).rejects.toThrow(
      /internal-secret\.key.*shorter than 32 bytes/,
    );
  });
});
