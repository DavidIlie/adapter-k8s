// tests/helpers/go-proxy-fixture.ts
//
// Compiles the stand-in `proxy.go` executable (go-proxy-fixture/main.go) against the Go SDK
// that ships inside the installed `next` package. Suites that need it skip when no Go toolchain
// is on PATH, the same way the Docker-gated suites skip without Docker.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export function hasGoToolchain(): boolean {
  try {
    execFileSync("go", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export interface GoProxyFixture {
  /** An app directory containing the executable at `executableRelPath`. */
  appDir: string;
  executableRelPath: string;
  executablePath: string;
  cleanup(): void;
}

export function buildGoProxyFixture(): GoProxyFixture {
  const require = createRequire(import.meta.url);
  const sdkDir = path.join(path.dirname(require.resolve("next/package.json")), "go");
  const sourceDir = mkdtempSync(path.join(tmpdir(), "go-proxy-src-"));
  const appDir = mkdtempSync(path.join(tmpdir(), "go-proxy-app-"));
  const executableRelPath = path.join(".next", "server", "go-proxy-fixture");
  const executablePath = path.join(appDir, executableRelPath);
  try {
    copyFileSync(path.join(here, "go-proxy-fixture", "main.go"), path.join(sourceDir, "main.go"));
    writeFileSync(
      path.join(sourceDir, "go.mod"),
      `module fixture\n\ngo 1.21\n\nrequire nextjs.org/go v0.0.0\n\n` +
        `replace nextjs.org/go => ${JSON.stringify(sdkDir)}\n`,
    );
    execFileSync("go", ["build", "-o", executablePath, "."], {
      cwd: sourceDir,
      // The SDK is a directory replacement and depends only on the standard library, so the
      // build never needs the network.
      env: { ...process.env, GOFLAGS: "-mod=mod", GOPROXY: "off", GOWORK: "off" },
      stdio: ["ignore", "ignore", "inherit"],
    });
  } finally {
    rmSync(sourceDir, { recursive: true, force: true });
  }
  return {
    appDir,
    executableRelPath,
    executablePath,
    cleanup: () => rmSync(appDir, { recursive: true, force: true }),
  };
}
