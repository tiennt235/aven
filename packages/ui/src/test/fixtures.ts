import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** A committed fixture's bytes (test/fixtures, made by make.mjs). Tests run from the package root. */
export function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve(process.cwd(), "src/test/fixtures", name)));
}
