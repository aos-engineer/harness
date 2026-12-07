// The plugin ships the pqc-readiness skill from its public repository at one commit. Every vendored file must
// still match the sha256 its pin recorded, with nothing added or dropped, so a hand edit or a partial
// re-vendor fails here instead of shipping. Re-vendor with scripts/vendor-pqc-readiness.ts.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pin from "../pqc-readiness.pin.json" with { type: "json" };

const SKILL = join(import.meta.dir, "..", pin.path);

function files(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(join(dir, d.name), `${prefix}${d.name}/`) : [`${prefix}${d.name}`],
  );
}

test("the pin names the public repository at a full commit", () => {
  expect(pin.source).toBe("https://github.com/aos-engineer/pqc-readiness");
  expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(pin.path).toBe("skills/pqc-readiness");
});

test("every vendored file matches its pinned sha256, and none is added or missing", () => {
  const vendored = Object.fromEntries(
    files(SKILL).map((rel) => [rel, createHash("sha256").update(readFileSync(join(SKILL, rel))).digest("hex")]),
  );
  expect(vendored).toEqual(pin.files);
});
