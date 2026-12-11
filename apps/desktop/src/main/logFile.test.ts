import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LogFile, scrub, teeConsole, updaterLogger } from "./logFile";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "aven-log-"));
  dirs.push(d);
  return d;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const at = () => new Date("2026-12-11T03:00:00.000Z");

describe("LogFile", () => {
  it("appends timestamped lines, creating the folder", () => {
    const dir = join(tmp(), "Logs", "Aven");
    const f = new LogFile(dir, 1000, at);
    f.write("info", "[updater] state none");
    f.write("warn", "two");
    expect(readFileSync(f.path, "utf8")).toBe("2026-12-11T03:00:00.000Z info  [updater] state none\n2026-12-11T03:00:00.000Z warn  two\n");
  });

  it("keeps at most two files: main.log rolls to main.old.log at the limit", () => {
    const f = new LogFile(tmp(), 200, at);
    for (let i = 0; i < 12; i++) f.write("info", `line ${i} ${"x".repeat(20)}`);
    const cur = readFileSync(f.path, "utf8");
    const old = readFileSync(f.oldPath, "utf8");
    expect(Buffer.byteLength(cur)).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(old)).toBeLessThanOrEqual(200);
    expect(cur).toContain("line 11");
    // The newest lines survive; the oldest are gone (two files only).
    expect(cur + old).not.toContain("line 0 ");
  });

  it("continues an existing file after a restart, counting its size", () => {
    const dir = tmp();
    new LogFile(dir, 120, at).write("info", "a".repeat(60));
    const again = new LogFile(dir, 120, at);
    again.write("info", "b".repeat(60));
    expect(readFileSync(again.oldPath, "utf8")).toContain("a".repeat(60));
    expect(readFileSync(again.path, "utf8")).toContain("b".repeat(60));
  });

  it("drops a line it cannot write instead of throwing", () => {
    // The logs folder's place is taken by a file: mkdir fails with ENOTDIR.
    const blocker = join(tmp(), "Logs");
    writeFileSync(blocker, "");
    const f = new LogFile(join(blocker, "Aven"), 1000, at);
    expect(() => f.write("info", "x")).not.toThrow();
    expect(existsSync(f.path)).toBe(false);
  });
});

describe("scrub", () => {
  it("removes credentials and signed URL parts", () => {
    expect(scrub("Authorization: Basic YXV0b3VwZGF0ZXI6c2VjcmV0cGFzcw==")).not.toContain("YXV0b3VwZGF0ZXI6");
    expect(scrub("headers {\"authorization\":\"Bearer abcdefgh12345678\"}")).not.toContain("abcdefgh12345678");
    expect(scrub("GH_TOKEN=ghp_0123456789abcdefghijABCDEFGHIJ")).not.toContain("0123456789abcdefghij");
    expect(scrub("daemon token: 7f3a9c")).toBe("daemon token: [redacted]");
    expect(scrub("password=hunter2&x=1")).toBe("password=[redacted]&x=1");
    expect(
      scrub("Redirect to https://release-assets.githubusercontent.com/x/y?sp=r&sv=2018&se=2026-12-11&sig=AbC%2Fd&jwt=eyJhbGciOi&rscd=attachment"),
    ).toBe("Redirect to https://release-assets.githubusercontent.com/x/y?sp=[redacted]&sv=[redacted]&se=[redacted]&sig=[redacted]&jwt=[redacted]&rscd=[redacted]");
  });

  it("leaves ordinary lines alone", () => {
    const lines = ["[updater] progress 12.4 of 155.0 MB, 1.2 MB/s", "[daemon] connected to /run/user/1000/aven.sock", 'state {"state":"none"}'];
    for (const l of lines) expect(scrub(l)).toBe(l);
  });
});

describe("teeConsole and updaterLogger", () => {
  it("copies console lines into the file, with their level", () => {
    const f = new LogFile(tmp(), 10_000, at);
    const seen: string[] = [];
    const target = { log: (s: string) => seen.push(s), info: () => {}, warn: () => {}, error: () => {} } as unknown as Pick<Console, "log" | "info" | "warn" | "error">;
    teeConsole(f, target);
    target.log("[updater] %s", "state none");
    target.error(new Error("boom"));
    const text = readFileSync(f.path, "utf8");
    expect(seen).toEqual(["[updater] %s"]);
    expect(text).toContain("info  [updater] state none");
    expect(text).toContain("error Error: boom");
  });

  it("keeps electron-updater's lines but not its per-range debug spam", () => {
    const out: string[] = [];
    const l = updaterLogger((level, msg) => out.push(`${level} ${msg}`));
    l.info("Download block maps (old: x, new: y)");
    l.debug("Proxy server for native Squirrel.Mac is listening");
    l.debug("download range: bytes=0-21456");
    l.debug('[\n  {"kind": 1}\n]');
    l.warn("Unable to copy file for caching");
    expect(out).toEqual([
      "info [electron-updater] Download block maps (old: x, new: y)",
      "debug [electron-updater] Proxy server for native Squirrel.Mac is listening",
      "warn [electron-updater] Unable to copy file for caching",
    ]);
  });
});
