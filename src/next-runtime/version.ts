export const SUPPORTED_NEXT_RELEASE_LINE = ">=16.3.8 <17.0.0";
/** Highest Next 16 minor the e2e certification covers; the warning and the range share it. */
export const TESTED_NEXT_MAX_MINOR = 5;
export const TESTED_NEXT_RELEASE_LINE = `>=16.3.8 <16.${TESTED_NEXT_MAX_MINOR + 1}.0`;
export const NEXT_VERSION_OVERRIDE_ENV = "ADAPTER_K8S_ALLOW_UNSUPPORTED_NEXT";
export const PINNED_NEXT_CANARY = "16.3.0-canary.97";

/**
 * Minimum Node.js runtime version for the pool server, routing service, and local emulation:
 *  - Node <= 22 cannot compile inline regular-expression modifier groups (`(?i:...)`) that
 *    `src/manifest.ts` wraps around custom route regexes to preserve Next's split
 *    custom/filesystem case-sensitivity policy.
 *  - Earlier Node 24 releases (bisected with official binaries: V8 13.6.233.10 in 24.11.1 fails;
 *    V8 13.6.233.17 in 24.12.0 passes) have a V8 regexp interpreter bug where the first
 *    interpreted execution of `(?i:...)` (e.g. `(?i:^/(fr|en)/x$)` against `"/FR/x"`) returns
 *    `false` until the regexp tiers up to native code (and can recur after GC flushes regexp
 *    code). Fixed in Node 24.12.0.
 *
 * Build/CLI hosts never execute the router or compile `(?i:...)` route regexes, so `package.json`
 * `engines.node` keeps the broader build-host range (`SUPPORTED_BUILD_NODE_ENGINE_RANGE`); this
 * floor and the boot-time behaviour self-test (`probeScopedCaseInsensitiveRegex`) are enforced
 * where serving code actually runs.
 */
export const MINIMUM_RUNTIME_NODE_VERSION = "24.12.0";
export const SUPPORTED_BUILD_NODE_ENGINE_RANGE = ">=20.16.0 <21 || >=22.3.0";

export type NodeVersionSupport = { supported: true } | { supported: false; reason: string };

export function checkSupportedNodeVersion(version: unknown): NodeVersionSupport {
  if (typeof version !== "string") {
    return { supported: false, reason: "is not a valid Node.js version string" };
  }
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+].*)?$/.exec(version.trim());
  if (!match) {
    return { supported: false, reason: "is not a valid Node.js version string" };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < 24) {
    return {
      supported: false,
      reason: "cannot compile scoped regular-expression modifier groups `(?i:...)`",
    };
  }
  if (major === 24 && minor < 12) {
    return {
      supported: false,
      reason:
        "is affected by a V8 regexp interpreter bug where the first interpreted run of `(?i:...)` " +
        "can miss case-insensitive matches (fixed in Node.js 24.12.0)",
    };
  }
  return { supported: true };
}

/**
 * Self-test V8's inline case-insensitive modifier `(?i:...)` behavior in the current runtime.
 * Returns false on Node <= 22 (SyntaxError) and on affected Node 24.x runtimes (<= 24.11.1)
 * where the first interpreted run evaluates to `false`. This boot-time behavioural check is
 * the real guard against stale image caches, mirrors, or custom Node/V8 builds.
 */
export function probeScopedCaseInsensitiveRegex(): boolean {
  try {
    return new RegExp("(?i:^/(fr|en)/x$)").test("/FR/x");
  } catch {
    return false;
  }
}

export function assertSupportedNodeVersion(source: string, version?: string): void {
  const actual = version ?? process.versions.node;
  const support = checkSupportedNodeVersion(actual);
  if (!support.supported) {
    throw new Error(
      `${source} requires Node.js >= ${MINIMUM_RUNTIME_NODE_VERSION} (current runtime is ` +
        `${JSON.stringify(actual)}, which ${support.reason}).`,
    );
  }
  if (version === undefined && !probeScopedCaseInsensitiveRegex()) {
    throw new Error(
      `${source} detected a broken V8 scoped case-insensitive regexp (\`(?i:...)\`) evaluation ` +
        `on Node.js ${actual}. Use Node.js >= ${MINIMUM_RUNTIME_NODE_VERSION}.`,
    );
  }
}

export type NextVersionSupport =
  | { supported: true; prerelease: boolean; warning?: string }
  | { supported: false; reason: string };

/**
 * Keep the security floor and major-version boundary hard, but allow newer stable minors
 * with a warning. The adapter uses experimental Next internals, so semver compatibility
 * alone does not establish conformance. The exact upstream canary remains an explicit lane.
 */
export function checkSupportedNextVersion(version: unknown): NextVersionSupport {
  if (typeof version !== "string") {
    return { supported: false, reason: "does not declare a string Next.js version" };
  }
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      version,
    );
  if (!match) return { supported: false, reason: "is not a valid full Next.js version" };

  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major !== 16 || minor < 3) {
    return { supported: false, reason: "is outside the supported Next.js release line" };
  }

  const prerelease = match[4];
  if (prerelease !== undefined) {
    if (version !== PINNED_NEXT_CANARY) {
      return {
        supported: false,
        reason: `is not the pinned ${PINNED_NEXT_CANARY} canary conformance lane`,
      };
    }
    return { supported: true, prerelease: true };
  }

  // 16.3.8 includes the required cache isolation and image-optimizer security fixes
  // (GHSA-3w37-wq28-93x7, GHSA-4jqv-mc3x-m676, GHSA-cjq9-62q9-8jv4).
  if (minor === 3 && Number(match[3]) < 8) {
    return { supported: false, reason: "predates the required Next.js 16.3.8 security fixes" };
  }
  if (minor > TESTED_NEXT_MAX_MINOR) {
    return {
      supported: true,
      prerelease: false,
      warning: `is outside the tested Next.js range ${TESTED_NEXT_RELEASE_LINE}; compatibility has not been verified`,
    };
  }
  return { supported: true, prerelease: false };
}

export function assertSupportedNextVersion(
  version: unknown,
  source: string,
): NextVersionSupport & {
  supported: true;
} {
  const support = checkSupportedNextVersion(version);
  if (!support.supported) {
    const message =
      `${source} was built with Next.js ${JSON.stringify(version)}, which ${support.reason}. ` +
      `This adapter runtime supports ${SUPPORTED_NEXT_RELEASE_LINE}.`;
    // Read at consumption time so the same explicit override works for builds and pool startup.
    // Do not silently skip validation: every overridden rejection remains visible to the tester.
    if (process.env[NEXT_VERSION_OVERRIDE_ENV] === "1") {
      const warning = `${message} Continuing because ${NEXT_VERSION_OVERRIDE_ENV}=1; compatibility has not been verified.`;
      console.warn(warning);
      return {
        supported: true,
        prerelease: typeof version === "string" && version.split("+", 1)[0]!.includes("-"),
        warning,
      };
    }
    throw new Error(
      `${message} Rebuild with a supported Next.js version, or set ${NEXT_VERSION_OVERRIDE_ENV}=1 ` +
        `to continue with a warning for compatibility testing.`,
    );
  }
  if (support.warning) {
    console.warn(
      `${source} was built with Next.js ${JSON.stringify(version)}, which ${support.warning}.`,
    );
  }
  return support;
}
