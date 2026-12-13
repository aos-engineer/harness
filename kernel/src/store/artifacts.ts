import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { RunLocation } from "../types.ts";
import { RunNotFoundError } from "../util/errors.ts";
import { sha256Hex } from "../util/hash.ts";
import { fsyncDir, refuseSymlinks } from "./fs-internal.ts";
import { runPaths } from "./paths.ts";

/**
 * Stores content under its own hash and returns "sha256:<hex>". Written to a temp file, synced, then renamed,
 * so a crash can never leave a truncated file under a hash that later writes would trust and skip.
 */
export function writeArtifact(loc: RunLocation, content: string | Uint8Array): string {
  const paths = runPaths(loc);
  if (!existsSync(paths.dir)) throw new RunNotFoundError(`no run ${loc.run} under ${loc.root}`);
  const hex = sha256Hex(content);
  const file = join(paths.artifacts, hex);
  refuseSymlinks(loc.root, file);
  if (existsSync(file)) return "sha256:" + hex;

  const created = mkdirSync(paths.artifacts, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      const buf = typeof content === "string" ? Buffer.from(content) : content;
      let off = 0;
      while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Two writers of the same content race harmlessly: both renames install identical bytes.
    renameSync(tmp, file);
    // The rename is durable only once the directory is synced, and a new artifacts directory needs its parent.
    fsyncDir(paths.artifacts);
    if (created !== undefined) fsyncDir(paths.dir);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return "sha256:" + hex;
}
