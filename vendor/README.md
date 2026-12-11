# Vendored packages

Packages that are not on the npm registry, kept here so installs work offline and in CI.

- `xlsx-0.20.3.tgz`: SheetJS Community Edition, used by `packages/ui` to read spreadsheets. SheetJS
  publishes it only at `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz` (integrity
  `sha512-oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA==`).
  Apache-2.0; the package's license is `xlsx-0.20.3.LICENSE`.

  To update: download `https://cdn.sheetjs.com/xlsx-<ver>/xlsx-<ver>.tgz` here, replace the license
  file with the new tarball's `package/LICENSE`, delete the old tarball, point `xlsx` in
  `packages/ui/package.json` at `file:../../vendor/xlsx-<ver>.tgz`, and run `pnpm install`.
