import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// kubectl parses `-o jsonpath=…` itself; a quoted `{"…"}` literal containing a raw newline byte is
// "unterminated quoted string" and the command fails. Escapes must reach kubectl as `\n`, i.e.
// `{"\\n"}` in TS source. CLI and cutover tests mock exec, so nothing else parses these strings —
// a literal newline in gates.ts broke every live deploy until a k3d run caught it.
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

describe("kubectl jsonpath literals in src/", () => {
  it("never embed a raw newline inside a quoted jsonpath literal", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(join(__dirname, "..", "src"))) {
      const text = readFileSync(file, "utf8");
      // In a single-quoted or template literal, `\n` with ONE backslash becomes a newline byte at
      // runtime; kubectl needs `\\n` in source so it receives backslash-n.
      for (const match of text.matchAll(/(['`])jsonpath=[^'`]*\1/g)) {
        if (/(?<!\\)\\n/.test(match[0]) || match[0].includes("\n")) {
          const line = text.slice(0, match.index).split("\n").length;
          offenders.push(`${file}:${line}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
