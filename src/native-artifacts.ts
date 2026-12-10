import { open, opendir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { runBounded } from "./pool-image-layout.js";
import {
  SUPPORTED_TARGET_PLATFORMS,
  targetArchitecture,
  type TargetPlatform,
} from "./target-platform.js";

type NativeFormat = "ELF" | "Mach-O" | "PE" | "unknown native addon";

export interface ForeignNativeArtifact {
  file: string;
  format: NativeFormat;
  architecture?: string;
  compatibility?: string;
}

const NATIVE_SUFFIX_RE = /(?:\.node|\.dylib|\.dll|\.exe|\.so(?:\.[0-9]+)*)$/i;
const PRISMA_ENGINE_RE =
  /(?:^|\/)(?:lib)?(?:query|schema|migration|introspection)[-_]engine(?:[-_.]|$)|(?:^|\/)prisma-fmt(?:[-_.]|$)/i;
const PRISMA_MUSL_ENGINE_RE =
  /(?:^|\/)(?:(?:lib)?(?:query|schema|migration|introspection)[-_]engine|prisma-fmt)[-_.]linux-musl(?:[-_.]|$)/i;
const SHARP_PLATFORM_PACKAGE_RE = /^sharp(?:-libvips)?-/;

export interface PrunedSharpPackages {
  packages: number;
  files: number;
  bytes: number;
}

async function directoryFileUsage(root: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const entries = await opendir(root);
  for await (const entry of entries) {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = await directoryFileUsage(absolute);
      files += nested.files;
      bytes += nested.bytes;
    } else if (entry.isFile()) {
      files++;
      bytes += (await stat(absolute)).size;
    }
  }
  return { files, bytes };
}

/** Remove Sharp optional packages that cannot execute in the selected Linux image. */
export async function pruneForeignSharpPackages(
  contextRoot: string,
  targetPlatform: TargetPlatform,
): Promise<PrunedSharpPackages> {
  const suffix = targetPlatform === "linux/arm64" ? "linux-arm64" : "linux-x64";
  const keep = new Set([`sharp-${suffix}`, `sharp-libvips-${suffix}`]);
  const result: PrunedSharpPackages = { packages: 0, files: 0, bytes: 0 };

  const walk = async (directory: string): Promise<void> => {
    const entries = await opendir(directory);
    for await (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const absolute = path.join(directory, entry.name);
      if (path.basename(directory) === "node_modules" && entry.name === "@img") {
        const packages = await opendir(absolute);
        for await (const packageEntry of packages) {
          const packageDir = path.join(absolute, packageEntry.name);
          if (
            (packageEntry.isDirectory() || packageEntry.isSymbolicLink()) &&
            SHARP_PLATFORM_PACKAGE_RE.test(packageEntry.name) &&
            !keep.has(packageEntry.name)
          ) {
            if (packageEntry.isDirectory()) {
              const usage = await directoryFileUsage(packageDir);
              result.files += usage.files;
              result.bytes += usage.bytes;
            }
            result.packages++;
            await rm(packageDir, { recursive: true, force: true });
          } else if (packageEntry.isDirectory()) {
            await walk(packageDir);
          }
        }
      } else {
        await walk(absolute);
      }
    }
  };

  await walk(contextRoot);
  return result;
}

// Sharp is the one native dependency this adapter retargets deliberately: staging selects the
// requested @img pair, and the emitted Dockerfile installs that pair inside the target image
// when the build host did not have it. A shared-image context can still carry the host's unused
// @img optional package; Sharp's runtime loader selects by process.platform/process.arch.
function isManagedSharpArtifact(relativePath: string): boolean {
  return /(?:^|\/)node_modules\/@img\/(?:sharp|sharp-libvips)-[^/]+\//.test(relativePath);
}

function elfArchitecture(header: Buffer): string | undefined {
  if (header.length < 20 || !header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    return undefined;
  }
  const littleEndian = header[5] === 1;
  const machine = littleEndian ? header.readUInt16LE(18) : header.readUInt16BE(18);
  if (machine === 0x3e) return "amd64";
  if (machine === 0xb7) return "arm64";
  return `ELF machine 0x${machine.toString(16)}`;
}

function isMachO(header: Buffer): boolean {
  if (header.length < 4) return false;
  const magic = header.readUInt32BE(0);
  if (magic === 0xcafebabe) {
    // 0xCAFEBABE is ALSO the Java class-file magic. Disambiguate the way `file` does: the
    // next 32-bit word is nfat_arch for a fat Mach-O (a handful at most) but
    // (minor_version << 16 | major_version) for a class file — major_version is ≥ 45 for
    // every Java release, and any nonzero minor pushes the word far higher. Without this, an
    // executable-bit .class file in a staged dependency aborted an otherwise valid build as
    // a "foreign Mach-O". Too short to read the word: stay fail-closed as Mach-O.
    if (header.length >= 8 && header.readUInt32BE(4) > 30) return false;
    return true;
  }
  return (
    magic === 0xfeedface ||
    magic === 0xcefaedfe ||
    magic === 0xfeedfacf ||
    magic === 0xcffaedfe ||
    magic === 0xbebafeca ||
    magic === 0xcafebabf ||
    magic === 0xbfbafeca
  );
}

function namedNativeCandidate(relativePath: string): boolean {
  return NATIVE_SUFFIX_RE.test(relativePath) || PRISMA_ENGINE_RE.test(relativePath);
}

async function inspectCandidate(
  absolutePath: string,
  relativePath: string,
  targetPlatform: TargetPlatform,
): Promise<ForeignNativeArtifact | null> {
  const handle = await open(absolutePath, "r");
  const header = Buffer.alloc(64);
  try {
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const bytes = header.subarray(0, bytesRead);
    const elf = elfArchitecture(bytes);
    if (elf !== undefined) {
      // The emitted runtime is Debian slim (glibc). Prisma encodes its libc target in engine
      // filenames, which is stronger evidence than the ELF machine alone: an arm64 musl
      // engine is still unusable in an arm64 glibc image. Other native addons do not expose a
      // reliable libc marker, so the broader audit remains architecture-only.
      if (PRISMA_MUSL_ENGINE_RE.test(relativePath)) {
        return {
          file: relativePath,
          format: "ELF",
          architecture: elf,
          compatibility: "Prisma linux-musl engine cannot run in the Debian glibc image",
        };
      }
      return elf === targetArchitecture(targetPlatform)
        ? null
        : { file: relativePath, format: "ELF", architecture: elf };
    }
    if (isMachO(bytes)) return { file: relativePath, format: "Mach-O" };
    if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
      return { file: relativePath, format: "PE" };
    }
    // A .node file is necessarily a native shared library. An unrecognized header is not safe
    // to wave through: it could be another platform/format the detector does not understand.
    if (/\.node$/i.test(relativePath)) {
      return { file: relativePath, format: "unknown native addon" };
    }
    return null;
  } finally {
    await handle.close();
  }
}

const MAX_CONCURRENT_INSPECTIONS = 64;

export async function findForeignNativeArtifacts(
  contextRoot: string,
  targetPlatform: TargetPlatform,
): Promise<ForeignNativeArtifact[]> {
  // Enumerate serially — directory metadata is cheap and open directory handles are finite —
  // then stat/inspect concurrently: each file is independent, and one awaited syscall at a
  // time made this walk the scan's critical path on multi-pool traced contexts (hundreds of
  // thousands of files per context). Same worker shape as factorSharedPoolFiles' hashing.
  const files: Array<{ absolute: string; relative: string }> = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await opendir(dir);
    for await (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(contextRoot, absolute).split(path.sep).join("/");
      if (isManagedSharpArtifact(relative)) continue;
      files.push({ absolute, relative });
    }
  };
  await walk(contextRoot);

  const problems: ForeignNativeArtifact[] = [];
  await runBounded(files, MAX_CONCURRENT_INSPECTIONS, async ({ absolute, relative }) => {
    // Named native libraries go straight to header inspection. Other files need a mode
    // lookup so extensionless executables are not missed.
    if (!namedNativeCandidate(relative)) {
      const info = await stat(absolute);
      if ((info.mode & 0o111) === 0) return;
    }
    const problem = await inspectCandidate(absolute, relative, targetPlatform);
    if (problem) problems.push(problem);
  });
  // The sort was always part of the contract; under concurrency it is what keeps the report
  // deterministic (push order now depends on scheduling).
  return problems.sort((left, right) => left.file.localeCompare(right.file));
}

export async function assertStagedNativeArtifactsTargetPlatform(
  contextRoots: string[],
  targetPlatform: TargetPlatform,
): Promise<void> {
  const failures: Array<ForeignNativeArtifact & { context: string }> = [];
  for (const context of contextRoots) {
    for (const artifact of await findForeignNativeArtifacts(context, targetPlatform)) {
      failures.push({ ...artifact, context });
    }
  }
  if (failures.length === 0) return;

  const shown = failures.slice(0, 20);
  const details = shown
    .map(
      ({ context, file, format, architecture, compatibility }) =>
        `  - ${path.join(context, file)} (${format}${architecture ? `, ${architecture}` : ""}` +
        `${compatibility ? `, ${compatibility}` : ""})`,
    )
    .join("\n");
  const remaining = failures.length - shown.length;
  throw new Error(
    `[adapter-k8s] Staged runtime artifacts do not match ${targetPlatform}:\n${details}` +
      (remaining > 0 ? `\n  - …and ${remaining} more` : "") +
      `\nThe adapter can retarget Sharp, but it cannot safely rewrite arbitrary native addons ` +
      `or Prisma engines after next build. Build/install dependencies under ${targetPlatform} ` +
      `or configure the dependency to emit that target, then rebuild. Refusing to publish an ` +
      `image that would fail only after scheduling.`,
  );
}

type GoExecutableProblem =
  | { kind: "missing" }
  | { kind: "format"; format: "Mach-O" | "PE" | "unrecognized" }
  | { kind: "architecture"; architecture: string }
  | { kind: "os"; osAbi: number }
  | { kind: "dynamic"; interpreter: string }
  | { kind: "malformed"; reason: string };

const ET_EXEC = 2;
const ET_DYN = 3;
const PT_INTERP = 3;
const MAX_PROGRAM_HEADERS = 128;
const MAX_INTERPRETER_BYTES = 256;

/**
 * Inspect an ELF64 little-endian executable's program headers and reject either a dynamically
 * linked binary (`PT_INTERP`) or a malformed/uninspectable header layout (fail closed).
 * Every read is bounded: the header fields come from the file under inspection and must not
 * drive an unbounded allocation.
 */
async function inspectElf64ProgramHeaders(
  handle: Awaited<ReturnType<typeof open>>,
  header: Buffer,
): Promise<GoExecutableProblem | null> {
  if (header.length < 64) {
    return { kind: "malformed", reason: "truncated ELF64 header" };
  }
  if (header[4] !== 2) {
    return { kind: "malformed", reason: `unsupported ELF class ${header[4]} (expected 64-bit)` };
  }
  if (header[5] !== 1) {
    return {
      kind: "malformed",
      reason: `unsupported ELF byte order ${header[5]} (expected little-endian)`,
    };
  }
  const elfType = header.readUInt16LE(16);
  if (elfType !== ET_EXEC && elfType !== ET_DYN) {
    return {
      kind: "malformed",
      reason: `ELF e_type ${elfType} is not an executable (expected ET_EXEC or ET_DYN)`,
    };
  }
  const programHeaderOffset = Number(header.readBigUInt64LE(32));
  const entrySize = header.readUInt16LE(54);
  const count = header.readUInt16LE(56);
  if (!Number.isSafeInteger(programHeaderOffset) || programHeaderOffset < 64) {
    return { kind: "malformed", reason: "invalid ELF program header offset" };
  }
  if (entrySize < 56) {
    return { kind: "malformed", reason: `invalid ELF64 program header entry size ${entrySize}` };
  }
  if (count === 0) {
    return { kind: "malformed", reason: "ELF binary has no program headers" };
  }
  if (count > MAX_PROGRAM_HEADERS) {
    return {
      kind: "malformed",
      reason: `ELF program header count ${count} exceeds inspection limit ${MAX_PROGRAM_HEADERS}`,
    };
  }
  const table = Buffer.alloc(entrySize * count);
  const { bytesRead } = await handle.read(table, 0, table.length, programHeaderOffset);
  if (bytesRead < table.length) {
    return { kind: "malformed", reason: "truncated ELF program header table" };
  }
  for (let offset = 0; offset < table.length; offset += entrySize) {
    if (table.readUInt32LE(offset) !== PT_INTERP) continue;
    const fileOffset = Number(table.readBigUInt64LE(offset + 8));
    const fileSize = Number(table.readBigUInt64LE(offset + 32));
    if (!Number.isSafeInteger(fileOffset) || !(fileSize > 0)) {
      return { kind: "dynamic", interpreter: "" };
    }
    const raw = Buffer.alloc(Math.min(fileSize, MAX_INTERPRETER_BYTES));
    const read = await handle.read(raw, 0, raw.length, fileOffset);
    const text = raw.subarray(0, read.bytesRead);
    const end = text.indexOf(0);
    return {
      kind: "dynamic",
      interpreter: text.subarray(0, end === -1 ? text.length : end).toString("latin1"),
    };
  }
  return null;
}

async function inspectGoExecutable(
  executablePath: string,
  targetPlatform: TargetPlatform,
): Promise<GoExecutableProblem | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(executablePath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw error;
  }
  try {
    const buffer = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const header = buffer.subarray(0, bytesRead);
    const architecture = elfArchitecture(header);
    if (architecture === undefined) {
      if (isMachO(header)) return { kind: "format", format: "Mach-O" };
      if (header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a) {
        return { kind: "format", format: "PE" };
      }
      return { kind: "format", format: "unrecognized" };
    }
    if (architecture !== targetArchitecture(targetPlatform)) {
      return { kind: "architecture", architecture };
    }
    // EI_OSABI: Go's linker writes 0 (System V) for Linux and a specific value for the BSDs
    // and Solaris, whose binaries share the ELF machine type but cannot run on a Linux kernel.
    // 3 is the explicit GNU/Linux marker some toolchains use.
    const osAbi = header[7] ?? 0;
    if (osAbi !== 0 && osAbi !== 3) return { kind: "os", osAbi };
    // A statically linked (CGO_ENABLED=0) binary has no PT_INTERP and runs on every Linux image,
    // including Go-only distroless static images (which carry no libc at all). Next.js builds
    // CGO_ENABLED=0 static Go executables by default; reject any dynamically linked binary
    // (glibc or musl) or malformed ELF layout up front before staging.
    return await inspectElf64ProgramHeaders(handle, header);
  } finally {
    await handle.close();
  }
}

/**
 * Check a `route.go` or `proxy.go` executable against the image platform BEFORE anything is staged.
 *
 * Next.js 16.5.1 compiles Go executables for the machine running `next build` and nothing else: it
 * invokes the toolchain with `GOOS`/`GOARCH` pinned to the host's (`GOOS=GOHOSTOS`), so
 * `GOOS=linux next build` on macOS still emits a Mach-O binary. The generic staged-artifact audit
 * would catch that binary too, but only after every context was staged and with advice about
 * native addons and Prisma engines. A Go executable has exactly one remedy, so name it.
 */
export async function assertGoRoutesExecutableTargetPlatform(
  executablePath: string,
  targetPlatform: TargetPlatform,
  kind: "route" | "proxy" = "route",
): Promise<void> {
  const problem = await inspectGoExecutable(executablePath, targetPlatform);
  if (!problem) return;
  const architecture = targetArchitecture(targetPlatform);
  const label = kind === "proxy" ? "Go proxy executable" : "Go route executable";
  const handlerDesc = kind === "proxy" ? "proxy.go middleware" : "route.go handlers";
  const imageDesc =
    kind === "proxy"
      ? `${targetPlatform} routing-service/pool image`
      : `${targetPlatform} pool image`;
  const found =
    problem.kind === "missing"
      ? "the file does not exist"
      : problem.kind === "format"
        ? problem.format === "unrecognized"
          ? "it is not an ELF executable"
          : `it is a ${problem.format} executable (${problem.format === "Mach-O" ? "macOS" : "Windows"})`
        : problem.kind === "architecture"
          ? `it is a Linux ELF executable for ${problem.architecture}`
          : problem.kind === "os"
            ? `it is an ELF executable for a non-Linux operating system (EI_OSABI ${problem.osAbi})`
            : problem.kind === "malformed"
              ? `it is not a valid static Linux ELF64 executable (${problem.reason})`
              : problem.interpreter
                ? `it is dynamically linked (${problem.interpreter}); Go-only distroless static images carry no libc`
                : `it is dynamically linked (PT_INTERP present); Go-only distroless static images carry no libc`;
  const remedy =
    problem.kind === "dynamic"
      ? `Rebuild with CGO_ENABLED=0 so the Go executable is statically linked (Next.js builds static Go binaries by default) on a Linux ${architecture} host or container.`
      : problem.kind === "malformed"
        ? `Re-run \`next build\` on a Linux ${architecture} host or container to produce a clean static ELF64 Go binary.`
        : `Next.js 16.5.1 does not cross-compile Go executables: it always builds them for the ` +
          `machine running \`next build\` (GOOS=GOHOSTOS, GOARCH=GOHOSTARCH), and setting GOOS or ` +
          `GOARCH yourself does not change that. Run \`next build\` on a Linux ${architecture} ` +
          `host or container (for example \`docker run --platform ${targetPlatform}\`)` +
          // Only an ELF of the other supported architecture can be made right by retargeting.
          (problem.kind === "architecture" &&
          (SUPPORTED_TARGET_PLATFORMS as readonly string[]).includes(
            `linux/${problem.architecture}`,
          )
            ? `, or set ADAPTER_K8S_TARGET_PLATFORM=linux/${problem.architecture} to deploy to ` +
              `nodes of the architecture you built on.`
            : `.`);
  throw new Error(
    `[adapter-k8s] The ${label} ${executablePath} cannot run in the ` +
      `${imageDesc}: ${found}. ${remedy} Refusing to publish an image whose ` +
      `${handlerDesc} would fail only after scheduling.`,
  );
}
