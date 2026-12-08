#!/usr/bin/env node
// Packages the desktop app (unsigned) into apps/desktop/release/.
//   node scripts/dist.mjs                       -> this OS and arch, default targets
//   node scripts/dist.mjs --arch x64,arm64      -> several arches (macOS: dmg + zip each)
//   node scripts/dist.mjs --target AppImage     -> only some electron-builder targets
// Steps: avend for every remote target, the web client, the desktop
// bundle, then per arch: avend for the app's own host, electron-builder.
// AVEN_VERSION (e.g. v1.2.3 from a tag) sets avend's and the app's version.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const desktop = join(root, "apps", "desktop");
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const platform = { darwin: "mac", win32: "win", linux: "linux" }[process.platform];
if (!platform) throw new Error(`cannot package on ${process.platform}`);
const goos = { mac: "darwin", win: "windows", linux: "linux" }[platform];
const goarch = { x64: "amd64", arm64: "arm64" };
const arches = (opt("--arch") ?? { x64: "x64", arm64: "arm64" }[process.arch]).split(",");
for (const a of arches) if (!goarch[a]) throw new Error(`unsupported arch ${a} (x64, arm64)`);
const targets = opt("--target")?.split(",") ?? [];

const version = process.env.AVEN_VERSION ?? `v${JSON.parse(readFileSync(join(root, "package.json"))).version}-dev`;
const appVersion = version.replace(/^v/, "");

// pnpm is a .cmd shim on Windows.
const run = (cmd, argv, cwd = root) => execFileSync(cmd, argv, { cwd, stdio: "inherit", shell: process.platform === "win32" });

run("node", ["scripts/build-daemon.mjs", "--all"]);
run("pnpm", ["--filter", "@aven/web", "build"]);
run("pnpm", ["--filter", "@aven/desktop", "build"]);

for (const arch of arches) {
  // bin/host/avend is the binary the packaged app runs: it must match the
  // app's own OS and arch, not this build machine's.
  rmSync(join(root, "daemon", "bin", "host"), { recursive: true, force: true });
  run("node", ["scripts/build-daemon.mjs", "--host", `${goos}/${goarch[arch]}`]);
  run(
    "pnpm",
    ["exec", "electron-builder", `--${platform}`, ...targets, `--${arch}`, "--publish", "never", `-c.extraMetadata.version=${appVersion}`],
    desktop,
  );
}
