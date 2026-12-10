import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createValkeyClient,
  type ValkeyClient,
} from "../../../src/pool-server/valkey-cache/client.js";
import { bufferToStream } from "../../../src/pool-server/valkey-cache/stream-codec.js";
import { ValkeyCacheHandler } from "../../../src/pool-server/valkey-cache/use-cache-handler.js";

// N92 regression against a REAL server: the adopt-don't-overwrite store script is Lua, and only a
// real server proves it. Uses the production RESP client (binary-safe bulk replies), not ioredis.
//
// Server: an ephemeral Valkey container when Docker is available (the pattern every other
// *.integration.test.ts uses); otherwise a local `valkey-server`/`redis-server` binary on PATH
// (wire- and Lua-compatible), so the regression also runs on machines without Docker. Skips
// cleanly when neither exists.

function docker(args: string[]): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

let dockerAvailable = false;
try {
  docker(["ps"]);
  dockerAvailable = true;
} catch {
  dockerAvailable = false;
}

function findBinary(names: string[]): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

const serverBinary = dockerAvailable ? undefined : findBinary(["valkey-server", "redis-server"]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("no port"));
      });
    });
  });
}

async function readStream(s: ReadableStream<Uint8Array>): Promise<string> {
  const reader = s.getReader();
  const chunks: Buffer[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface Replica {
  name: string;
  handler: ValkeyCacheHandler;
  renders: number;
}

describe.skipIf(!dockerAvailable && !serverBinary)(
  "N92: `use cache` convergence across replicas (integration)",
  () => {
    const containerName = `adapter-k8s-valkey-converge-${process.pid}`;
    let server: ChildProcess | undefined;
    let url = "";
    const clients: ValkeyClient[] = [];

    const newClient = () => {
      const client = createValkeyClient({ url });
      clients.push(client);
      return client;
    };

    beforeAll(async () => {
      if (dockerAvailable) {
        docker([
          "run",
          "-d",
          "--rm",
          "--name",
          containerName,
          "-p",
          "127.0.0.1::6379",
          "valkey/valkey:8-alpine",
        ]);
        const portLine = docker(["port", containerName, "6379/tcp"]).split("\n")[0]!;
        url = `redis://127.0.0.1:${Number(portLine.split(":").pop())}`;
      } else {
        const port = await freePort();
        server = spawn(
          serverBinary!,
          ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"],
          { stdio: "ignore" },
        );
        url = `redis://127.0.0.1:${port}`;
      }
      const probe = createValkeyClient({ url });
      try {
        for (let i = 0; i < 100; i++) {
          try {
            if ((await probe.get("__ready__")) === null) break;
          } catch {
            /* not ready */
          }
          await sleep(100);
        }
      } finally {
        await probe.quit().catch(() => undefined);
      }
    }, 60_000);

    afterAll(async () => {
      await Promise.all(clients.map((c) => c.quit().catch(() => undefined)));
      if (server) server.kill("SIGKILL");
      if (dockerAvailable) {
        try {
          docker(["rm", "-f", containerName]);
        } catch {
          /* already gone */
        }
      }
    });

    function fleet(buildId: string): Replica[] {
      // Each replica owns its own connection, exactly like separate pool pods.
      return ["A", "B", "C"].map((name) => ({
        name,
        renders: 0,
        handler: new ValkeyCacheHandler({ client: newClient(), buildId }),
      }));
    }

    /** One pool request: dispatch.ts's prepareForInvocation, then Next's use-cache-wrapper flow
     * (`get(key, implicitTags)` → miss → compute → `set`). */
    async function request(
      replica: Replica,
      key: string,
      softTags: string[] = ["_N_T_/page"],
    ): Promise<string> {
      const run = await replica.handler.prepareForInvocation();
      return run(async () => {
        const hit = await replica.handler.get(key, softTags);
        if (hit) return readStream(hit.value);
        replica.renders++;
        const value = `${replica.name}-render#${replica.renders}`;
        await replica.handler.set(
          key,
          Promise.resolve({
            value: bufferToStream(Buffer.from(value)),
            tags: ["t"],
            stale: 300,
            timestamp: performance.timeOrigin + performance.now(),
            expire: 3600,
            revalidate: 900,
          }),
        );
        return value;
      });
    }

    async function storedValue(buildId: string, key: string): Promise<string | undefined> {
      const raw = await newClient().hgetallBuffer(`k8s:${buildId}:entry:${key}`);
      return raw.v?.toString("utf8");
    }

    // Council R3: the script must refuse to adopt a row the reader (parseStoredMeta) rejects, or
    // a good computation could never replace it and every request would keep rendering.
    it.each([
      ["stale: null", { stale: null, tags: [] }],
      ["a numeric-string stale", { stale: "300", tags: [] }],
      ["an object for tags", { stale: 300, tags: {} }],
    ])(
      "replaces, rather than adopts, a stored row the reader would reject (%s)",
      async (_l, bad) => {
        const buildId = `n92-badmeta-${Math.random().toString(36).slice(2, 8)}`;
        const [a] = fleet(buildId);
        const t = Date.now();
        await newClient().hset(
          `k8s:${buildId}:entry:k`,
          "m",
          JSON.stringify({ timestamp: t, revalidate: 900, expire: 3600, ...bad }),
          "v",
          "unreadable",
        );
        expect(await request(a!, "k")).toBe("A-render#1");
        expect(await storedValue(buildId, "k")).toBe("A-render#1");
      },
    );

    it("serves one value from round 2 on, read from Valkey, and again after revalidateTag", async () => {
      // The Sep 2026 benchmark shape: pre-N92 this read ['A-render#1','B-render#1','C-render#1']
      // in EVERY round, with Valkey holding only the last writer's (unread) value.
      const replicas = fleet("n92-converge");
      const first: string[] = [];
      for (const r of replicas) {
        first.push(await request(r, "k"));
        await sleep(20);
      }
      // A staged get may not await I/O: each replica's first response is its own computation.
      expect(first).toEqual(["A-render#1", "B-render#1", "C-render#1"]);
      // Valkey kept the FIRST writer's value; B and C could only have learned it from Valkey.
      expect(await storedValue("n92-converge", "k")).toBe("A-render#1");
      for (let round = 0; round < 3; round++) {
        const row: string[] = [];
        for (const r of replicas) row.push(await request(r, "k"));
        expect(row).toEqual(["A-render#1", "A-render#1", "A-render#1"]);
      }
      expect(replicas.map((r) => r.renders)).toEqual([1, 1, 1]);

      // Invalidate from a replica that is not the first writer. Every front is dropped, every
      // replica recomputes once, and the first writer after the invalidation wins.
      await sleep(5);
      await replicas[1]!.handler.updateTags(["t"]);
      await sleep(5);
      for (const r of replicas) {
        await request(r, "k");
        await sleep(20);
      }
      expect(await storedValue("n92-converge", "k")).toBe("A-render#2");
      for (let round = 0; round < 2; round++) {
        const row: string[] = [];
        for (const r of replicas) row.push(await request(r, "k"));
        expect(row).toEqual(["A-render#2", "A-render#2", "A-render#2"]);
      }
      expect(replicas.map((r) => r.renders)).toEqual([2, 2, 2]);
    });

    it("an invalidation that lands while a replica computes still wins", async () => {
      const [a, b] = fleet("n92-mid-compute");
      await request(a!, "k");
      const run = await b!.handler.prepareForInvocation();
      await run(async () => {
        expect(await b!.handler.get("k", ["_N_T_/page"])).toBeUndefined();
        const computationStarted = performance.timeOrigin + performance.now();
        await sleep(10);
        await a!.handler.updateTags(["t"]);
        await sleep(10);
        await b!.handler.set(
          "k",
          Promise.resolve({
            value: bufferToStream(Buffer.from("B-late")),
            tags: ["t"],
            stale: 300,
            timestamp: computationStarted,
            expire: 3600,
            revalidate: 900,
          }),
        );
      });
      // The pre-invalidation entry is never adopted, and B's own pre-watermark value is stored
      // (the write is unconditional once the existing entry is stale) but never served.
      expect(await storedValue("n92-mid-compute", "k")).toBe("B-late");
      expect(await b!.handler.get("k", [])).toBeUndefined();
      const next = await request(b!, "k");
      expect(next).toBe("B-render#1");
      expect(await request(a!, "k")).not.toBe("A-render#1");
    });

    it("checks the request's implicit tags before adopting (revalidatePath)", async () => {
      const [a, b] = fleet("n92-soft");
      await request(a!, "k", ["_N_T_/p"]);
      await sleep(5);
      // Only the implicit path tag is invalidated; the entry's explicit tag is untouched.
      await a!.handler.updateTags(["_N_T_/p"]);
      await sleep(5);
      expect(await request(b!, "k", ["_N_T_/p"])).toBe("B-render#1");
      expect(await storedValue("n92-soft", "k")).toBe("B-render#1");
      expect(await request(b!, "k", ["_N_T_/p"])).toBe("B-render#1");
    });

    it("a forced regeneration (set without a staged miss) still replaces a fresh entry", async () => {
      const [a, b] = fleet("n92-forced");
      await request(a!, "k");
      const run = await b!.handler.prepareForInvocation();
      await run(() =>
        b!.handler.set(
          "k",
          Promise.resolve({
            value: bufferToStream(Buffer.from("forced")),
            tags: ["t"],
            stale: 300,
            timestamp: performance.timeOrigin + performance.now(),
            expire: 3600,
            revalidate: 900,
          }),
        ),
      );
      expect(await storedValue("n92-forced", "k")).toBe("forced");
      // The forced write verified no implicit tags, so a request carrying some misses once (its
      // response is its own computation) and then converges on the forced value.
      expect(await request(b!, "k")).toBe("B-render#1");
      expect(await request(b!, "k")).toBe("forced");
    });

    it("adopts binary values byte-for-byte", async () => {
      const [a, b] = fleet("n92-binary");
      const bytes = Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a, 0xc3, 0x28]);
      const store = async (replica: Replica, value: Buffer) => {
        const run = await replica.handler.prepareForInvocation();
        await run(async () => {
          expect(await replica.handler.get("k", [])).toBeUndefined();
          await replica.handler.set(
            "k",
            Promise.resolve({
              value: bufferToStream(value),
              tags: [],
              stale: 300,
              timestamp: performance.timeOrigin + performance.now(),
              expire: 3600,
              revalidate: 900,
            }),
          );
        });
      };
      await store(a!, bytes);
      await store(b!, Buffer.from("other"));
      const run = await b!.handler.prepareForInvocation();
      const hit = await run(() => b!.handler.get("k", []));
      const reader = hit!.value.getReader();
      const chunks: Buffer[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value!));
      }
      expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    });
  },
);
