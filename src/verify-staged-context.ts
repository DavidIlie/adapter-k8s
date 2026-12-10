import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { StaticAssetEntry } from "./types.js";

export const REQUIRED_SERVER_FILES = "required-server-files.json";

interface RequiredServerFiles {
  config: {
    distDir?: string;
    cacheHandler?: string;
    cacheHandlers?: Record<string, string | null>;
  };
}

export function verifyStagedContext({
  context,
  baseLayers = [],
  poolNames = [],
  distDir,
}: {
  context: string;
  baseLayers?: string[];
  poolNames?: string[];
  distDir: string;
}): void {
  // A pool delta can override any file from its parent image, so check child first.
  const roots = [context, ...baseLayers]
    .filter((root) => {
      if (root === context) return true;
      try {
        return statSync(root).isDirectory();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        return false;
      }
    })
    .map((root) => realpathSync.native(root));

  const requireFile = (relative: string, purpose: string): string => {
    const missing = () =>
      new Error(
        `[adapter-k8s] Invalid staging context ${context}: ${purpose} "${relative}" is missing or outside the image.`,
      );
    for (const root of roots) {
      const candidate = path.resolve(root, relative);
      if (path.isAbsolute(relative) || !candidate.startsWith(root + path.sep)) throw missing();
      try {
        lstatSync(candidate);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw missing();
        continue;
      }
      try {
        const real = realpathSync.native(candidate);
        if (real.startsWith(root + path.sep) && statSync(real).isFile()) return real;
      } catch {
        // A broken symlink in the delta would override the parent file.
      }
      throw missing();
    }
    throw missing();
  };

  const readJson = <T>(relative: string): T =>
    JSON.parse(readFileSync(requireFile(relative, "runtime manifest"), "utf8")) as T;

  for (const pool of poolNames) {
    const manifest = readJson<{ outputs: Record<string, { filePath: string }> }>(
      `config/pool-manifest-${pool}.json`,
    );
    for (const [pathname, output] of Object.entries(manifest.outputs)) {
      requireFile(output.filePath, `handler for ${pathname} in pool ${pool}`);
    }
  }
  if (poolNames.length > 0) {
    for (const asset of readJson<StaticAssetEntry[]>("config/static-assets.json")) {
      requireFile(asset.filePath, `static asset for ${asset.pathname}`);
    }
  }

  const routing = readJson<{ middleware?: { filePath: string } }>("config/routing-manifest.json");
  if (routing.middleware) requireFile(routing.middleware.filePath, "middleware entrypoint");

  const { config } = readJson<RequiredServerFiles>(path.join(distDir, REQUIRED_SERVER_FILES));
  const verifyCacheHandler = (handler: string, name: string) => {
    requireFile(path.isAbsolute(handler) ? handler : path.join(distDir, handler), name);
  };
  if (config.cacheHandler) verifyCacheHandler(config.cacheHandler, "cacheHandler");
  for (const [kind, handler] of Object.entries(config.cacheHandlers ?? {})) {
    if (handler) verifyCacheHandler(handler, `cacheHandlers.${kind}`);
  }
}
