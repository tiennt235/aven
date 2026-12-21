---
version: 1
slug: "src-projectsettings-projectsettingspage-tsx"
primary_target: "src/projectSettings/ProjectSettingsPage.tsx"
related_targets: ["src/Sidebar.tsx","src/App.tsx"]
---

# Project settings (main-area page, one project)

Mode: Operate. Inside the established Aven world (DESIGN.md); no new identity.
Audience: the one developer, who runs many projects across machines and wants each to read as itself in the sidebar.
Task: rename a project, give it a logo or a color, pick its default base branch, see its path and GitHub page, edit its setup script, remove it.

## Direction contract
seed: none (pinned) — the owner asked for "allow to rename project, logo,... common general setting, with right click menu, and a setting page. and view the github url of project if any"; the coordinator's spec fixed the sections (General, Repository, Worktrees/Setup script, Remove from Aven). World: the existing Aven world in DESIGN.md. Code-led; no concept roll.
THESIS: Project settings is the app Settings page scoped to one project, so nothing new to learn. It refuses a modal of tabs and a card per setting.
OWN-WORLD: the Settings form vocabulary (index column, panels, 184px label column, 32px controls, muted help at 36em); Octicons MarkGithub for GitHub; the project icon tints are the only hue besides the accent.
STORY: the user sees the project as the sidebar shows it, changes its name or look, and sees the change at once everywhere; then finds its GitHub page and setup script without leaving.
FIRST VIEWPORT: header with the 20px project icon and "<name> settings"; index column left; General panel first: Name field, then the Logo picker, a row of 24px tiles (Automatic, Image, and the project's own letters in each of the eight tints), selected by a full ring.
FORM: Settings page reused (1 of 1, pinned).
SIGNATURE: the logo picker previews the project's own monogram in every tint; choosing one changes the sidebar icon at once.
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
