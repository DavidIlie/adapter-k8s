// tests/cli/parse-args.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { initRequirementsMessage, parseArgs, resolveCliReleaseName } from "../../src/cli/index.js";

const argv = (...args: string[]) => ["node", "adapter-k8s", ...args];

describe("parseArgs", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it("parses the command", () => {
    expect(parseArgs(argv("deploy")).command).toBe("deploy");
    expect(parseArgs(argv()).command).toBe("help");
  });

  it("boolean flags never consume the following argument", () => {
    // Regression: `--dry-run foo` used to store "foo" as the flag's value, and since
    // consumers check `flags["dry-run"] === true`, the stray positional silently
    // DISABLED dry-run — the dangerous direction for destroy/deploy.
    // The stray positional is now an error in its own right, so the command never runs at
    // all: neither as a dry run by luck nor for real.
    expect(() => parseArgs(argv("destroy", "--dry-run", "foo"))).toThrow(
      /Unexpected argument "foo"/,
    );
    // And a boolean flag followed by another flag still parses both.
    const { flags } = parseArgs(argv("destroy", "--dry-run", "--yes"));
    expect(flags["dry-run"]).toBe(true);
    expect(flags["yes"]).toBe(true);
  });

  it("supports the --flag=value form", () => {
    // Regression: `--project-id=x` used to register a flag literally named
    // "project-id=x" that no consumer reads.
    const { flags } = parseArgs(argv("init", "--project-id=my-proj", "--region=europe-west1"));
    expect(flags["project-id"]).toBe("my-proj");
    expect(flags["region"]).toBe("europe-west1");
    expect(flags["project-id=my-proj"]).toBeUndefined();
  });

  it("supports the --flag value form", () => {
    const { flags } = parseArgs(argv("init", "--project-id", "my-proj", "--namespace", "apps"));
    expect(flags["project-id"]).toBe("my-proj");
    expect(flags["namespace"]).toBe("apps");
  });

  it("value flags hard-error when the value is missing", () => {
    expect(() => parseArgs(argv("init", "--project-id"))).toThrow(/requires a value/);
    // A following flag must not be swallowed as the value.
    expect(() => parseArgs(argv("init", "--project-id", "--dry-run"))).toThrow(/requires a value/);
    expect(() => parseArgs(argv("init", "--host="))).toThrow(/non-empty value/);
  });

  it("recognizes every boolean flag used by the commands", () => {
    const { flags } = parseArgs(
      argv(
        "deploy",
        "--dry-run",
        "--skip-build",
        "--skip-push",
        "--skip-cleanup",
        "--yes",
        "-y",
        "--allow-no-network-policy",
        "--standard",
      ),
    );
    expect(flags["dry-run"]).toBe(true);
    expect(flags["skip-build"]).toBe(true);
    expect(flags["skip-push"]).toBe(true);
    expect(flags["skip-cleanup"]).toBe(true);
    expect(flags["yes"]).toBe(true);
    expect(flags["y"]).toBe(true);
    expect(flags["allow-no-network-policy"]).toBe(true);
    expect(flags["standard"]).toBe(true);
  });

  it("recognizes the emit flags", () => {
    const { command, flags } = parseArgs(
      argv("emit", "--first-deploy", "--secrets", "external", "--skip-push"),
    );
    expect(command).toBe("emit");
    expect(flags["first-deploy"]).toBe(true);
    expect(flags["secrets"]).toBe("external");
    expect(flags["skip-push"]).toBe(true);
  });

  it("parses --previous-build and the deploy --render-only alias", () => {
    const { command, flags } = parseArgs(
      argv("deploy", "--render-only", "--previous-build=abc123"),
    );
    expect(command).toBe("deploy");
    expect(flags["render-only"]).toBe(true);
    expect(flags["previous-build"]).toBe("abc123");
    // Value flag discipline: a missing value is a hard error, never a silent boolean —
    // a --previous-build that parsed as `true` would defeat the N20 fail-closed pinning.
    expect(() => parseArgs(argv("emit", "--previous-build"))).toThrow(/requires a value/);
  });

  it("parses --previous-bundle as a value flag (split app/cluster repos — gap #7)", () => {
    const { flags } = parseArgs(
      argv("emit", "--previous-bundle", "../cluster-repo/apps/myapp/.k8s-adapter/gitops"),
    );
    expect(flags["previous-bundle"]).toBe("../cluster-repo/apps/myapp/.k8s-adapter/gitops");
    // Same value-flag discipline: a bare flag is a hard error, never a silent boolean.
    expect(() => parseArgs(argv("emit", "--previous-bundle"))).toThrow(/requires a value/);
  });

  it("parses --cutover and --cutover-image (GitOps PR2)", () => {
    const { flags } = parseArgs(
      argv(
        "emit",
        "--cutover",
        "job",
        "--cutover-image",
        `ghcr.io/next-community/adapter-k8s-cutover@sha256:${"c".repeat(64)}`,
      ),
    );
    expect(flags["cutover"]).toBe("job");
    expect(flags["cutover-image"]).toBe(
      `ghcr.io/next-community/adapter-k8s-cutover@sha256:${"c".repeat(64)}`,
    );
    expect(() => parseArgs(argv("emit", "--cutover-image"))).toThrow(/requires a value/);
  });

  it("parses repeatable --sops-age-recipient in both space and equals forms", () => {
    const r1 = "age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
    const r2 = "age1pppppppppppppppppppppppppppppppppppppppppppppppppppppppppp";
    const { flags } = parseArgs(
      argv("emit", "--secrets", "sops", "--sops-age-recipient", r1, `--sops-age-recipient=${r2}`),
    );
    expect(flags["sops-age-recipient"]).toEqual([r1, r2]);
    expect(() => parseArgs(argv("emit", "--sops-age-recipient"))).toThrow(/requires a value/);
    expect(() => parseArgs(argv("emit", "--sops-age-recipient="))).toThrow(/non-empty value/);
  });

  it("boolean flags refuse an inline value instead of guessing what it meant", () => {
    // `--yes=false` used to warn and then SET the flag: the opposite of what was typed, on
    // the flag that confirms an unpinned kubectl context. `--dry-run=false` stayed a dry run
    // by the same accident. Neither is a decision the parser should make.
    expect(() => parseArgs(argv("deploy", "--yes=false"))).toThrow(
      /Flag --yes is a boolean and takes no value \(got "=false"\)\..*Nothing was run/,
    );
    expect(() => parseArgs(argv("destroy", "--dry-run=false"))).toThrow(
      /Flag --dry-run is a boolean and takes no value/,
    );
    expect(() => parseArgs(argv("destroy", "--dry-run=true"))).toThrow(/takes no value/);
    expect(() => parseArgs(argv("destroy", "--dry-run="))).toThrow(/takes no value/);
    expect(parseArgs(argv("destroy", "--dry-run")).flags["dry-run"]).toBe(true);
  });

  it("refuses an unknown flag instead of warning and running the command", () => {
    // `deploy --dryrun` used to print one warning line and then run a REAL deploy; with
    // destroy it was a real teardown. A mistyped safety flag must stop everything.
    expect(() => parseArgs(argv("deploy", "--dryrun"))).toThrow(
      /Unknown flag --dryrun\. Did you mean --dry-run\? Nothing was run/,
    );
    expect(() => parseArgs(argv("destroy", "--dry_run"))).toThrow(/Did you mean --dry-run\?/);
    expect(() => parseArgs(argv("deploy", "--skip-cleaup"))).toThrow(
      /Did you mean --skip-cleanup\?/,
    );
    expect(() => parseArgs(argv("emit", "--previous-biuld=abc"))).toThrow(
      /Unknown flag --previous-biuld\. Did you mean --previous-build\?/,
    );
    // Nothing close: no guess is better than a wrong one.
    const far = (() => {
      try {
        parseArgs(argv("deploy", "--frobnicate"));
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    })();
    expect(far).toMatch(/Unknown flag --frobnicate\. Nothing was run/);
    expect(far).not.toContain("Did you mean");
  });

  it("refuses unknown short flags and stray positional arguments", () => {
    expect(() => parseArgs(argv("destroy", "-z"))).toThrow(/Unknown flag -z\. Nothing was run/);
    // `--dry-run false` reads as "dry run off" to the person typing it. The flag is boolean,
    // so the value was dropped with a warning and the command ran for real... as a dry run,
    // by luck. The stray value is now an error either way.
    expect(() => parseArgs(argv("destroy", "--dry-run", "false"))).toThrow(
      /Unexpected argument "false": commands take flags only/,
    );
    expect(() => parseArgs(argv("deploy", "production"))).toThrow(/Unexpected argument/);
  });

  it("still lets `help <command>` through", () => {
    expect(parseArgs(argv("help", "deploy")).command).toBe("help");
    expect(parseArgs(argv("deploy", "--help")).command).toBe("help");
  });

  it("value flags accept values that follow the = sign even when they start with -", () => {
    const { flags } = parseArgs(argv("emulate", "--port=9090"));
    expect(flags["port"]).toBe("9090");
  });

  it("--help / -h route to the help command instead of running the real command", () => {
    // Regression: --help/-h were recognized boolean flags that no command consumed, so
    // `adapter-k8s deploy --help` dispatched a REAL deploy.
    expect(parseArgs(argv("deploy", "--help")).command).toBe("help");
    expect(parseArgs(argv("destroy", "-h")).command).toBe("help");
    expect(parseArgs(argv("--help")).command).toBe("--help"); // main() maps this case itself
  });

  it("--port is range-validated at the boundary", () => {
    // Regression: parseInt("abc", 10) is NaN and used to flow into emulate's Envoy
    // listener config with no error at all.
    expect(() => parseArgs(argv("emulate", "--port", "abc"))).toThrow(
      /integer between 1 and 65535/,
    );
    expect(() => parseArgs(argv("emulate", "--port=0"))).toThrow(/between 1 and 65535/);
    expect(() => parseArgs(argv("emulate", "--port=70000"))).toThrow(/between 1 and 65535/);
    expect(parseArgs(argv("emulate", "--port", "8080")).flags["port"]).toBe("8080");
  });
});

describe("resolveCliReleaseName", () => {
  it("prefers the verified composition plan over stale infrastructure", () => {
    expect(
      resolveCliReleaseName({
        composition: "portable-release",
        infrastructure: "legacy-release",
        directoryDefault: "checkout-name",
      }),
    ).toBe("portable-release");
  });

  it("keeps an explicit operator selection authoritative", () => {
    expect(
      resolveCliReleaseName({
        explicit: "selected-release",
        composition: "built-release",
        infrastructure: "legacy-release",
        directoryDefault: "checkout-name",
      }),
    ).toBe("selected-release");
  });
});

describe("initRequirementsMessage", () => {
  it("tells someone with an existing cluster that they do not need init, and what to do", () => {
    // `init` is the GKE provisioning command, but the quick start is an existing cluster. The
    // old message ("--project-id and --host are required") read as a forgotten flag to exactly
    // the people who should not be running init at all.
    const message = initRequirementsMessage().join("\n");
    expect(message).toContain("provisions Google Cloud infrastructure");
    expect(message).toContain("--project-id my-project --host app.example.com");
    expect(message).toContain("You do not need `init`");
    expect(message).toContain("kubernetesCluster()");
    expect(message).toContain(".k8s-adapter/infrastructure.json");
    expect(message).toContain('"containerRegistry"');
    expect(message).toContain("deploy --dry-run");
    // The example it prints must be the documented minimum, as valid JSON.
    const example = initRequirementsMessage().find((line) => line.trim().startsWith("{"))!;
    expect(Object.keys(JSON.parse(example))).toEqual([
      "containerRegistry",
      "releaseName",
      "namespace",
    ]);
  });
});

describe("parseArgs --rollback-to", () => {
  it("parses --rollback-to as a value flag and rejects missing values", () => {
    const parsed = parseArgs([
      "node",
      "cli",
      "emit",
      "--rollback-to",
      "build1abc",
      "--previous-bundle",
      "../cluster/bundle",
    ]);
    expect(parsed.command).toBe("emit");
    expect(parsed.flags["rollback-to"]).toBe("build1abc");
    expect(parsed.flags["previous-bundle"]).toBe("../cluster/bundle");

    expect(() => parseArgs(["node", "cli", "emit", "--rollback-to"])).toThrow(
      /Flag --rollback-to requires a value/,
    );

    const withOverride = parseArgs([
      "node",
      "cli",
      "emit",
      "--rollback-to",
      "build1abc",
      "--allow-unverified-cutover-image",
    ]);
    expect(withOverride.flags["allow-unverified-cutover-image"]).toBe(true);
  });
});
