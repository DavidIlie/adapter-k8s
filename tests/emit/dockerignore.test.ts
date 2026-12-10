// tests/emit/dockerignore.test.ts
import { minimatch } from "minimatch";
import { describe, it, expect } from "vitest";
import { generateDockerignore } from "../../src/emit/dockerignore.js";

describe("generateDockerignore", () => {
  it("excludes .env and all .env.* variants so secrets never reach image layers", () => {
    const result = generateDockerignore();
    expect(result).toContain("**/.[eE][nN][vV]\n");
    expect(result).toContain("**/.[eE][nN][vV].*");
  });

  it("matches mixed-case private paths but retains generated runtime state", () => {
    const patterns = generateDockerignore().trim().split("\n");
    const ignored = (file: string) =>
      patterns.some((pattern) => minimatch(file, pattern, { dot: true }));
    expect(ignored("context/node_modules/sibling/.Env.local")).toBe(true);
    expect(ignored("context/node_modules/sibling/.K8S-ADAPTER/OUTPUT")).toBe(true);
    expect(ignored("context/.k8s-adapter/internal-secret.key")).toBe(true);
    expect(ignored("context/.K8S-ADAPTER/Internal-Secret.Key")).toBe(true);
    expect(ignored("context/.k8s-adapter/relocated-next-dist")).toBe(false);
  });

  it("does NOT re-include .env.example — no env file variant belongs in an image", () => {
    const result = generateDockerignore();
    // The broad `**/.env.*` exclusion must stand with no negation punching a hole in it:
    // example files can drift into real-looking credentials and would be baked into
    // pushed image layers.
    expect(result).not.toMatch(/^!/m);
  });
});
