#!/usr/bin/env node
// Wrapper around esbuild that bakes package.json's `version` into every bundle as
// `__ADAPTER_K8S_VERSION__` so `adapterVersion` works regardless of installed package
// scope, npm alias, or runtime package.json layout.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const pkgPath = new URL("../package.json", import.meta.url);
const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
if (typeof pkg.version !== "string" || !/^[0-9A-Za-z.+-]{1,64}$/.test(pkg.version)) {
  throw new Error(
    `Invalid package.json version for esbuild define: ${JSON.stringify(pkg.version)}`,
  );
}

const require = createRequire(import.meta.url);
const esbuildBin = require.resolve("esbuild/bin/esbuild");
execFileSync(
  esbuildBin,
  [...process.argv.slice(2), `--define:__ADAPTER_K8S_VERSION__=${JSON.stringify(pkg.version)}`],
  { stdio: "inherit" },
);
