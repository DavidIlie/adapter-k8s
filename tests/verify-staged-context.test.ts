import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { verifyStagedContext } from "../src/verify-staged-context.js";

let workspace: string;
beforeEach(() => {
  workspace = mkdtempSync(path.join(os.tmpdir(), "verify-staged-context-"));
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

function write(relative: string, content: string) {
  const file = path.join(workspace, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

it("verifies inherited handlers and fails on an escaping pool override", () => {
  write(
    "pool/config/pool-manifest-ssr.json",
    JSON.stringify({
      outputs: { "/": { filePath: ".next/server/page.js" } },
    }),
  );
  write("pool/config/routing-manifest.json", "{}");
  write(
    "pool/config/static-assets.json",
    JSON.stringify([{ pathname: "/logo.png", filePath: "public/logo.png" }]),
  );
  write("base/public/logo.png", "shared logo");
  write("base/.next/server/page.js", "shared handler");
  write("base/.next/required-server-files.json", JSON.stringify({ config: {} }));
  const options = {
    context: path.join(workspace, "pool"),
    baseLayers: [path.join(workspace, "base")],
    poolNames: ["ssr"],
    distDir: ".next",
  };
  expect(() => verifyStagedContext(options)).not.toThrow();
  mkdirSync(path.join(workspace, "pool/.next/server"), { recursive: true });
  symlinkSync(
    path.join(workspace, "base/.next/server/page.js"),
    path.join(workspace, "pool/.next/server/page.js"),
  );
  expect(() => verifyStagedContext(options)).toThrow(
    /handler for \/ in pool ssr .* outside the image/,
  );
});

it("requires Next's runtime config and each registered cache handler", () => {
  write("pool/config/routing-manifest.json", "{}");
  const options = {
    context: path.join(workspace, "pool"),
    distDir: ".next",
  };
  expect(() => verifyStagedContext(options)).toThrow(
    /runtime manifest ".next\/required-server-files.json"/,
  );
  write(
    "pool/.next/required-server-files.json",
    JSON.stringify({
      config: { cacheHandler: "../cache.cjs", cacheHandlers: { default: "../use-cache.cjs" } },
    }),
  );
  expect(() => verifyStagedContext(options)).toThrow(/cacheHandler "cache.cjs"/);
  write("pool/cache.cjs", "incremental cache");
  expect(() => verifyStagedContext(options)).toThrow(/cacheHandlers.default "use-cache.cjs"/);
  write("pool/use-cache.cjs", "use cache");
  expect(() => verifyStagedContext(options)).not.toThrow();
});
