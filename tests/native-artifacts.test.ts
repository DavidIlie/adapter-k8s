import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertGoRoutesExecutableTargetPlatform,
  assertStagedNativeArtifactsTargetPlatform,
  findForeignNativeArtifacts,
  pruneForeignSharpPackages,
} from "../src/native-artifacts.js";

import { buildGoRouteFixture, goToolchainAvailable } from "./helpers/go-route-fixture.js";

const roots: string[] = [];

function context(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "adapter-native-artifacts-"));
  roots.push(root);
  return root;
}

function write(root: string, relative: string, bytes: Buffer, mode = 0o644): void {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes, { mode });
}

function elf(machine: 0x3e | 0xb7): Buffer {
  const header = Buffer.alloc(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]); // ELF64, little endian, version 1
  header.writeUInt16LE(2, 16); // ET_EXEC
  header.writeUInt16LE(machine, 18);
  header.writeBigUInt64LE(64n, 32); // e_phoff
  header.writeUInt16LE(56, 54); // e_phentsize
  header.writeUInt16LE(1, 56); // e_phnum
  const load = Buffer.alloc(56);
  load.writeUInt32LE(1, 0); // PT_LOAD
  return Buffer.concat([header, load]);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("staged native artifact target contract", () => {
  it("accepts matching linux native addons for amd64 and arm64", async () => {
    const amd = context();
    const arm = context();
    write(amd, "node_modules/better-sqlite3/build/Release/better_sqlite3.node", elf(0x3e));
    write(arm, "node_modules/bcrypt/lib/binding/napi-v3/bcrypt_lib.node", elf(0xb7));

    await expect(findForeignNativeArtifacts(amd, "linux/amd64")).resolves.toEqual([]);
    await expect(findForeignNativeArtifacts(arm, "linux/arm64")).resolves.toEqual([]);
  });

  it("rejects an x64 native addon staged for an arm64 image", async () => {
    const root = context();
    write(root, "node_modules/canvas/build/Release/canvas.node", elf(0x3e));

    await expect(assertStagedNativeArtifactsTargetPlatform([root], "linux/arm64")).rejects.toThrow(
      /canvas\.node \(ELF, amd64\)/,
    );
  });

  it("rejects a host Prisma engine even when it has no native-library suffix", async () => {
    const root = context();
    write(root, "node_modules/.prisma/client/query-engine-linux-amd64", elf(0x3e), 0o755);

    await expect(assertStagedNativeArtifactsTargetPlatform([root], "linux/arm64")).rejects.toThrow(
      /query-engine-linux-amd64 \(ELF, amd64\)/,
    );
  });

  it("rejects a same-architecture Prisma musl engine for the Debian glibc image", async () => {
    const root = context();
    write(
      root,
      "node_modules/.prisma/client/libquery_engine-linux-musl-openssl-3.0.x.so.node",
      elf(0x3e),
    );

    await expect(assertStagedNativeArtifactsTargetPlatform([root], "linux/amd64")).rejects.toThrow(
      /linux-musl.*cannot run in the Debian glibc image/,
    );
  });

  it("rejects a Prisma formatter built for musl", async () => {
    const root = context();
    write(root, "node_modules/prisma/prisma-fmt-linux-musl", elf(0x3e), 0o755);

    await expect(assertStagedNativeArtifactsTargetPlatform([root], "linux/amd64")).rejects.toThrow(
      /prisma-fmt-linux-musl.*cannot run in the Debian glibc image/,
    );
  });

  it("accepts matching Prisma glibc and Debian engine targets", async () => {
    const arm = context();
    const amd = context();
    write(
      arm,
      "node_modules/.prisma/client/libquery_engine-linux-arm64-openssl-3.0.x.so.node",
      elf(0xb7),
    );
    write(
      amd,
      "node_modules/.prisma/client/libquery_engine-debian-openssl-3.0.x.so.node",
      elf(0x3e),
    );

    await expect(findForeignNativeArtifacts(arm, "linux/arm64")).resolves.toEqual([]);
    await expect(findForeignNativeArtifacts(amd, "linux/amd64")).resolves.toEqual([]);
  });

  it("rejects Mach-O and PE artifacts for every Linux target", async () => {
    const root = context();
    write(
      root,
      "node_modules/bcrypt/prebuilds/darwin-arm64/bcrypt.node",
      Buffer.from("cffaedfe", "hex"),
    );
    write(root, "node_modules/tool/bin/helper.exe", Buffer.from("4d5a9000", "hex"), 0o755);

    const failures = await findForeignNativeArtifacts(root, "linux/arm64");
    expect(failures).toEqual([
      expect.objectContaining({ format: "Mach-O" }),
      expect.objectContaining({ format: "PE" }),
    ]);
  });

  it("distinguishes a Java class file from a fat Mach-O sharing the CAFEBABE magic", async () => {
    const root = context();
    // Java 17 class file: magic, minor 0, major 61 — the second word (0x0000003d) is far
    // above any real fat-header nfat_arch. Executable bit set, the exact shape that used to
    // abort the build as a foreign "Mach-O".
    write(
      root,
      "node_modules/some-tool/Runner.class",
      Buffer.from("cafebabe0000003d", "hex"),
      0o755,
    );
    // A REAL fat Mach-O (nfat_arch = 2) must still be rejected.
    write(
      root,
      "node_modules/bcrypt/prebuilds/darwin-universal/bcrypt.node",
      Buffer.from("cafebabe00000002", "hex"),
    );

    const failures = await findForeignNativeArtifacts(root, "linux/amd64");
    expect(failures).toEqual([expect.objectContaining({ format: "Mach-O" })]);
    expect(failures[0]!.file).toContain("bcrypt");
  });

  it("fails closed on an unrecognized .node binary", async () => {
    const root = context();
    write(root, "node_modules/addon/build/Release/addon.node", Buffer.from("not a library"));

    await expect(assertStagedNativeArtifactsTargetPlatform([root], "linux/amd64")).rejects.toThrow(
      /unknown native addon/,
    );
  });

  it("leaves host Sharp optional packages to Sharp's explicit target installer", async () => {
    const root = context();
    write(
      root,
      "node_modules/@img/sharp-darwin-arm64/lib/sharp.node",
      Buffer.from("cffaedfe", "hex"),
    );
    write(
      root,
      "node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips.dylib",
      Buffer.from("cffaedfe", "hex"),
    );

    await expect(findForeignNativeArtifacts(root, "linux/amd64")).resolves.toEqual([]);
  });
});

describe("Sharp image-context pruning", () => {
  it("removes host and foreign optional packages while retaining the target pair and colour", async () => {
    const root = context();
    write(root, "node_modules/@img/sharp-darwin-arm64/lib/sharp.node", Buffer.alloc(11));
    write(root, "node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips.dylib", Buffer.alloc(13));
    write(root, "node_modules/@img/sharp-linux-x64/lib/sharp.node", Buffer.alloc(17));
    write(root, "node_modules/@img/sharp-libvips-linux-x64/lib/libvips.so", Buffer.alloc(19));
    write(root, "node_modules/@img/colour/index.js", Buffer.alloc(23));
    write(
      root,
      "node_modules/wrapper/node_modules/@img/sharp-linux-arm64/lib/sharp.node",
      Buffer.alloc(29),
    );

    await expect(pruneForeignSharpPackages(root, "linux/amd64")).resolves.toEqual({
      packages: 3,
      files: 3,
      bytes: 53,
    });
    expect(existsSync(path.join(root, "node_modules/@img/sharp-darwin-arm64"))).toBe(false);
    expect(existsSync(path.join(root, "node_modules/@img/sharp-libvips-darwin-arm64"))).toBe(false);
    expect(
      existsSync(path.join(root, "node_modules/wrapper/node_modules/@img/sharp-linux-arm64")),
    ).toBe(false);
    expect(existsSync(path.join(root, "node_modules/@img/sharp-linux-x64"))).toBe(true);
    expect(existsSync(path.join(root, "node_modules/@img/sharp-libvips-linux-x64"))).toBe(true);
    expect(existsSync(path.join(root, "node_modules/@img/colour"))).toBe(true);
  });

  it("retains the arm64 pair for an arm64 image", async () => {
    const root = context();
    write(root, "node_modules/@img/sharp-linux-arm64/lib/sharp.node", Buffer.alloc(7));
    write(root, "node_modules/@img/sharp-libvips-linux-arm64/lib/libvips.so", Buffer.alloc(9));

    await expect(pruneForeignSharpPackages(root, "linux/arm64")).resolves.toEqual({
      packages: 0,
      files: 0,
      bytes: 0,
    });
  });
});

describe("Go route executable target contract", () => {
  function executable(bytes: Buffer): string {
    const root = context();
    write(root, "go-routes-abc", bytes, 0o755);
    return path.join(root, "go-routes-abc");
  }

  /** ELF64 LE with one PT_INTERP program header naming `interpreter`. */
  function dynamicElf(machine: 0x3e | 0xb7, interpreter: string): Buffer {
    const header = Buffer.alloc(64);
    header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]); // ELF64, little endian, version 1
    header.writeUInt16LE(2, 16); // ET_EXEC
    header.writeUInt16LE(machine, 18);
    header.writeBigUInt64LE(64n, 32); // e_phoff
    header.writeUInt16LE(56, 54); // e_phentsize
    header.writeUInt16LE(2, 56); // e_phnum
    const load = Buffer.alloc(56);
    load.writeUInt32LE(1, 0); // PT_LOAD
    const interp = Buffer.alloc(56);
    const name = Buffer.from(`${interpreter}\0`, "latin1");
    interp.writeUInt32LE(3, 0); // PT_INTERP
    interp.writeBigUInt64LE(BigInt(64 + 56 * 2), 8); // p_offset
    interp.writeBigUInt64LE(BigInt(name.length), 32); // p_filesz
    return Buffer.concat([header, load, interp, name]);
  }

  it("accepts a static Linux ELF of the target architecture", async () => {
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(elf(0x3e)), "linux/amd64"),
    ).resolves.toBeUndefined();
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(elf(0xb7)), "linux/arm64"),
    ).resolves.toBeUndefined();
  });

  it("rejects a dynamically linked glibc Linux ELF (distroless static carries no libc)", async () => {
    await expect(
      assertGoRoutesExecutableTargetPlatform(
        executable(dynamicElf(0x3e, "/lib64/ld-linux-x86-64.so.2")),
        "linux/amd64",
      ),
    ).rejects.toThrow(/dynamically linked \(\/lib64\/ld-linux-x86-64\.so\.2\).*CGO_ENABLED=0/s);
  });

  it("labels proxy.go errors clearly when kind is 'proxy'", async () => {
    const file = executable(Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]));
    await expect(
      assertGoRoutesExecutableTargetPlatform(file, "linux/amd64", "proxy"),
    ).rejects.toThrow(
      /Go proxy executable .* cannot run in the linux\/amd64 routing-service\/pool image: it is a Mach-O executable.*proxy\.go middleware/s,
    );
  });

  it("rejects a Mach-O executable and explains that Next.js does not cross-compile", async () => {
    const file = executable(Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]));
    const error = await assertGoRoutesExecutableTargetPlatform(file, "linux/amd64").then(
      () => undefined,
      (e: Error) => e,
    );
    expect(error?.message).toContain(`The Go route executable ${file} cannot run`);
    expect(error?.message).toMatch(/it is a Mach-O executable \(macOS\)/);
    expect(error?.message).toMatch(
      /Next\.js 16\.5\.1 does not cross-compile Go executables.*GOOS=GOHOSTOS.*Run `next build` on a Linux amd64 host or container/s,
    );
    // Retargeting cannot make a macOS binary deployable, so it is not offered.
    expect(error?.message).not.toMatch(/ADAPTER_K8S_TARGET_PLATFORM/);
  });

  it("rejects a PE executable", async () => {
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(Buffer.from("MZ\x90\x00")), "linux/arm64"),
    ).rejects.toThrow(/it is a PE executable \(Windows\).*Linux arm64 host or container/s);
  });

  it("rejects an ELF of the other architecture and offers the matching target platform", async () => {
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(elf(0xb7)), "linux/amd64"),
    ).rejects.toThrow(
      /it is a Linux ELF executable for arm64\..*or set ADAPTER_K8S_TARGET_PLATFORM=linux\/arm64/s,
    );
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(elf(0x3e)), "linux/arm64"),
    ).rejects.toThrow(/ELF executable for amd64.*ADAPTER_K8S_TARGET_PLATFORM=linux\/amd64/s);
  });

  it("does not offer a target platform the adapter cannot deploy to", async () => {
    const riscv = elf(0x3e);
    riscv.writeUInt16LE(0xf3, 18);
    const error = await assertGoRoutesExecutableTargetPlatform(
      executable(riscv),
      "linux/amd64",
    ).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(/ELF executable for ELF machine 0xf3/);
    expect(error?.message).not.toMatch(/ADAPTER_K8S_TARGET_PLATFORM/);
  });

  it("rejects an ELF built for another operating system", async () => {
    const freebsd = elf(0x3e);
    freebsd[7] = 9; // ELFOSABI_FREEBSD
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(freebsd), "linux/amd64"),
    ).rejects.toThrow(/non-Linux operating system \(EI_OSABI 9\)/);
  });

  it("rejects a musl-linked ELF as dynamically linked", async () => {
    await expect(
      assertGoRoutesExecutableTargetPlatform(
        executable(dynamicElf(0x3e, "/lib/ld-musl-x86_64.so.1")),
        "linux/amd64",
      ),
    ).rejects.toThrow(/dynamically linked \(\/lib\/ld-musl-x86_64\.so\.1\).*CGO_ENABLED=0/s);
  });

  it("rejects a file that is not an executable at all, and a missing one", async () => {
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(Buffer.from("#!/bin/sh\n")), "linux/amd64"),
    ).rejects.toThrow(/it is not an ELF executable/);
    await expect(
      assertGoRoutesExecutableTargetPlatform(path.join(context(), "absent"), "linux/amd64"),
    ).rejects.toThrow(/the file does not exist/);
  });

  it("fails closed on malformed, truncated, or non-executable ELF headers", async () => {
    // Truncated header (<64 bytes)
    const truncated = elf(0x3e).subarray(0, 32);
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(truncated), "linux/amd64"),
    ).rejects.toThrow(/truncated ELF64 header/);

    // Relocatable object (ET_REL = 1) instead of executable
    const relocatable = elf(0x3e);
    relocatable.writeUInt16LE(1, 16);
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(relocatable), "linux/amd64"),
    ).rejects.toThrow(/e_type 1 is not an executable/);

    // Zero program headers
    const noPhdr = elf(0x3e);
    noPhdr.writeUInt16LE(0, 56);
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(noPhdr), "linux/amd64"),
    ).rejects.toThrow(/no program headers/);

    // Excessive program header count (>128)
    const tooManyPhdrs = elf(0x3e);
    tooManyPhdrs.writeUInt16LE(200, 56);
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(tooManyPhdrs), "linux/amd64"),
    ).rejects.toThrow(/exceeds inspection limit/);

    // Truncated program header table
    const shortTable = elf(0x3e).subarray(0, 80);
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(shortTable), "linux/amd64"),
    ).rejects.toThrow(/truncated ELF program header table/);

    // PIE executable (ET_DYN = 3) with valid static PT_LOAD is accepted
    const pie = elf(0x3e);
    pie.writeUInt16LE(3, 16);
    await expect(
      assertGoRoutesExecutableTargetPlatform(executable(pie), "linux/amd64"),
    ).resolves.toBeUndefined();
  });

  // The synthetic headers above pin each branch; this pins the whole check against what the Go
  // toolchain really emits for CGO_ENABLED=0, which is how Next.js builds route.go handlers.
  it.skipIf(!goToolchainAvailable())(
    "accepts real static Go binaries for their own platform and rejects them for the other",
    async () => {
      const dir = context();
      const amd64 = buildGoRouteFixture(dir, { goos: "linux", goarch: "amd64" }).executablePath;
      const arm64 = buildGoRouteFixture(dir, { goos: "linux", goarch: "arm64" }).executablePath;
      const darwin = buildGoRouteFixture(dir, { goos: "darwin", goarch: "arm64" }).executablePath;

      await expect(
        assertGoRoutesExecutableTargetPlatform(amd64, "linux/amd64"),
      ).resolves.toBeUndefined();
      await expect(
        assertGoRoutesExecutableTargetPlatform(arm64, "linux/arm64"),
      ).resolves.toBeUndefined();
      await expect(assertGoRoutesExecutableTargetPlatform(amd64, "linux/arm64")).rejects.toThrow(
        /ELF executable for amd64/,
      );
      await expect(assertGoRoutesExecutableTargetPlatform(darwin, "linux/arm64")).rejects.toThrow(
        /Mach-O executable/,
      );
      // The generic staged-artifact audit agrees: nothing foreign in a matching context.
      await expect(findForeignNativeArtifacts(dir, "linux/amd64")).resolves.toEqual([
        { file: "go-routes-darwin-arm64", format: "Mach-O" },
        { file: "go-routes-linux-arm64", format: "ELF", architecture: "arm64" },
      ]);
    },
    300_000,
  );
});
