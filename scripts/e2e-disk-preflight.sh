#!/usr/bin/env bash

# Portable free-disk-space preflight for local E2E runs.
#
# Full e2e runs clone/build Next.js, pack tarballs, build container contexts, and launch
# Chromium instances across concurrent workers — filling a low disk mid-run leaves corrupted
# checkouts and half-written Docker/Playwright caches. Default floor: 25 GiB free on every
# checked filesystem (workspace mount and TMPDIR).
#
# Overrides:
#   ADAPTER_K8S_E2E_MIN_FREE_GB=<int>      minimum free GiB required (default: 25)
#   ADAPTER_K8S_E2E_SKIP_DISK_CHECK=1      bypass the preflight explicitly
check_e2e_free_disk_space() {
  if [ "${ADAPTER_K8S_E2E_SKIP_DISK_CHECK:-0}" = "1" ]; then
    return 0
  fi

  local min_gb="${ADAPTER_K8S_E2E_MIN_FREE_GB:-25}"
  case "$min_gb" in
    "" | *[!0-9]*)
      echo "ERROR: ADAPTER_K8S_E2E_MIN_FREE_GB must be a non-negative integer (got '${min_gb}')." >&2
      return 1
      ;;
  esac

  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const minGb = Number(process.argv[1]);
    const minBytes = BigInt(minGb) * 1024n * 1024n * 1024n;
    const rawPaths = process.argv.slice(2).filter(Boolean);
    const seen = new Set();

    function existingAncestor(p) {
      let cur = path.resolve(p);
      while (!fs.existsSync(cur)) {
        const parent = path.dirname(cur);
        if (parent === cur) return cur;
        cur = parent;
      }
      return cur;
    }

    for (const raw of rawPaths) {
      const target = existingAncestor(raw);
      if (seen.has(target)) continue;
      seen.add(target);
      let st;
      try {
        st = fs.statfsSync(target);
      } catch (err) {
        if (err && (err.code === "ENOSYS" || err.code === "EOPNOTSUPP" || err.code === "ENOTSUP")) {
          console.warn(`WARNING: skipping E2E disk-space preflight on ${target}: statfs unsupported (${err.code}).`);
          continue;
        }
        throw err;
      }
      const availBytes = BigInt(st.bavail) * BigInt(st.bsize);
      if (availBytes < minBytes) {
        const availGb = (Number(availBytes) / (1024 ** 3)).toFixed(1);
        console.error(
          `ERROR: insufficient free disk space on ${target}: ${availGb} GiB available, ` +
          `at least ${minGb} GiB required for local E2E runs. ` +
          `Free space first, lower ADAPTER_K8S_E2E_MIN_FREE_GB, or set ADAPTER_K8S_E2E_SKIP_DISK_CHECK=1 to override.`
        );
        process.exit(1);
      }
    }
  ' "$min_gb" "$@"
}
