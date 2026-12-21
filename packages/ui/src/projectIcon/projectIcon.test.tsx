import { render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AvenClient } from "@aven/protocol";
import { resetAvatars } from "./avatars.js";
import { AvatarClientContext, ProjectIcon } from "./ProjectIcon.js";
import { githubOwner, githubRepoUrl, monogram, monogramColor, MONOGRAM_COLORS } from "./monogram.js";

function lum(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

describe("githubRepoUrl", () => {
  it.each([
    ["https://github.com/tiennt235/aven.git", "https://github.com/tiennt235/aven"],
    ["https://github.com/tiennt235/aven", "https://github.com/tiennt235/aven"],
    ["http://www.github.com/Acme-Org/repo/", "https://github.com/Acme-Org/repo"],
    ["https://user:tok@github.com/acme/repo.git", "https://github.com/acme/repo"],
    ["git@github.com:tiennt235/aven.git", "https://github.com/tiennt235/aven"],
    ["ssh://git@github.com/acme/repo.git", "https://github.com/acme/repo"],
    ["ssh://git@ssh.github.com:443/acme/my.repo.git", "https://github.com/acme/my.repo"],
    ["git://github.com/acme/repo.git", "https://github.com/acme/repo"],
  ])("%s → %s", (url, web) => expect(githubRepoUrl(url)).toBe(web));

  it.each(["", "git@gitlab.com:acme/repo.git", "https://bitbucket.org/acme/repo", "https://github.com/acme", "/home/dev/repo", "https://github.com.evil.io/acme/repo"])(
    "%s → null",
    (url) => expect(githubRepoUrl(url)).toBeNull(),
  );
});

describe("githubOwner", () => {
  it.each([
    ["https://github.com/tiennt235/aven.git", "tiennt235"],
    ["https://github.com/tiennt235/aven", "tiennt235"],
    ["http://www.github.com/Acme-Org/repo/", "Acme-Org"],
    ["https://user:tok@github.com/acme/repo.git", "acme"],
    ["git@github.com:tiennt235/aven.git", "tiennt235"],
    ["github.com:acme/repo", "acme"],
    ["ssh://git@github.com/acme/repo.git", "acme"],
    ["ssh://git@ssh.github.com:443/acme/repo.git", "acme"],
    ["git://github.com/acme/repo.git", "acme"],
  ])("%s → %s", (url, owner) => expect(githubOwner(url)).toBe(owner));

  it.each([
    "",
    "https://gitlab.com/acme/repo.git",
    "git@gitlab.com:acme/repo.git",
    "https://github.company.com/acme/repo.git",
    "https://notgithub.com/acme/repo",
    "/srv/git/repo.git",
    "file:///srv/git/repo.git",
    "https://github.com/acme",
    "https://github.com/-bad/repo",
  ])("%s → none", (url) => expect(githubOwner(url)).toBeNull());
  it("handles a missing URL", () => expect(githubOwner(undefined)).toBeNull());
});

describe("monogram", () => {
  it.each([
    ["my-project", "MP"],
    ["aven desktop", "AD"],
    ["aven", "AV"],
    ["snake_case_name", "SC"],
    ["v1.2", "V2"],
    ["a", "A"],
    ["--x--", "X"],
    ["élan-vital", "ÉV"],
    ["", "?"],
  ])("%s → %s", (name, letters) => expect(monogram(name)).toBe(letters));
});

describe("monogramColor", () => {
  it("is stable and spreads over the palette", () => {
    expect(monogramColor("aven")).toBe(monogramColor("Aven"));
    const used = new Set(Array.from({ length: 64 }, (_, i) => monogramColor(`project-${i}`).name));
    expect(used.size).toBeGreaterThanOrEqual(6);
  });
  it.each(MONOGRAM_COLORS.map((c) => [c.name, c] as const))("%s letters pass AA on their tile in both schemes", (_, c) => {
    expect(contrast(c.light.fg, c.light.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.dark.fg, c.dark.bg)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("ProjectIcon", () => {
  afterEach(() => resetAvatars());

  it("draws the monogram without a GitHub origin and asks for nothing", () => {
    const getGithubAvatar = vi.fn();
    const { container } = render(
      <AvatarClientContext.Provider value={{ getGithubAvatar } as unknown as AvenClient}>
        <ProjectIcon name="my-project" originUrl="git@gitlab.com:acme/x.git" />
      </AvatarClientContext.Provider>,
    );
    expect(container.querySelector("svg.monogram text")?.textContent).toBe("MP");
    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(getGithubAvatar).not.toHaveBeenCalled();
  });

  it("shows the owner's avatar from the host daemon, once per owner", async () => {
    const getGithubAvatar = vi.fn().mockResolvedValue({ owner: "acme", data: new Uint8Array([1, 2, 3]), contentType: "image/png" });
    const client = { getGithubAvatar } as unknown as AvenClient;
    const { container } = render(
      <AvatarClientContext.Provider value={client}>
        <ProjectIcon name="one" originUrl="https://github.com/acme/one.git" />
        <ProjectIcon name="two" originUrl="git@github.com:acme/two.git" />
      </AvatarClientContext.Provider>,
    );
    await waitFor(() => expect(container.querySelectorAll("img.avatar")).toHaveLength(2));
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AQID");
    expect(getGithubAvatar).toHaveBeenCalledTimes(1);
  });

  it("falls back to the monogram when the avatar cannot be fetched", async () => {
    const getGithubAvatar = vi.fn().mockRejectedValue(new Error("offline"));
    const { container } = render(
      <AvatarClientContext.Provider value={{ getGithubAvatar } as unknown as AvenClient}>
        <ProjectIcon name="aven" originUrl="https://github.com/acme/aven" />
      </AvatarClientContext.Provider>,
    );
    await waitFor(() => expect(getGithubAvatar).toHaveBeenCalled());
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg text")?.textContent).toBe("AV");
  });
});
