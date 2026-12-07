// bin/pqc-scan is how an agent reaches the vendored scanner: Claude Code puts the plugin's bin/ on the Bash
// tool's PATH, and the reference pack's crypto role is the bare `pqc-scan --gate`. These run it that way,
// by name from PATH, in a real git repository.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpDir, tmpGitRepo, writeFile } from "../../../kernel/tests/helpers.ts";

const BIN = join(import.meta.dir, "../bin");
// The scanner's own fixture for a fix-now (P1) finding: TLS certificate verification turned off.
const UNVERIFIED = "import requests\n\n\ndef fetch(url):\n    return requests.get(url, timeout=5, verify=False)\n";

let repo: string;
beforeEach(() => {
  repo = tmpGitRepo();
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const scan = (args: string[], path = `${BIN}:${process.env.PATH ?? ""}`) =>
  spawnSync("pqc-scan", args, { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: path } });
const lastLine = (out: string) => out.trimEnd().split("\n").at(-1);

test("is executable, so PATH lookup finds it", () => {
  expect(statSync(join(BIN, "pqc-scan")).mode & 0o111).not.toBe(0);
});

test("--gate passes a change that adds no fix-now cryptography", () => {
  writeFile(repo, "app/notes.py", "print('hello')\n");
  const r = scan(["--gate"]);
  expect(r.status).toBe(0);
  expect(lastLine(r.stdout)).toMatch(/^pqc-scan gate: PASS \(0 new P1 findings since main [0-9a-f]{7}\)$/);
});

test("--gate exits 2 and names the finding when a change adds fix-now cryptography", () => {
  writeFile(repo, "app/client.py", UNVERIFIED);
  const r = scan(["--gate"]);
  expect(r.status).toBe(2);
  expect(r.stdout).toContain("app/client.py:5");
  expect(lastLine(r.stdout)).toMatch(/^pqc-scan gate: FAIL \(1 new P1 finding since main [0-9a-f]{7}\)$/);
});

test("--gate writes nothing in the repository", () => {
  writeFile(repo, "app/client.py", UNVERIFIED);
  const status = () => spawnSync("git", ["status", "--porcelain", "--ignored"], { cwd: repo, encoding: "utf8" }).stdout;
  const before = status();
  scan(["--gate"]);
  expect(status()).toBe(before);
});

test("without python3 it exits 1 and says what to install", () => {
  // A PATH holding only dirname, which the shim itself needs, so python3 cannot be found.
  const dir = tmpDir("aos-nopython-");
  try {
    mkdirSync(join(dir, "bin"));
    symlinkSync(spawnSync("/bin/sh", ["-c", "command -v dirname"], { encoding: "utf8" }).stdout.trim(), join(dir, "bin", "dirname"));
    const r = spawnSync("/bin/sh", [join(BIN, "pqc-scan"), "--gate"], { cwd: repo, encoding: "utf8", env: { PATH: join(dir, "bin") } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Install Python 3.9 or newer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
