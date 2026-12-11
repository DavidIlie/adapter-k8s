// tests/go-front-proof-parity.test.ts
//
// Cross-language HMAC-SHA256 dispatch proof parity suite.
// Both this Vitest suite (TypeScript src/routing-common.ts) and
// docker/go-front/main_test.go (Go stdlib implementation) load the exact same
// vector fixture from tests/fixtures/dispatch-proof-vectors.json and assert
// identical buildProofHeaderNames, identical computeDispatchProof digests, and
// identical verifyDispatchProof verdicts (including rejection reasons).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import {
  buildProofHeaderNames,
  computeDispatchProof,
  dispatchProofInputsFromRequest,
  verifyDispatchProof,
  type MiddlewareMatcher,
} from "../src/routing-common.js";

interface ProofVector {
  name: string;
  manifest: {
    middleware: { matchers?: MiddlewareMatcher[] } | null;
    routeGraph: {
      rsc?: { header?: string; prefetchSegmentHeader?: string };
    };
  };
  expectedProofHeaderNames: string[];
  method: string;
  target: string;
  headers: Record<string, string[]>;
  issuedAtMs: number;
  body: string | null;
  expectedProof: string;
}

interface TamperedProofCase {
  name: string;
  baseVector: string;
  overrideMethod?: string;
  overrideTarget?: string;
  overrideHeaders?: Record<string, string[]>;
  overrideProof?: string;
  overrideNowMs?: number;
  expectedReason: "mismatch" | "malformed" | "stale" | "premature" | "body-unexpected";
}

interface VectorFixtureFile {
  secret: string;
  nowMs: number;
  vectors: ProofVector[];
  tamperedCases: TamperedProofCase[];
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = path.join(repoRoot, "tests", "fixtures", "dispatch-proof-vectors.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as VectorFixtureFile;

/**
 * Convert fixture headers (mixed-case names, UTF-8 values) into Node's
 * `req.headers` representation (lowercase names, latin1-encoded wire octets).
 */
function toNodeHeaders(
  headers: Record<string, string[]>,
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [key, values] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    const encoded = values.map((v) => Buffer.from(v, "utf8").toString("latin1"));
    const existing = out[lower];
    if (existing === undefined) {
      out[lower] = encoded.length === 1 ? encoded[0] : encoded;
    } else {
      const merged = Array.isArray(existing) ? [...existing, ...encoded] : [existing, ...encoded];
      out[lower] = merged;
    }
  }
  return out;
}

describe("cross-language dispatch proof parity (TypeScript ↔ docker/go-front)", () => {
  const byName = new Map(fixture.vectors.map((v) => [v.name, v]));

  it.each(fixture.vectors)("computes and verifies pinned digest for $name", (vector) => {
    const proofHeaderNames = buildProofHeaderNames(vector.manifest);
    expect(proofHeaderNames).toEqual(vector.expectedProofHeaderNames);

    const nodeHeaders = toNodeHeaders(vector.headers);
    const targetLatin1 = Buffer.from(vector.target, "utf8").toString("latin1");
    const bodyBuf = vector.body !== null ? Buffer.from(vector.body, "utf8") : undefined;

    const computed = computeDispatchProof(
      fixture.secret,
      dispatchProofInputsFromRequest(
        {
          method: vector.method,
          target: targetLatin1,
          headers: nodeHeaders,
          proofHeaderNames,
        },
        {
          issuedAtMs: vector.issuedAtMs,
          ...(bodyBuf !== undefined ? { body: bodyBuf } : {}),
        },
      ),
    );
    expect(computed).toBe(vector.expectedProof);

    const verdict = verifyDispatchProof(
      fixture.secret,
      {
        method: vector.method,
        target: targetLatin1,
        headers: nodeHeaders,
        proofHeaderNames,
      },
      vector.expectedProof,
      { nowMs: fixture.nowMs },
    );
    expect(verdict.trusted).toBe(true);
  });

  it("keeps present-empty and absent headers distinct across both languages", () => {
    const absent = byName.get("basic-get-empty-query")!;
    const presentEmpty = byName.get("present-empty-header-distinct-from-absent")!;
    expect(absent.expectedProof).not.toBe(presentEmpty.expectedProof);
  });

  it.each(fixture.tamperedCases)("rejects tampered case $name with $expectedReason", (tc) => {
    const base = byName.get(tc.baseVector);
    expect(base).toBeDefined();

    const method = tc.overrideMethod ?? base!.method;
    const target = tc.overrideTarget ?? base!.target;
    const headers = tc.overrideHeaders ?? base!.headers;
    const proof = tc.overrideProof ?? base!.expectedProof;
    const nowMs = tc.overrideNowMs ?? fixture.nowMs;

    const verdict = verifyDispatchProof(
      fixture.secret,
      {
        method,
        target: Buffer.from(target, "utf8").toString("latin1"),
        headers: toNodeHeaders(headers),
        proofHeaderNames: base!.expectedProofHeaderNames,
      },
      proof,
      { nowMs },
    );

    expect(verdict).toEqual({ trusted: false, reason: tc.expectedReason });
  });
});
