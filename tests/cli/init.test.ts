// tests/cli/init.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  buildInitGcloudCommands,
  runInit,
  cliServiceAccountEmail,
  deployExtRoleId,
  deployServiceAccountEmail,
  DEPLOY_EXT_ROLE_PERMISSIONS,
} from "../../src/cli/init.js";
import * as exec from "../../src/cli/exec.js";
import * as scaffold from "../../src/cli/scaffold.js";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";

vi.mock("../../src/cli/exec.js");
vi.mock("../../src/cli/scaffold.js");

const VALID = {
  projectId: "my-project",
  region: "us-central1",
  hosts: ["app.example.com"],
  bucket: "my-project-nextjs-static",
  registry: "us-central1-docker.pkg.dev/my-project/nextjs",
  releaseName: "my-app",
};
const OK = { exitCode: 0, stdout: "", stderr: "" };

describe("buildInitGcloudCommands", () => {
  const baseGcloud = {
    projectId: VALID.projectId,
    region: VALID.region,
    bucket: VALID.bucket,
    releaseName: VALID.releaseName,
  };

  it("generates core GCP infrastructure, routing backend/healthcheck, and Autopilot vs Standard NetworkPolicy cluster commands", () => {
    const commands = buildInitGcloudCommands(baseGcloud);

    expect(commands.find((c) => c.description.includes("GCS bucket"))?.args).toContain(
      "gs://my-project-nextjs-static",
    );
    expect(commands.find((c) => c.description.includes("Required APIs"))?.args).toContain(
      "container.googleapis.com",
    );
    expect(
      commands.find((c) => c.description.includes("Reserve Global Static IP"))?.args,
    ).toContain("addresses");

    const autopilotCluster = commands.find((c) => c.args.includes("clusters"))!;
    expect(autopilotCluster.args).toContain("create-auto");
    expect(autopilotCluster.args).not.toContain("--enable-network-policy");

    const stdCluster = buildInitGcloudCommands({ ...baseGcloud, autopilot: false }).find((c) =>
      c.args.includes("clusters"),
    )!;
    expect(stdCluster.args).toEqual(expect.arrayContaining(["create", "--enable-network-policy"]));
    expect(stdCluster.args).not.toContain("create-auto");

    const backendCmd = commands.find((c) => c.description.includes("backend service for routing"))!;
    expect(backendCmd.args).toEqual(
      expect.arrayContaining(["EXTERNAL_MANAGED", "--connection-draining-timeout=60"]),
    );
    const hcCmd = commands.find((c) => c.description.includes("health check for routing"))!;
    expect(hcCmd.args).toEqual(
      expect.arrayContaining(["http", "8081", "/readyz", "my-app-routing-ready-hc"]),
    );
    expect(hcCmd.args).not.toContain("grpc");
    expect(commands.find((c) => c.description.includes("LbRouteExtension"))).toBeUndefined();
  });

  it("shares apex DNS authorization while giving apex and wildcard distinct map entries <= 63 chars", () => {
    const domain = `${"long".repeat(10)}.example.com`;
    const commands = buildInitGcloudCommands({ ...VALID, hosts: [domain, `*.${domain}`] });
    const auth = commands.filter(({ args }) => args[1] === "dns-authorizations");
    expect(auth).toHaveLength(1);
    expect(auth[0]!.args[3]!.length).toBeLessThanOrEqual(63);
    const cert = commands.find(({ args }) => args[1] === "certificates")!;
    expect(cert.args[cert.args.indexOf("--dns-authorizations") + 1]).toBe(auth[0]!.args[3]);
    const entries = commands
      .filter(({ args }) => args[2] === "entries")
      .map(({ args }) => args[4]!);
    expect(new Set(entries).size).toBe(2);
    expect(entries.every((name) => name.length <= 63)).toBe(true);
  });

  it("binds deploy and cutover Workload Identities to the configured namespace and rejects unsafe namespaces", () => {
    const commands = buildInitGcloudCommands({ ...VALID, namespace: "tenant-a" });
    const wi = commands.filter((c) => c.args.includes("roles/iam.workloadIdentityUser"));
    expect(
      wi.some((c) =>
        c.args.includes("serviceAccount:my-project.svc.id.goog[tenant-a/my-app-deploy-sa]"),
      ),
    ).toBe(true);
    const cutoverBinding = wi.find((c) =>
      c.args.includes("serviceAccount:my-project.svc.id.goog[tenant-a/my-app-cutover-sa]"),
    );
    expect(cutoverBinding?.args[3]).toMatch(
      /^nextjs-cutover-[a-f0-9]{12}@my-project\.iam\.gserviceaccount\.com$/,
    );

    expect(() => buildInitGcloudCommands({ ...VALID, namespace: 'bad";inject' })).toThrow(
      /Invalid namespace/,
    );
  });

  it("S6/M9: splits deploy and CLI GSAs, scopes registry writer to repository, and revokes legacy grants after granting", () => {
    const DEPLOY_SA = `serviceAccount:${deployServiceAccountEmail("my-app", "my-project")}`;
    const CLI_SA = `serviceAccount:${cliServiceAccountEmail("my-app", "my-project")}`;
    const commands = buildInitGcloudCommands(baseGcloud);
    const grantsFor = (
      role: string,
      verb: "add-iam-policy-binding" | "remove-iam-policy-binding",
    ) => commands.filter((c) => c.args.includes(role) && c.args.includes(verb));

    const created = commands
      .filter((c) => c.args.includes("service-accounts") && c.args.includes("create"))
      .map((c) => c.args[3]);
    expect(created).toEqual(expect.arrayContaining(["my-app-deploy", "my-app-cli"]));

    const flat = commands.map((c) => c.args.join(" ")).join("\n");
    expect(flat).not.toContain("roles/networkservices.admin");
    expect(flat).not.toContain("roles/compute.loadBalancerAdmin");
    const deployGrants = commands.filter(
      (c) => c.args.includes("add-iam-policy-binding") && c.args.includes(DEPLOY_SA),
    );
    expect(deployGrants).toHaveLength(1);
    expect(deployGrants[0]!.args).toContain(
      `projects/my-project/roles/${deployExtRoleId("my-app")}`,
    );

    const wi = commands.filter((c) => c.args.includes("roles/iam.workloadIdentityUser"));
    expect(wi).toHaveLength(2);
    expect(wi[0]!.args).toContain(deployServiceAccountEmail("my-app", "my-project"));
    expect(wi.map((c) => c.args.join(" ")).join("\n")).not.toContain("my-app-cli@");

    for (const role of ["roles/storage.objectAdmin", "roles/artifactregistry.writer"]) {
      const grants = grantsFor(role, "add-iam-policy-binding");
      const revokes = grantsFor(role, "remove-iam-policy-binding");
      expect(grants).toHaveLength(1);
      expect(grants[0]!.args).toContain(CLI_SA);
      expect(grants[0]!.args).not.toContain(DEPLOY_SA);
      expect(revokes).toHaveLength(1);
      expect(revokes[0]!.args).toEqual(
        expect.arrayContaining([DEPLOY_SA, "--condition=None", "--quiet"]),
      );
      expect(commands.indexOf(revokes[0]!)).toBeGreaterThan(commands.indexOf(grants[0]!));
    }
    const writerGrant = grantsFor("roles/artifactregistry.writer", "add-iam-policy-binding")[0]!;
    expect(writerGrant.args).toEqual(expect.arrayContaining(["repositories", "nextjs"]));
    expect(writerGrant.args).not.toContain("projects");
    expect(
      grantsFor("roles/artifactregistry.writer", "remove-iam-policy-binding")[0]!.args,
    ).toContain("repositories");
    expect(grantsFor("roles/storage.objectAdmin", "remove-iam-policy-binding")[0]!.args).toContain(
      "gs://my-project-nextjs-static",
    );
  });

  it("derives valid GCP custom-role ids from release names", () => {
    expect(deployExtRoleId("my-app")).toBe("nextjs_deploy_ext_my_app");
    for (const name of ["a", "my-app", "x".repeat(40)]) {
      expect(deployExtRoleId(name)).toMatch(/^[a-zA-Z0-9_]{3,64}$/);
    }
  });
});

describe("runInit", () => {
  let tmpDir: string;
  const init = (over: Record<string, unknown> = {}) =>
    runInit({ ...VALID, projectDir: tmpDir, iamRetryDelayMs: 0, ...over });

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "adapter-k8s-init-test-"));
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(scaffold, "generateAdapterConfig").mockReturnValue("config");
    vi.spyOn(scaffold, "generateInfrastructureJson").mockImplementation((c) => JSON.stringify(c));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("writes the selected config variant and refuses to move an existing release to another namespace", async () => {
    const execCapture = vi.spyOn(exec, "execCapture").mockResolvedValue(OK);
    process.env.ADAPTER_K8S_CONFIG = "staging";
    try {
      await init({ namespace: "apps" });
    } finally {
      delete process.env.ADAPTER_K8S_CONFIG;
    }

    const variantPath = path.join(tmpDir, ".k8s-adapter", "infrastructure.staging.json");
    expect(existsSync(variantPath)).toBe(true);
    expect(existsSync(path.join(tmpDir, ".k8s-adapter", "infrastructure.json"))).toBe(false);
    expect(JSON.parse(readFileSync(variantPath, "utf-8")).namespace).toBe("apps");

    execCapture.mockClear();
    mkdirSync(path.join(tmpDir, ".k8s-adapter"), { recursive: true });
    writeFileSync(
      path.join(tmpDir, ".k8s-adapter", "infrastructure.json"),
      JSON.stringify({ namespace: "default" }),
    );
    await expect(init({ namespace: "apps" })).rejects.toThrow(
      /Cannot change the namespace.*default.*apps/s,
    );
    expect(execCapture).not.toHaveBeenCalled();
  });

  it("retries transient IAM failures, handles ALREADY_EXISTS, and creates/updates the custom role (no admin roles)", async () => {
    let storageGrantFailed = false;
    const execCapture = vi.spyOn(exec, "execCapture").mockImplementation(async (_cmd, args) => {
      if (args.includes("roles/storage.objectAdmin") && !storageGrantFailed) {
        storageGrantFailed = true;
        return { exitCode: 1, stdout: "", stderr: "denied" };
      }
      if (args.includes("roles/artifactregistry.writer")) {
        return { exitCode: 1, stdout: "", stderr: "ALREADY_EXISTS" };
      }
      return OK;
    });

    await init();
    const calls = execCapture.mock.calls.map(([, args]) => args);
    const roleCreate = calls.find((a) => a.includes("roles") && a.includes("create"))!;
    expect(roleCreate).toContain(deployExtRoleId(VALID.releaseName));
    for (const perm of DEPLOY_EXT_ROLE_PERMISSIONS) expect(roleCreate.join(" ")).toContain(perm);
    const flat = calls.map((a) => a.join(" ")).join("\n");
    expect(flat).not.toContain("roles/networkservices.admin");
    expect(flat).not.toContain("roles/compute.loadBalancerAdmin");
    expect(scaffold.generateAdapterConfig).toHaveBeenCalled();
    expect(scaffold.generateInfrastructureJson).toHaveBeenCalled();

    execCapture.mockClear();
    execCapture.mockImplementation(async (_cmd, args) =>
      args.includes("roles") && args.includes("create")
        ? { exitCode: 1, stdout: "", stderr: "ALREADY_EXISTS" }
        : OK,
    );
    await init();
    const roleUpdate = execCapture.mock.calls
      .map(([, args]) => args)
      .find((a) => a.includes("roles") && a.includes("update"))!;
    expect(roleUpdate).toContain(deployExtRoleId(VALID.releaseName));
    for (const perm of DEPLOY_EXT_ROLE_PERMISSIONS) expect(roleUpdate.join(" ")).toContain(perm);
  });

  it("fails loudly when the custom role cannot be created (no admin-role fallback)", async () => {
    vi.spyOn(exec, "execCapture").mockImplementation(async (_cmd, args) =>
      args[0] === "--version"
        ? { exitCode: 0, stdout: "Google Cloud SDK 500.0.0", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "PERMISSION_DENIED" },
    );
    await expect(init()).rejects.toThrow(/custom IAM role/);
  });

  it("S6: converges GSA split on re-run (revokes existing, skips absent without retries) and fails loudly if denied", async () => {
    const execCapture = vi.spyOn(exec, "execCapture");
    const setOutcome = (outcome: "removed" | "absent" | "denied") => {
      execCapture.mockClear();
      execCapture.mockImplementation(async (_cmd, args) => {
        if (!args.includes("remove-iam-policy-binding")) return OK;
        if (outcome === "removed") return OK;
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            outcome === "absent"
              ? "ERROR: Policy binding with the specified member and role not found!"
              : "PERMISSION_DENIED: caller lacks setIamPolicy",
        };
      });
    };

    setOutcome("removed");
    await init();
    const deploySa = `serviceAccount:${deployServiceAccountEmail(VALID.releaseName, VALID.projectId)}`;
    const cliSa = `serviceAccount:${cliServiceAccountEmail(VALID.releaseName, VALID.projectId)}`;
    const revokes = execCapture.mock.calls
      .map(([, a]) => a)
      .filter((a) => a.includes("remove-iam-policy-binding"));
    expect(revokes).toHaveLength(2);
    for (const argv of revokes) expect(argv).toContain(deploySa);
    const grants = execCapture.mock.calls
      .map(([, a]) => a)
      .filter(
        (a) =>
          a.includes("add-iam-policy-binding") &&
          (a.includes("roles/storage.objectAdmin") || a.includes("roles/artifactregistry.writer")),
      );
    expect(grants).toHaveLength(2);
    for (const argv of grants) expect(argv).toContain(cliSa);

    setOutcome("absent");
    await init();
    expect(
      execCapture.mock.calls.filter(([, a]) => a.includes("remove-iam-policy-binding")),
    ).toHaveLength(2);

    setOutcome("denied");
    await expect(init()).rejects.toThrow(/Revoke .* failed after retries/);
  });

  it("validates operator inputs before running anything (injection guards)", async () => {
    const execCapture = vi.spyOn(exec, "execCapture").mockResolvedValue(OK);

    for (const [overrides, pattern] of [
      [{ hosts: ["evil'example.com"] }, /Invalid hostname/],
      [{ bucket: "bad bucket'" }, /Invalid bucket name/],
      [{ registry: "registry.example.com/x:tag" }, /Invalid image registry/],
      [{ projectId: "BAD" }, /Invalid projectId/],
      [{ region: "us central1" }, /Invalid region/],
    ] as const) {
      await expect(init(overrides)).rejects.toThrow(pattern);
    }
    expect(execCapture).not.toHaveBeenCalled();
  });

  it("M4b: scaffolds .gitignore with .k8s-adapter/* (unignoring gitops/), stays idempotent, appends cleanly, and skips on dry-run", async () => {
    const execCapture = vi.spyOn(exec, "execCapture").mockResolvedValue(OK);
    const gitignorePath = path.join(tmpDir, ".gitignore");

    await init({ dryRun: true });
    expect(execCapture).not.toHaveBeenCalled();
    expect(existsSync(gitignorePath)).toBe(false);
    const printed = vi
      .mocked(console.log)
      .mock.calls.map((c) => String(c[0]))
      .join("\n");
    expect(printed).toContain("[dry-run] gcloud iam roles create");
    expect(printed).toContain(deployExtRoleId(VALID.releaseName));

    await init();
    expect(readFileSync(gitignorePath, "utf-8")).toBe(
      ".k8s-adapter/*\n!.k8s-adapter/gitops/\n!.k8s-adapter/gitops.*/\n",
    );

    await init();
    expect(
      readFileSync(gitignorePath, "utf-8")
        .split("\n")
        .filter((l) => l.trim() === ".k8s-adapter/*"),
    ).toHaveLength(1);

    writeFileSync(gitignorePath, "node_modules");
    await init();
    expect(readFileSync(gitignorePath, "utf-8")).toBe(
      "node_modules\n.k8s-adapter/*\n!.k8s-adapter/gitops/\n!.k8s-adapter/gitops.*/\n",
    );
  });

  it("handles bucket HTTP 409: fails if foreign (unreadable), skips creation if verified accessible", async () => {
    const execCapture = vi.spyOn(exec, "execCapture");
    const mock409 = (describeResult: { exitCode: number; stdout: string; stderr: string }) =>
      execCapture.mockImplementation(async (_cmd, args) => {
        if (args.includes("buckets") && args.includes("create")) {
          return { exitCode: 1, stdout: "", stderr: "HTTPError 409: name not available" };
        }
        if (args.includes("buckets") && args.includes("describe")) return describeResult;
        return OK;
      });

    mock409({ exitCode: 1, stdout: "", stderr: "not found" });
    await expect(init()).rejects.toThrow(/not visible from project/);

    mock409({ exitCode: 0, stdout: VALID.bucket, stderr: "" });
    await init();
    expect(scaffold.generateInfrastructureJson).toHaveBeenCalled();
  });

  it("warns loudly on ImagePullBackOff precursors when reader grant or project-number lookup fails", async () => {
    const execCapture = vi.spyOn(exec, "execCapture");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    execCapture.mockImplementation(async (_cmd, args) => {
      if (args.includes("projects") && args.includes("describe"))
        return { exitCode: 0, stdout: "123456789", stderr: "" };
      if (args.includes("roles/artifactregistry.reader"))
        return { exitCode: 1, stdout: "", stderr: "PERMISSION_DENIED" };
      return OK;
    });
    await init();
    const warnedGrant = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(warnedGrant).toContain("artifactregistry.reader");
    expect(warnedGrant).toContain("ImagePullBackOff");

    warnSpy.mockClear();
    execCapture.mockImplementation(async (_cmd, args) =>
      args.includes("projects") && args.includes("describe")
        ? { exitCode: 1, stdout: "", stderr: "PERMISSION_DENIED" }
        : OK,
    );
    await init();
    const warnedProj = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(warnedProj).toContain("project number");
    expect(warnedProj).toContain("ImagePullBackOff");
  });

  it("fails clearly when gcloud is missing from PATH or exits non-zero on --version", async () => {
    const execCapture = vi.spyOn(exec, "execCapture");
    execCapture.mockRejectedValueOnce(
      Object.assign(new Error("spawn gcloud ENOENT"), { code: "ENOENT" }),
    );
    await expect(init()).rejects.toThrow(
      /`gcloud` CLI not found on PATH.*Install it.*existing non-GKE Kubernetes cluster/s,
    );
    expect(execCapture).toHaveBeenCalledWith("gcloud", ["--version"], expect.any(Object));

    execCapture.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "broken python runtime" });
    await expect(init()).rejects.toThrow(
      /`gcloud --version` failed \(exit 1\): broken python runtime/,
    );
  });
});
