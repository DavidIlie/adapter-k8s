import { readFileSync } from "node:fs";
import path from "node:path";
import {
  assertSafeReleaseName,
  assertSafeSecretName,
  escapeHelmActions,
  renderJobModeReconcilerKeepEntries,
} from "./utils.js";

// A per-release Secret holding the Valkey connection URL + AUTH string + optional CA that the
// pool servers use for the shared `use cache` / PPR cache. It is rendered into the Helm chart
// from the managed Memorystore instance's discovery endpoint after provisioning, or from a
// bring-your-own `cache.url`/`cache.password`/`cache.ca` (unless `cache.existingSecret`
// delegates Secret ownership to the operator). The pool reads VALKEY_URL / VALKEY_AUTH /
// VALKEY_CA_CERT and, when present, registers the Valkey cache handler. Older adapter releases
// applied the same rendered object imperatively; deploy.ts migrates only that strictly
// identified legacy Secret into Helm.
export const VALKEY_SECRET_NAME = "valkey";
export const VALKEY_URL_KEY = "url";
export const VALKEY_AUTH_KEY = "auth";
// PEM of the cache server's CA — present when the managed instance uses in-transit
// encryption (AUTH mode) or when bring-your-own `cache.ca` is configured. The pool pins TLS
// verification to this CA.
export const VALKEY_CA_KEY = "ca";

const PEM_CERT_BEGIN = "-----BEGIN CERTIFICATE-----";
const PEM_CERT_END = "-----END CERTIFICATE-----";
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

/**
 * Validate a PEM-encoded CA certificate (or bundle) supplied via `cache.ca`. Rejects private
 * keys, file paths accidentally passed as plain strings, and non-PEM values before they
 * reach rendered Secret manifests.
 */
export function assertSafePemCertificate(pem: unknown, field = "cache.ca"): asserts pem is string {
  if (typeof pem !== "string" || pem.includes("\0")) {
    throw new Error(
      `Invalid ${field}: expected a PEM-encoded certificate string (e.g. from ` +
        `process.env.VALKEY_CA_CERT or { file: "..." }).`,
    );
  }
  if (PEM_PRIVATE_KEY_RE.test(pem)) {
    throw new Error(
      `Invalid ${field}: value contains a PRIVATE KEY block. Supply only the public CA ` +
        `certificate PEM (-----BEGIN CERTIFICATE-----).`,
    );
  }
  const begin = pem.indexOf(PEM_CERT_BEGIN);
  const end = pem.indexOf(PEM_CERT_END);
  if (begin === -1 || end === -1 || end < begin) {
    const looksLikePath =
      /^(?:\/|\.{1,2}\/)/.test(pem.trim()) || /\.(?:pem|crt|cer)$/i.test(pem.trim());
    throw new Error(
      `Invalid ${field}: expected a PEM-encoded certificate containing ` +
        `"${PEM_CERT_BEGIN}" and "${PEM_CERT_END}"` +
        (looksLikePath
          ? `. Got a file-path-like string (${JSON.stringify(pem)}) — pass ` +
            `{ file: ${JSON.stringify(pem)} }, readFileSync(..., "utf8"), or ` +
            `process.env.VALKEY_CA_CERT instead.`
          : `.`),
    );
  }
}

/**
 * Resolve `cache.ca` (either a PEM string from env/readFileSync or a `{ file }` reference) to
 * a validated PEM certificate string, or `undefined` when unset/empty.
 */
export function resolveCacheCa(
  ca: string | { file: string } | undefined,
  projectDir?: string,
): string | undefined {
  if (ca === undefined || ca === "") return undefined;
  if (typeof ca === "string") {
    assertSafePemCertificate(ca, "cache.ca");
    return ca;
  }
  if (typeof ca === "object" && ca !== null && typeof ca.file === "string" && ca.file.length > 0) {
    const absPath = path.isAbsolute(ca.file)
      ? ca.file
      : path.resolve(projectDir ?? process.cwd(), ca.file);
    let raw: string;
    try {
      raw = readFileSync(absPath, "utf-8");
    } catch (err) {
      throw new Error(
        `Could not read cache.ca file ${JSON.stringify(ca.file)} (resolved to ${absPath}): ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    assertSafePemCertificate(raw, `cache.ca.file (${ca.file})`);
    return raw;
  }
  throw new Error(
    `Invalid cache.ca: expected a PEM string (e.g. process.env.VALKEY_CA_CERT) or ` +
      `{ file: "<path>" }.`,
  );
}

/**
 * Env-var snippet (YAML list items) injecting VALKEY_URL / VALKEY_AUTH / VALKEY_CA_CERT into a
 * pool container. `optional: true` on the Secret refs is deliberate: pool registration is gated
 * on VALKEY_URL being present, so a missing secret falls back to Next's in-process handler rather
 * than failing startup.
 */
export function renderValkeyEnv(
  releaseName: string,
  indent: string,
  existingSecret?: string,
): string {
  assertSafeReleaseName(releaseName);
  const secretScalar =
    existingSecret !== undefined
      ? (assertSafeSecretName(existingSecret), JSON.stringify(existingSecret))
      : `${releaseName}-${VALKEY_SECRET_NAME}`;
  return `${indent}- name: VALKEY_URL
${indent}  valueFrom:
${indent}    secretKeyRef:
${indent}      name: ${secretScalar}
${indent}      key: ${VALKEY_URL_KEY}
${indent}      optional: true
${indent}- name: VALKEY_AUTH
${indent}  valueFrom:
${indent}    secretKeyRef:
${indent}      name: ${secretScalar}
${indent}      key: ${VALKEY_AUTH_KEY}
${indent}      optional: true
${indent}- name: VALKEY_CA_CERT
${indent}  valueFrom:
${indent}    secretKeyRef:
${indent}      name: ${secretScalar}
${indent}      key: ${VALKEY_CA_KEY}
${indent}      optional: true`;
}

/** The Helm-owned Valkey connection Secret, rendered at build/deploy time (BYO or managed). */
export function renderValkeySecret({
  releaseName,
  url,
  password,
  ca,
}: {
  releaseName: string;
  url: string;
  password?: string;
  ca?: string;
}): string {
  assertSafeReleaseName(releaseName);
  const entries: [string, string][] = [[VALKEY_URL_KEY, url]];
  if (password) entries.push([VALKEY_AUTH_KEY, password]);
  if (ca) entries.push([VALKEY_CA_KEY, ca]);
  return `apiVersion: v1
kind: Secret
metadata:
  name: ${releaseName}-${VALKEY_SECRET_NAME}
  annotations:
    helm.sh/resource-policy: keep
${renderJobModeReconcilerKeepEntries("    ")}  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: valkey-secret
type: Opaque
stringData:
${entries.map(([k, v]) => `  ${k}: ${escapeHelmActions(JSON.stringify(v))}`).join("\n")}
`;
}
