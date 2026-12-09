#!/usr/bin/env node
// Packages the desktop app into apps/desktop/release/.
//   node scripts/dist.mjs                       -> this OS and arch, default targets
//   node scripts/dist.mjs --arch x64,arm64      -> several arches (macOS: dmg + zip each)
//   node scripts/dist.mjs --target AppImage     -> only some electron-builder targets
// Steps: avend for every target, the web client, the desktop bundle, then
// one electron-builder run for every arch (so latest-mac.yml lists the x64
// and arm64 zips together), each app carrying its own arch's avend.
// AVEN_VERSION (e.g. v1.2.3 from a tag) sets avend's and the app's version.
// macOS signing: with CSC_LINK (base64 .p12) and CSC_KEY_PASSWORD set, the
// app is signed with the self-signed Aven identity (every release must use
// the same one, or in-app updates fail); without them, ad-hoc.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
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

// bin/host/avend in the package is the binary the app runs: it must match
// the app's own OS and arch, not this build machine's. electron-builder.yml
// reads it from daemon/bin/host-${arch}/; --all built every target already.
const exe = goos === "windows" ? "avend.exe" : "avend";
for (const arch of arches) {
  const dir = join(root, "daemon", "bin", `host-${arch}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(root, "daemon", "bin", `${goos}-${goarch[arch]}`, exe), join(dir, exe));
}

// An empty CSC_LINK (CI maps the secret to "" on other OSes) still makes
// electron-builder try to import a certificate.
for (const k of ["CSC_LINK", "CSC_KEY_PASSWORD"]) if (!process.env[k]) delete process.env[k];
const signing = [];
if (platform === "mac") {
  // Keep in step with the release workflow's signature check.
  const identity = process.env.CSC_LINK ? "Aven Self-Signed Code Signing" : "-";
  signing.push(`-c.mac.identity=${identity}`);
  // A missing certificate must fail the build, not ship an ad-hoc app.
  if (identity !== "-") signing.push("-c.forceCodeSigning=true");
  console.log(`macOS signature: ${identity === "-" ? "ad-hoc" : identity}`);
}

run(
  "pnpm",
  [
    "exec",
    "electron-builder",
    `--${platform}`,
    ...targets,
    ...arches.map((a) => `--${a}`),
    "--publish",
    "never",
    `-c.extraMetadata.version=${appVersion}`,
    ...signing,
  ],
  desktop,
);
