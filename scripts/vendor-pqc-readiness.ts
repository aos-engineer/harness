#!/usr/bin/env bun
/**
 * Vendors the pqc-readiness skill into the Claude Code plugin from a clone of its public repository, and
 * records the commit and each file's sha256 in hosts/claude-code/pqc-readiness.pin.json. The plugin's
 * pqc-scan command runs this copy, and a test fails when a file no longer matches its pin.
 *
 * Files come from the commit's tree, not the clone's working tree, so edits in the clone never reach the
 * plugin. Executable bits are kept; symbolic links and submodules are refused.
 *
 * Usage: bun run scripts/vendor-pqc-readiness.ts <clone> <commit>
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const SOURCE = "https://github.com/aos-engineer/pqc-readiness";
const SKILL = "skills/pqc-readiness";
const PLUGIN = join(import.meta.dirname, "../hosts/claude-code");

function git(clone: string, args: string[]): Buffer {
  const r = spawnSync("git", ["-C", clone, ...args], { maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${clone}: ${r.stderr?.toString().trim() ?? r.error}`);
  return r.stdout;
}

const [clone, ref] = process.argv.slice(2);
if (clone === undefined || ref === undefined) {
  console.error("Usage: bun run scripts/vendor-pqc-readiness.ts <clone> <commit>");
  process.exit(2);
}
const commit = git(clone, ["rev-parse", "--verify", `${ref}^{commit}`]).toString().trim();
const listing = git(clone, ["ls-tree", "-r", "-z", commit, "--", SKILL]).toString().split("\0").filter((l) => l !== "");
if (listing.length === 0) throw new Error(`${commit} has no ${SKILL}`);

const dest = join(PLUGIN, SKILL);
rmSync(dest, { recursive: true, force: true });
const files: Record<string, string> = {};
for (const line of listing) {
  // <mode> SP <type> SP <object> TAB <path>
  const [meta, path] = line.split("\t") as [string, string];
  const [mode, type, object] = meta.split(" ") as [string, string, string];
  if (type !== "blob" || (mode !== "100644" && mode !== "100755")) throw new Error(`${path}: ${type} ${mode} is not a regular file`);
  const rel = path.slice(SKILL.length + 1);
  const bytes = git(clone, ["cat-file", "blob", object]);
  mkdirSync(dirname(join(dest, rel)), { recursive: true });
  writeFileSync(join(dest, rel), bytes, { mode: mode === "100755" ? 0o755 : 0o644 });
  files[rel] = createHash("sha256").update(bytes).digest("hex");
}
const pin = { source: SOURCE, commit, path: SKILL, files };
writeFileSync(join(PLUGIN, "pqc-readiness.pin.json"), JSON.stringify(pin, null, 2) + "\n");
console.log(`vendored ${Object.keys(files).length} files of ${SKILL} at ${commit}`);
