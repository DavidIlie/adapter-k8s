// tests/cli/exec.test.ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  buildWindowsCmdInvocation,
  escapeArgument,
  escapeCommand,
  exec,
  execCapture,
  execCaptureStdin,
  execOrThrow,
  resolveBuildTimeoutMs,
  resolveWindowsCommand,
} from "../../src/cli/exec.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";

describe("exec / execCapture / execCaptureStdin", () => {
  it("runs commands, captures stdout/stderr, and returns exit codes", async () => {
    expect((await exec("echo", ["hello"])).exitCode).toBe(0);
    expect((await exec("node", ["-e", "process.exit(1)"])).exitCode).toBe(1);

    const out = await execCapture("echo", ["hello world"]);
    expect(out.exitCode).toBe(0);
    expect(out.stdout.trim()).toBe("hello world");

    const err = await execCapture("node", ["-e", 'console.error("oops"); process.exit(1)']);
    expect(err.exitCode).toBe(1);
    expect(err.stderr.trim()).toBe("oops");
  });

  it("does not route args through a shell (metacharacters are literal)", async () => {
    // With shell:true this would spawn `q` / print env vars; with shell:false echo
    // receives the string verbatim.
    const result = await execCapture("echo", ["a;b&c|d>e$F `g` $(h)"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("a;b&c|d>e$F `g` $(h)");
  });

  it("pipes stdin without touching argv and surfaces ENOENT cleanly instead of crashing on the pipe", async () => {
    const piped = await execCaptureStdin(
      "node",
      ["-e", "process.stdin.pipe(process.stdout)"],
      "hello-stdin",
    );
    expect(piped.exitCode).toBe(0);
    expect(piped.stdout).toBe("hello-stdin");

    await expect(
      execCaptureStdin("definitely-missing-tool-xyz", ["apply", "-f", "-"], "payload"),
    ).rejects.toThrow(/ENOENT/);
  });

  it("kills timed-out children with exit 124, surfaces timeout in execOrThrow, and leaves fast commands untouched", async () => {
    const [timedOut, fastCapture, fastExec] = await Promise.all([
      execCapture("node", ["-e", "setTimeout(() => {}, 60_000)"], { timeoutMs: 150 }),
      execCapture("echo", ["fast"], { timeoutMs: 10_000 }),
      exec("echo", ["fast"]),
    ]);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.exitCode).toBe(124);
    expect(timedOut.stderr).toContain("timed out after 150ms");

    expect(fastCapture.exitCode).toBe(0);
    expect(fastCapture.timedOut).toBeUndefined();
    expect(fastCapture.stdout.trim()).toBe("fast");
    expect(fastExec.exitCode).toBe(0);
    expect(fastExec.timedOut).toBeUndefined();

    await expect(
      execOrThrow("node", ["-e", "setTimeout(() => {}, 60_000)"], { timeoutMs: 150 }),
    ).rejects.toThrow(/timed out after 150ms/);
  });

  it("merges options.env over process.env when spawning a real child process", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-exec-env-"));
    try {
      const outPath = path.join(dir, "observed-env.json");
      await execOrThrow(
        process.execPath,
        [
          "-e",
          `const fs = require("node:fs");` +
            `fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({` +
            `nonce: process.env.ADAPTER_K8S_EMIT_BUILD_NONCE ?? null,` +
            `hasPath: Boolean(process.env.PATH)` +
            `}));`,
        ],
        {
          cwd: dir,
          env: { ADAPTER_K8S_EMIT_BUILD_NONCE: "deadbeef0123456789abcdef01234567" },
        },
      );
      expect(JSON.parse(readFileSync(outPath, "utf-8"))).toEqual({
        nonce: "deadbeef0123456789abcdef01234567",
        hasPath: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// M2: on Windows the executable is resolved on PATH so `.exe` takes direct spawn (shell:false)
// and `.cmd`/`.bat` shims use cross-spawn cmd.exe escaping (CVE-2024-27980).
describe("Windows command resolution & cmd.exe escaping (M2)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-exec-test-"));
  });
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

  function touch(rel: string): void {
    const full = path.join(tmpDir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, "@echo off\r\n");
  }

  it("resolveWindowsCommand prefers .exe > .cmd > .bat > bare, respects PATH order, skips empty entries, and falls back to bare name", () => {
    touch("bin/tool.cmd");
    touch("bin/tool.exe");
    touch("bin/tool.bat");
    touch("bin/tool");
    const binDir = path.join(tmpDir, "bin");

    expect(resolveWindowsCommand("tool", binDir)).toBe(path.join(binDir, "tool.exe"));
    rmSync(path.join(binDir, "tool.exe"));
    expect(resolveWindowsCommand("tool", `;;${binDir};`)).toBe(path.join(binDir, "tool.cmd"));
    rmSync(path.join(binDir, "tool.cmd"));
    expect(resolveWindowsCommand("tool", binDir)).toBe(path.join(binDir, "tool.bat"));
    rmSync(path.join(binDir, "tool.bat"));
    expect(resolveWindowsCommand("tool", binDir)).toBe(path.join(binDir, "tool"));

    touch("first/ordered.exe");
    touch("second/ordered.cmd");
    expect(
      resolveWindowsCommand(
        "ordered",
        `${path.join(tmpDir, "first")};${path.join(tmpDir, "second")}`,
      ),
    ).toBe(path.join(tmpDir, "first", "ordered.exe"));
    expect(resolveWindowsCommand("definitely-missing-tool", tmpDir)).toBe(
      "definitely-missing-tool",
    );
  });

  it("escapeArgument & escapeCommand escape quotes, backslashes, empty strings, and every cmd metacharacter", () => {
    expect(escapeArgument("foo")).toBe('^"foo^"');
    expect(escapeArgument("foo bar")).toBe('^"foo bar^"');
    expect(escapeArgument("")).toBe('^"^"');
    expect(escapeArgument('say "hi"')).toBe('^"say \\^"hi\\^"^"');
    expect(escapeArgument('a\\"b')).toBe('^"a\\\\\\^"b^"');
    expect(escapeArgument("C:\\temp\\")).toBe('^"C:\\temp\\\\^"');
    expect(escapeArgument("x\\\\")).toBe('^"x\\\\\\\\^"');
    expect(escapeArgument("a&b")).toBe('^"a^&b^"');
    expect(escapeArgument("a|b")).toBe('^"a^|b^"');
    expect(escapeArgument("a^b")).toBe('^"a^^b^"');
    expect(escapeArgument("a%b%")).toBe('^"a^%b^%^"');
    expect(escapeArgument("a!b")).toBe('^"a^!b^"');
    expect(escapeArgument("a<b")).toBe('^"a^<b^"');
    expect(escapeArgument("a>b")).toBe('^"a^>b^"');
    expect(escapeArgument("(a)")).toBe('^"^(a^)^"');
    expect(escapeArgument("a&b", true)).toBe('^^^"a^^^&b^^^"');

    expect(escapeCommand("C:\\Program Files (x86)\\Google\\gcloud.cmd")).toBe(
      "C:\\Program Files ^(x86^)\\Google\\gcloud.cmd",
    );
  });

  it("buildWindowsCmdInvocation routes .cmd/.bat through cmd.exe (double-escaping .bin shims) and spawns .exe/bare directly", () => {
    const cmdPlan = buildWindowsCmdInvocation("C:\\tools\\gcloud.cmd", ["run", "a b"]);
    expect(cmdPlan).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", '"C:\\tools\\gcloud.cmd ^"run^" ^"a b^""'],
      windowsVerbatimArguments: true,
    });

    expect(buildWindowsCmdInvocation("C:\\t\\x.bat", []).command).toBe("cmd.exe");
    const upperCmd = buildWindowsCmdInvocation("C:\\t\\X.CMD", []);
    expect(upperCmd.command).toBe("cmd.exe");
    expect(upperCmd.windowsVerbatimArguments).toBe(true);

    const binShim = buildWindowsCmdInvocation("C:\\proj\\node_modules\\.bin\\next.cmd", ["a&b"]);
    expect(binShim.args[3]).toContain("^^^&");

    expect(buildWindowsCmdInvocation("C:\\tools\\kubectl.exe", ["get", "pods"])).toEqual({
      command: "C:\\tools\\kubectl.exe",
      args: ["get", "pods"],
      windowsVerbatimArguments: false,
    });
    expect(buildWindowsCmdInvocation("C:\\tools\\kubectl", ["version"])).toEqual({
      command: "C:\\tools\\kubectl",
      args: ["version"],
      windowsVerbatimArguments: false,
    });
  });

  // M2 regression: injection payload must arrive as one inert argument, never cmd.exe syntax.
  it("keeps an injection payload inert on the built command line", () => {
    const evil = 'foo" & del C:\\* & "';
    expect(escapeArgument(evil)).toBe('^"foo\\^" ^& del C:\\* ^& \\^"^"');

    const plan = buildWindowsCmdInvocation("C:\\tools\\npx.cmd", ["exec", evil]);
    const line = plan.args[3]!;
    expect(line).not.toMatch(/(^|[^^])[&|<>]/);
    expect(line.slice(1, -1)).not.toMatch(/(^|[^^\\])"/);
  });
});

describe("resolveBuildTimeoutMs", () => {
  it("defaults to 20m when unset/empty, accepts positive integer ms, and refuses malformed values", () => {
    expect(resolveBuildTimeoutMs(undefined)).toBe(20 * 60 * 1000);
    expect(resolveBuildTimeoutMs("")).toBe(20 * 60 * 1000);
    expect(resolveBuildTimeoutMs("3600000")).toBe(3_600_000);
    expect(resolveBuildTimeoutMs("1")).toBe(1);

    for (const bad of ["45m", "0", "-1", "1.5", "NaN", "1e6 ", "twenty"]) {
      expect(() => resolveBuildTimeoutMs(bad)).toThrow(/ADAPTER_K8S_BUILD_TIMEOUT_MS/);
    }
  });
});
