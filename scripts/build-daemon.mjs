#!/usr/bin/env node
// Builds avend.
//   node scripts/build-daemon.mjs           -> daemon/bin/host/avend for this machine
//   node scripts/build-daemon.mjs --all     -> every release target under daemon/bin/<os>-<arch>/
// Remote machines are Linux/macOS only; Windows is a host (desktop) target.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const daemon = join(root, "daemon");
const version = process.env.AVEN_VERSION ?? `v${JSON.parse(readFileSync(join(root, "package.json"))).version ?? "0.0.0"}-dev`;

const targets = [
  ["linux", "amd64"],
  ["linux", "arm64"],
  ["darwin", "amd64"],
  ["darwin", "arm64"],
  ["windows", "amd64"],
];

function build(goos, goarch, outDir) {
  const exe = (goos ?? (process.platform === "win32" ? "windows" : "")) === "windows" ? "avend.exe" : "avend";
  const out = join(daemon, "bin", outDir, exe);
  execFileSync(
    "go",
    ["build", "-trimpath", "-ldflags", `-s -w -X github.com/tiennt235/aven/daemon/internal/version.Version=${version}`, "-o", out, "./cmd/avend"],
    { cwd: daemon, stdio: "inherit", env: { ...process.env, CGO_ENABLED: "0", ...(goos ? { GOOS: goos, GOARCH: goarch } : {}) } },
  );
  console.log(`built ${out}`);
}

if (process.argv.includes("--all")) {
  for (const [os, arch] of targets) build(os, arch, `${os}-${arch}`);
} else {
  build(undefined, undefined, "host");
}
