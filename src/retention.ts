import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";

export const RETENTION_MAX_BYTES = 800_000;
export interface BuildInventory {
  buildId: string;
  deploymentId: string;
  defaultPool: string;
  pools: string[];
  gracePeriodSeconds: number;
  responseHeadTimeoutMs?: number;
  assets: string[];
  actions: string[];
}
export interface RetainedBuild extends BuildInventory {
  origin: string;
  expiresAt: number;
}

export function validateInventory(value: unknown): asserts value is BuildInventory {
  const v = value as BuildInventory;
  if (
    !v ||
    typeof v.buildId !== "string" ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,62}$/.test(v.buildId) ||
    typeof v.deploymentId !== "string" ||
    v.deploymentId.length > 256 ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(v.defaultPool) ||
    !Array.isArray(v.pools) ||
    !v.pools.includes(v.defaultPool) ||
    !v.pools.every(
      (p) => typeof p === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p),
    ) ||
    !Number.isInteger(v.gracePeriodSeconds) ||
    v.gracePeriodSeconds < 1 ||
    v.gracePeriodSeconds > 3600 ||
    (v.responseHeadTimeoutMs !== undefined &&
      (!Number.isSafeInteger(v.responseHeadTimeoutMs) ||
        v.responseHeadTimeoutMs < 1 ||
        v.responseHeadTimeoutMs > 86_400_000)) ||
    !Array.isArray(v.assets) ||
    !v.assets.every(
      (p) =>
        typeof p === "string" &&
        p.length < 2048 &&
        /^(?:\/[^?#]*)?\/_next\/static\/immutable\/[^?#]+$/.test(p),
    ) ||
    !Array.isArray(v.actions) ||
    !v.actions.every((p) => typeof p === "string" && /^[a-f0-9]{40,64}$/.test(p))
  ) {
    throw new Error("Invalid retained build inventory");
  }
}

export function inventorySignature(payload: string, secret: string): string {
  return createHmac("sha256", secret)
    .update("retention-inventory:v1\0")
    .update(payload)
    .digest("hex");
}

/** ConfigMap write access must not grant authority to forward cookies or skip middleware. */
export function signRetention(builds: RetainedBuild[], secret: string) {
  const payload = JSON.stringify(builds);
  return {
    payload,
    signature: createHmac("sha256", secret).update("retention:v1\0").update(payload).digest("hex"),
  };
}

interface RetentionStatSignature {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface IndexedRetention {
  own: RetainedBuild;
  peer: RetainedBuild;
  ownAssets: ReadonlySet<string>;
  peerAssets: ReadonlySet<string>;
  ownActions: ReadonlySet<string>;
  peerActions: ReadonlySet<string>;
}

function sameStat(a: RetentionStatSignature | undefined, b: RetentionStatSignature): boolean {
  return (
    a !== undefined &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function verifyAndIndexRetention(
  raw: string,
  buildId: string,
  secret: string,
): IndexedRetention | undefined {
  const record = JSON.parse(raw)[buildId];
  if (typeof record?.payload !== "string" || !/^[a-f0-9]{64}$/.test(record.signature)) {
    return undefined;
  }
  const expected = createHmac("sha256", secret)
    .update("retention:v1\0")
    .update(record.payload)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(record.signature, "hex"))) return undefined;
  const builds = JSON.parse(record.payload) as RetainedBuild[];
  if (!Array.isArray(builds) || builds.length !== 2) return undefined;
  for (const build of builds) {
    validateInventory(build);
    const origin = new URL(build.origin);
    if (
      origin.protocol !== "http:" ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash ||
      !Number.isSafeInteger(build.expiresAt)
    ) {
      return undefined;
    }
  }
  if (
    builds.filter((b) => b.buildId === buildId).length !== 1 ||
    builds[0]!.buildId === builds[1]!.buildId
  ) {
    return undefined;
  }
  const own = builds[0]!.buildId === buildId ? builds[0]! : builds[1]!;
  const peer = builds[0]!.buildId === buildId ? builds[1]! : builds[0]!;
  return {
    own,
    peer,
    ownAssets: new Set(own.assets),
    peerAssets: new Set(peer.assets),
    ownActions: new Set(own.actions),
    peerActions: new Set(peer.actions),
  };
}

export function createRetentionReader(options: {
  file?: string;
  buildId: string;
  secret?: string;
}) {
  let cached: IndexedRetention | undefined;
  let lastStat: RetentionStatSignature | undefined;
  let lastRaw: Buffer | undefined;
  let refreshAt = 0;
  let refreshing: Promise<void> | undefined;
  return async (
    url: URL,
    method: string,
    deploymentId?: string,
    action?: string,
  ): Promise<RetainedBuild | undefined> => {
    const { file, secret } = options;
    if (!file || !secret) return;
    const now = Date.now();
    if (now >= refreshAt && !refreshing) {
      refreshing = (async () => {
        try {
          // Stat before reading so an unchanged mounted ConfigMap costs only one stat() and zero
          // file read / JSON parse / HMAC / regex validation work. Use nanosecond timestamps plus
          // (dev, ino, size) so kubelet symlink swaps and fast local writes are always noticed.
          const info = await stat(file, { bigint: true });
          const nextStat: RetentionStatSignature = {
            dev: info.dev,
            ino: info.ino,
            size: info.size,
            mtimeNs: info.mtimeNs,
            ctimeNs: info.ctimeNs,
          };
          if (sameStat(lastStat, nextStat)) return;
          if (info.size > BigInt(RETENTION_MAX_BYTES)) {
            cached = undefined;
            lastRaw = undefined;
            lastStat = nextStat;
            return;
          }
          const rawBuf = await readFile(file);
          if (rawBuf.byteLength > RETENTION_MAX_BYTES) {
            cached = undefined;
            lastRaw = undefined;
            lastStat = nextStat;
            return;
          }
          // Skip reparse + HMAC re-verify when metadata changed (e.g. touch/re-mount) but the
          // file bytes are identical; cached still reflects the previous verified verdict.
          if (lastRaw !== undefined && rawBuf.equals(lastRaw)) {
            lastStat = nextStat;
            return;
          }
          let next: IndexedRetention | undefined;
          try {
            next = verifyAndIndexRetention(rawBuf.toString("utf8"), options.buildId, secret);
          } catch {
            next = undefined;
          }
          cached = next;
          lastRaw = rawBuf;
          lastStat = nextStat;
        } catch {
          /* Missing or unreadable state fails closed back to this build's full routing. */
          cached = undefined;
          lastStat = undefined;
          lastRaw = undefined;
        } finally {
          refreshAt = Date.now() + 250;
        }
      })().finally(() => {
        refreshing = undefined;
      });
    }
    if (refreshing) await refreshing;
    if (!cached) return;
    const { own, peer, ownAssets, peerAssets, ownActions, peerActions } = cached;
    if (peer.expiresAt <= Date.now()) return;
    const hint = deploymentId || (url.search ? url.searchParams.get("dpl") : null);
    if (hint === own.deploymentId) return;
    if (hint === peer.deploymentId && method === "POST" && action && peerActions.has(action))
      return peer;
    if (
      (method === "GET" || method === "HEAD") &&
      !ownAssets.has(url.pathname) &&
      peerAssets.has(url.pathname)
    )
      return peer;
    if (method === "POST" && action && !ownActions.has(action) && peerActions.has(action))
      return peer;
    return;
  };
}
