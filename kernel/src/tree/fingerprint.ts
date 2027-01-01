// Evidence is fresh only if it was recorded at the current tree, so the kernel needs a cheap, stable name
// for "the working tree right now": tracked and untracked files, minus ignored files and minus `.aos/`,
// whose run log changes on every event.
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TreeState } from "../types.ts";
import { TreeError } from "../util/errors.ts";
import { runGit, spawnGit } from "./git.ts";

/**
 * The repository's top-level directory, or null when `cwd` is not inside a work tree. A git that hangs
 * throws a TreeError instead: reporting "not a repository" would quietly weaken freshness to a counter.
 */
export function gitRoot(cwd: string): string | null {
  const r = spawnGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (r.error !== undefined || r.status !== 0) return null;
  return r.stdout.trim() || null;
}

/**
 * The git tree hash of the working tree of the repository containing `root`, or a weak change counter when
 * the run is not in a git repository.
 *
 * It stages everything into a copy of the real index and writes a tree from that copy, so the user's own
 * staging is never touched and unchanged files keep their cached stat data (only changed files rehash).
 * `git add -A` writes blob objects for changed and untracked files into .git/objects, which normal
 * `git gc` cleans up, and it hashes large untracked, non-ignored files. Both costs are accepted for now;
 * the hook latency benchmark measures them.
 */
export function treeFingerprint(root: string, opts: { git: boolean; changes: number }): TreeState {
  if (!opts.git) return { fingerprint: "counter:" + opts.changes, weak: true };

  // Ask git for the index so linked worktrees and GIT_INDEX_FILE both work.
  const index = runGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (!index) throw new TreeError(`git rev-parse gave no index path in ${root}`);
  const dir = mkdtempSync(join(tmpdir(), `aos-index-${process.pid}-`));
  const tmp = join(dir, "index");
  try {
    try {
      // Git rereads a file whose cached stat matches only if the file is not older than the index, so a copy
      // stamped "now" would hide a same-length edit made in the second the index was written. Read the time
      // before copying and round it down: too early only costs a reread, too late hides the edit. Node's
      // `mtime` date can round up into the next second, so it is not used. In a fresh clone the reread covers
      // most files, until a git command such as `git status` rewrites the index.
      const written = Math.floor(statSync(index).mtimeMs / 1000);
      copyFileSync(index, tmp);
      utimesSync(tmp, written, written);
    } catch (e) {
      // A repository with no commits has no index yet; git creates the temporary one from scratch.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new TreeError(`could not copy the git index at ${index}`, { cause: e });
      }
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmp };
    // .aos/ must never reach the tree, or every log append would change it. Excluding it from `add` is not
    // enough once .aos/ content has been committed: the copied index already carries those entries, so they
    // are dropped first. Both pathspecs are root-relative, so a subdirectory `root` still covers the repository.
    if (mayTrackAos(tmp)) {
      runGit(root, ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ":(top).aos"], env);
    }
    // Git rejects a literal .aos pathspec when ignored. A single-character class matches exactly the
    // same name without needing a separate check-ignore process. Cover both the entry and its contents.
    const exclude = [":(top,exclude,glob).ao[s]", ":(top,exclude,glob).ao[s]/**"];
    // With autocrlf on, safecrlf would refuse a file with mixed line endings and fail the whole fingerprint.
    runGit(root, ["-c", "core.safecrlf=false", "add", "-A", "--", ":/", ...exclude], env);
    return { fingerprint: "git:" + runGit(root, ["write-tree"], env), weak: false };
  } finally {
    // git removes its own lock on a clean exit or SIGTERM, but not when killed outright.
    rmSync(dir, { recursive: true, force: true });
  }
}

// Skip a git process only when the copied index proves there is nothing to remove. In gitformat-index
// v2/v3 each path is stored verbatim. A split index can inherit paths from another file ("link" extension),
// and v4 compresses paths. Leave those, unknown formats and large files to git.
function mayTrackAos(index: string): boolean {
  const stat = statSync(index, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.size >= 8 * 1024 * 1024) return true;
  const bytes = readFileSync(index);
  if (bytes.length < 12 || bytes.toString("ascii", 0, 4) !== "DIRC") return true;
  const version = bytes.readUInt32BE(4);
  // The extension size is big-endian and must start with zero in an index this small.
  return (version !== 2 && version !== 3) || bytes.includes("link\0") || bytes.includes(".aos");
}
