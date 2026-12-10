// src/cli/sops-yaml.ts
//
// Zero-dependency SOPS YAML verification and policy normalization for `adapter-k8s emit --secrets sops`.
//
// Why this exists:
//  1. Checking `/^sops:/m` alone is unsafe: a `.sops.yaml` creation_rule whose `encrypted_regex`
//     targets the wrong key (e.g. `^metadata$`) exits 0 and emits a top-level `sops:` block while
//     leaving `data` / `stringData` values in CLEARTEXT. `assertSopsEncryptedSecretYaml` parses the
//     Secret YAML and proves that Kubernetes identity fields stay readable AND every sensitive
//     field under `data` / `stringData` is encrypted as a SOPS `ENC[...]` ciphertext.
//  2. Re-emit ciphertext reuse comparing decrypted plaintext alone breaks recipient rotation when
//     CI holds keys for both the old recipient A and the new recipient B. `extractNormalizedSopsPolicy`
//     extracts and canonicalizes the recipient/key-group identities and encryption policy fields
//     under `sops:` (excluding volatile `lastmodified`, `mac`, `enc`, `created_at`, `version`) so
//     prior ciphertext is reused ONLY when BOTH plaintext AND recipients/policy match.
import { existsSync, renameSync, rmSync } from "node:fs";

/** SOPS encrypted scalar marker (e.g. `ENC[AES256_GCM,data:...,iv:...,tag:...,type:str]`). */
const SOPS_ENC_VALUE_RE = /^ENC\[[A-Za-z0-9_]+,[^\]]+\]$/;

/** Volatile SOPS metadata keys that change on every encryption even when policy/recipients match. */
const VOLATILE_SOPS_KEYS = new Set(["lastmodified", "mac", "enc", "created_at", "version"]);

/** Keys under `sops:` that carry master-key recipient / key-group definitions. */
const RECIPIENT_SECTION_KEYS = new Set([
  "age",
  "pgp",
  "kms",
  "gcp_kms",
  "azure_kv",
  "hc_vault",
  "key_groups",
]);

export type YamlValue =
  | string
  | number
  | boolean
  | null
  | YamlValue[]
  | { [key: string]: YamlValue };

interface RawLine {
  indent: number;
  text: string;
}

function unquoteYamlScalar(raw: string): YamlValue {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "[]") return [];
  if (s === "{}") return {};
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?(?:0|[1-9][0-9]*)$/.test(s)) return Number(s);
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * Split a YAML mapping line `key: value` into `[key, rest]`, respecting quoted keys and
 * ignoring colons inside quotes or values (e.g. `ENC[AES256_GCM,data:...]`, `rediss://...`).
 */
function splitMappingLine(text: string): [string, string] | null {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i + 1 === text.length || text[i + 1] === " " || text[i + 1] === "\t")) {
      const rawKey = text.slice(0, i).trim();
      if (!rawKey) return null;
      const keyVal = unquoteYamlScalar(rawKey);
      const key = keyVal === null ? rawKey : String(keyVal);
      const rest = text.slice(i + 1).trim();
      return [key, rest];
    }
  }
  return null;
}

function isBlockScalarHeader(rest: string): boolean {
  return /^[|>][+-]?\d*$/.test(rest);
}

/**
 * Minimal indentation-aware YAML block parser sufficient for Kubernetes Secret manifests and
 * SOPS-encrypted YAML documents (mappings, sequences, block scalars, quoted/unquoted scalars).
 * Fails closed (returns `null`) on malformed structure or unsupported flow collections inside
 * mappings so callers never misinterpret unparsed YAML.
 */
export function parseSimpleYamlDocument(yamlText: string): Record<string, YamlValue> | null {
  const rawLines = yamlText.replace(/\r\n/g, "\n").split("\n");
  const lines: RawLine[] = [];
  let sawEndMarker = false;
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed === "---") {
      // Allow a single leading document-start marker; reject multi-document streams (fail closed).
      if (lines.length === 0 && !sawEndMarker) continue;
      return null;
    }
    if (trimmed === "...") {
      sawEndMarker = true;
      continue;
    }
    if (sawEndMarker) return null;
    const indent = raw.length - raw.trimStart().length;
    lines.push({ indent, text: trimmed });
  }
  if (lines.length === 0) return null;

  let idx = 0;
  let malformed = false;

  const consumeBlockScalar = (parentIndent: number): string => {
    const out: string[] = [];
    let blockIndent: number | null = null;
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent <= parentIndent) break;
      if (blockIndent === null) blockIndent = line.indent;
      out.push(" ".repeat(Math.max(0, line.indent - blockIndent)) + line.text);
      idx++;
    }
    return out.join("\n");
  };

  const parseBlock = (minIndent: number): YamlValue => {
    if (idx >= lines.length) return null;
    const first = lines[idx]!;
    if (first.indent < minIndent) return null;
    if (first.text === "-" || first.text.startsWith("- ")) {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  };

  const parseSequence = (seqIndent: number): YamlValue[] => {
    const arr: YamlValue[] = [];
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) break;
      if (!(line.text === "-" || line.text.startsWith("- "))) break;

      const afterDash = line.text === "-" ? "" : line.text.slice(2).trim();
      const itemContentIndent = seqIndent + 2;
      idx++;

      if (afterDash === "") {
        arr.push(parseBlock(seqIndent + 1));
        continue;
      }

      const inlinePair = splitMappingLine(afterDash);
      if (inlinePair) {
        const obj: Record<string, YamlValue> = {};
        const [k, rest] = inlinePair;
        if (isBlockScalarHeader(rest)) {
          obj[k] = consumeBlockScalar(itemContentIndent);
        } else if (rest === "") {
          obj[k] =
            idx < lines.length && lines[idx]!.indent > itemContentIndent
              ? parseBlock(itemContentIndent + 1)
              : null;
        } else {
          obj[k] = unquoteYamlScalar(rest);
        }
        // Parse any sibling keys belonging to this sequence-item mapping.
        while (idx < lines.length && lines[idx]!.indent >= itemContentIndent) {
          const sib = lines[idx]!;
          if (sib.indent > itemContentIndent) break;
          const sibPair = splitMappingLine(sib.text);
          if (!sibPair) break;
          idx++;
          const [sk, srest] = sibPair;
          if (isBlockScalarHeader(srest)) {
            obj[sk] = consumeBlockScalar(itemContentIndent);
          } else if (srest === "") {
            obj[sk] =
              idx < lines.length && lines[idx]!.indent > itemContentIndent
                ? parseBlock(itemContentIndent + 1)
                : null;
          } else {
            obj[sk] = unquoteYamlScalar(srest);
          }
        }
        arr.push(obj);
      } else {
        arr.push(unquoteYamlScalar(afterDash));
      }
    }
    return arr;
  };

  const parseMapping = (mapIndent: number): Record<string, YamlValue> => {
    const obj: Record<string, YamlValue> = {};
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) break;
      if (line.text === "-" || line.text.startsWith("- ")) break;
      const pair = splitMappingLine(line.text);
      if (!pair) break;
      idx++;
      const [key, rest] = pair;
      // Reject duplicate keys in the same mapping (prevents smuggling an unencrypted duplicate
      // `stringData:` / `data:` section alongside an encrypted one).
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        malformed = true;
        break;
      }
      if (isBlockScalarHeader(rest)) {
        obj[key] = consumeBlockScalar(mapIndent);
      } else if (rest === "") {
        obj[key] =
          idx < lines.length && lines[idx]!.indent > mapIndent ? parseBlock(mapIndent + 1) : null;
      } else {
        obj[key] = unquoteYamlScalar(rest);
      }
    }
    return obj;
  };

  const parsed = parseMapping(lines[0]!.indent);
  // Fail closed if duplicate keys or trailing unparsed lines remain (malformed YAML).
  if (malformed || idx !== lines.length) return null;
  return parsed;
}

function isPlainRecord(v: YamlValue | undefined): v is Record<string, YamlValue> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isSopsEncryptedScalar(v: YamlValue | undefined): v is string {
  return typeof v === "string" && SOPS_ENC_VALUE_RE.test(v.trim());
}

/**
 * Verify that `encryptedYaml` is a properly SOPS-encrypted Kubernetes Secret matching the
 * sensitive keys in `plaintextYaml`:
 *  - top-level `sops:` metadata block exists
 *  - Kubernetes identity fields (`apiVersion: v1`, `kind: Secret`, `metadata.name`) remain
 *    plaintext and readable (NOT encrypted as `ENC[...]`)
 *  - every sensitive key from `plaintextYaml`'s `data` / `stringData` is present AND every
 *    value under `data` / `stringData` in `encryptedYaml` is a SOPS `ENC[...]` ciphertext
 *    (fail closed on any cleartext leakage — never printing secret values).
 */
export function assertSopsEncryptedSecretYaml(
  encryptedYaml: string,
  plaintextYaml: string,
  label: string,
): void {
  const plainDoc = parseSimpleYamlDocument(plaintextYaml);
  if (!plainDoc) {
    throw new Error(
      `Internal error: could not parse plaintext Secret YAML for ${label} before SOPS verification.`,
    );
  }
  const expectedBySection: Record<"data" | "stringData", string[]> = {
    data: [],
    stringData: [],
  };
  for (const section of ["data", "stringData"] as const) {
    const raw = plainDoc[section];
    if (raw === undefined || raw === null) continue;
    if (!isPlainRecord(raw)) {
      throw new Error(
        `Plaintext Secret ${label} has non-mapping "${section}" field; refusing SOPS encryption.`,
      );
    }
    expectedBySection[section] = Object.keys(raw);
  }
  if (expectedBySection.data.length === 0 && expectedBySection.stringData.length === 0) {
    throw new Error(
      `Plaintext Secret ${label} declares no data or stringData keys to verify encryption against.`,
    );
  }

  const encDoc = parseSimpleYamlDocument(encryptedYaml);
  if (!encDoc) {
    throw new Error(
      `SOPS output for ${label} is not valid Secret YAML — refusing to certify or write it.`,
    );
  }

  if (!isPlainRecord(encDoc.sops) || Object.keys(encDoc.sops).length === 0) {
    throw new Error(
      `SOPS output for ${label} carries no sops metadata block — refusing to write unencrypted secret.`,
    );
  }

  // Verify Kubernetes identity fields stayed readable (not encrypted by an overly broad rule).
  if (encDoc.apiVersion !== "v1") {
    throw new Error(
      `SOPS output for ${label} did not preserve plaintext "apiVersion: v1"` +
        (isSopsEncryptedScalar(encDoc.apiVersion) ? ` (field was encrypted)` : "") +
        `. Add \`encrypted_regex: ^(data|stringData)$\` to your .sops.yaml creation_rule ` +
        `(or pass --sops-age-recipient) so Kubernetes identity fields stay readable while ` +
        `data/stringData values are encrypted.`,
    );
  }
  if (encDoc.kind !== "Secret") {
    throw new Error(
      `SOPS output for ${label} did not preserve plaintext "kind: Secret"` +
        (isSopsEncryptedScalar(encDoc.kind) ? ` (field was encrypted)` : "") +
        `. Add \`encrypted_regex: ^(data|stringData)$\` to your .sops.yaml creation_rule ` +
        `(or pass --sops-age-recipient).`,
    );
  }
  if (
    !isPlainRecord(encDoc.metadata) ||
    typeof encDoc.metadata.name !== "string" ||
    encDoc.metadata.name.length === 0 ||
    isSopsEncryptedScalar(encDoc.metadata.name)
  ) {
    throw new Error(
      `SOPS output for ${label} did not preserve a readable plaintext "metadata.name"` +
        (isPlainRecord(encDoc.metadata) && isSopsEncryptedScalar(encDoc.metadata.name)
          ? ` (field was encrypted)`
          : "") +
        `. Add \`encrypted_regex: ^(data|stringData)$\` to your .sops.yaml creation_rule ` +
        `(or pass --sops-age-recipient).`,
    );
  }

  // Verify EVERY expected AND actual key under `data` and `stringData` is SOPS-encrypted.
  for (const section of ["data", "stringData"] as const) {
    const expectedKeys = expectedBySection[section];
    const encSection = encDoc[section];
    if (expectedKeys.length > 0) {
      if (!isPlainRecord(encSection)) {
        throw new Error(
          `SOPS output for ${label} is missing encrypted "${section}" mapping — refusing.`,
        );
      }
      for (const key of expectedKeys) {
        if (!(key in encSection)) {
          throw new Error(
            `SOPS output for ${label} is missing expected field "${section}.${key}" — refusing.`,
          );
        }
        if (!isSopsEncryptedScalar(encSection[key])) {
          throw new Error(
            `SOPS output for ${label} left sensitive field "${section}.${key}" UNENCRYPTED ` +
              `(cleartext). Refusing — check that your .sops.yaml creation_rule sets ` +
              `\`encrypted_regex: ^(data|stringData)$\` (or does not exclude ${section}).`,
          );
        }
      }
    }
    if (encSection !== undefined && encSection !== null) {
      if (!isPlainRecord(encSection)) {
        throw new Error(
          `SOPS output for ${label} has non-mapping "${section}" value — refusing to risk cleartext.`,
        );
      }
      for (const [key, val] of Object.entries(encSection)) {
        if (!isSopsEncryptedScalar(val)) {
          throw new Error(
            `SOPS output for ${label} left sensitive field "${section}.${key}" UNENCRYPTED ` +
              `(cleartext). Refusing — check that your .sops.yaml creation_rule encrypts all ` +
              `data/stringData fields.`,
          );
        }
      }
    }
  }
}

function normalizeSopsValue(value: YamlValue): YamlValue {
  if (Array.isArray(value)) {
    const items = value
      .map((item) => normalizeSopsValue(item))
      .filter((item) => {
        if (item === null) return false;
        if (Array.isArray(item) && item.length === 0) return false;
        if (isPlainRecord(item) && Object.keys(item).length === 0) return false;
        return true;
      });
    // Canonical order so recipient reordering doesn't cause noise while additions/removals/rotations do.
    return items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, YamlValue> = {};
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_SOPS_KEYS.has(key)) continue;
      const norm = normalizeSopsValue(value[key]!);
      if (norm === null) continue;
      if (Array.isArray(norm) && norm.length === 0) continue;
      if (isPlainRecord(norm) && Object.keys(norm).length === 0) continue;
      out[key] = norm;
    }
    return out;
  }
  return value;
}

/**
 * Extract a deterministic JSON representation of a SOPS document's encryption policy and
 * recipient / key-group identities (stripping volatile `lastmodified`, `mac`, `enc`,
 * `created_at`, `version`). Returns `null` if the document has no recognizable recipient
 * definitions (fail closed — forces re-encryption rather than reusing stale ciphertext).
 */
export function extractNormalizedSopsPolicy(encryptedYaml: string): string | null {
  const doc = parseSimpleYamlDocument(encryptedYaml);
  if (!doc || !isPlainRecord(doc.sops)) return null;
  const normalized = normalizeSopsValue(doc.sops);
  if (!isPlainRecord(normalized)) return null;
  const hasAnyRecipientSection = Object.keys(normalized).some((k) => RECIPIENT_SECTION_KEYS.has(k));
  if (!hasAnyRecipientSection) return null;
  return JSON.stringify(normalized);
}

/**
 * Temporarily move an existing file aside (atomic rename on the same filesystem) while running
 * `fn()`, restoring it unconditionally in `finally`. Used by `preflightSopsEncryption` to probe
 * real target basenames (`internal-secret.sops.yaml`, `valkey-secret.sops.yaml`) without
 * clobbering a prior committed bundle's encrypted files.
 */
export async function withPreservedFile<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const existed = existsSync(filePath);
  const backupPath = `${filePath}.preflight-bak.${process.pid}`;
  if (existed) {
    rmSync(backupPath, { force: true });
    renameSync(filePath, backupPath);
  }
  try {
    return await fn();
  } finally {
    rmSync(filePath, { force: true });
    if (existed && existsSync(backupPath)) {
      renameSync(backupPath, filePath);
    }
  }
}
