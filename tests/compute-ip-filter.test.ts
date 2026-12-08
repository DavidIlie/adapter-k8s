// Integration review F4: the forwarding-rule IP filter, checked against the filter GRAMMAR rather
// than a mocked fetch, and at every call site (REST, three gcloud argv sites, the Job's shell).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { forwardingRuleIpFilter } from "../src/emit/templates/utils.js";
import { renderRouteExtUpdateJob } from "../src/emit/templates/route-ext-update-job.js";

type Token = { kind: "text" | "string" | "op"; value: string };

/**
 * Lexer for the AIP-160 filter subset Compute and gcloud share: comparators (`=`, `!=`, `<`,
 * `<=`, `>`, `>=`), the has operator `:`, double-quoted strings with backslash escapes, and
 * bare text. Bare text stops at an operator character — which is exactly how an unquoted IPv6
 * literal falls apart.
 */
function lex(filter: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < filter.length) {
    const c = filter[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === '"') {
      let value = "";
      i++;
      while (i < filter.length && filter[i] !== '"') {
        if (filter[i] === "\\") i++;
        value += filter[i++];
      }
      if (filter[i] !== '"') throw new Error("unterminated string");
      i++;
      tokens.push({ kind: "string", value });
    } else {
      const op = /^(<=|>=|!=|=|<|>|:)/.exec(filter.slice(i));
      if (op) {
        tokens.push({ kind: "op", value: op[1]! });
        i += op[1]!.length;
      } else {
        const text = /^[^\s"=<>!:()]+/.exec(filter.slice(i))![0];
        tokens.push({ kind: "text", value: text });
        i += text.length;
      }
    }
  }
  return tokens;
}

describe("forwardingRuleIpFilter", () => {
  it("is one equality restriction on one string literal, for both address families", () => {
    for (const address of ["34.1.2.3", "2001:db8::1", "::ffff:192.0.2.1"]) {
      expect(lex(forwardingRuleIpFilter(address)), address).toEqual([
        { kind: "text", value: "IPAddress" },
        { kind: "op", value: "=" },
        { kind: "string", value: address },
      ]);
    }
  });

  it("documents why the old unquoted form broke for IPv6", () => {
    // `:` is the has operator: the restriction no longer means "IPAddress equals X".
    const tokens = lex("IPAddress=2001:db8::1");
    expect(tokens.filter((t) => t.kind === "op").map((t) => t.value)).toEqual(["=", ":", ":", ":"]);
  });

  it("refuses anything that is not an IP address", () => {
    for (const value of ['1.2.3.4" OR name = "x', "my-app-ip", "", "1.2.3.4 ", "::1%eth0"]) {
      expect(() => forwardingRuleIpFilter(value), value).toThrow(/non-IP address/);
    }
  });
});

describe("route-extension Job: forwarding-rule discovery by gateway IP", () => {
  function discover(address: string) {
    const dir = mkdtempSync(path.join(tmpdir(), "route-ext-filter-"));
    try {
      const log = path.join(dir, "calls.jsonl");
      writeFileSync(
        path.join(dir, "gcloud"),
        `#!/usr/bin/env node
const args = process.argv.slice(2);
require('node:fs').appendFileSync(process.env.CALL_LOG, JSON.stringify(args) + '\\n');
if (args[1] === 'addresses') console.log(process.env.GATEWAY_ADDRESS);
if (args[1] === 'forwarding-rules') console.log('https://compute/forwardingRules/my-app-https');
`,
        { mode: 0o700 },
      );
      const job = renderRouteExtUpdateJob({
        releaseName: "my-app",
        projectId: "p-123456",
        buildId: "filter",
      });
      const script = job
        .slice(
          job.indexOf('              echo "Resolving gateway frontend IP'),
          job.indexOf('              echo "Forwarding rules:"'),
        )
        .replace(/^ {14}/gm, "");
      expect(script).toContain("forwarding-rules list");
      const result = spawnSync("/bin/sh", ["-c", "set -e\n" + script], {
        encoding: "utf8",
        timeout: 5000,
        env: {
          PATH: dir + path.delimiter + process.env.PATH,
          CALL_LOG: log,
          GATEWAY_ADDRESS: address,
        },
      });
      expect(result.error).toBeUndefined();
      const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      return { status: result.status, output: result.stdout + result.stderr, calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("passes the same quoted filter the TypeScript call sites build", () => {
    for (const address of ["34.1.2.3", "2001:db8::1"]) {
      const { status, output, calls } = discover(address);
      expect(status, output).toBe(0);
      const list = calls.find((args) => args[1] === "forwarding-rules")!;
      expect(list).toContain(`--filter=${forwardingRuleIpFilter(address)}`);
    }
  });

  it("refuses a gateway address that is not an IP before listing anything", () => {
    const { status, calls } = discover('1.2.3.4" OR name="other-app');
    expect(status).toBe(1);
    expect(calls.some((args) => args[1] === "forwarding-rules")).toBe(false);
  });
});
