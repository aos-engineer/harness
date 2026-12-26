#!/usr/bin/env bun
// Hook latency benchmark. Claude Code runs the plugin's hook entry point as a fresh process before and
// after every tool call, so its wall time is added to every tool call. This spawns the entry point the same
// way, n times per scenario, and reports p50, p95, and max. The target is p95 under 100 ms; it is a
// target, not a gate, so the script always exits 0.
//
//   bun run scripts/bench-hook.ts [--n 50] [--bundle]
//
// --bundle times the committed dist/aos-hook.js, which is what a marketplace install runs (the launcher
// execs it under Bun); the default times the sources, which also pays for transpiling them.
//
// It runs in a throwaway shallow clone of this checkout, so the fingerprint scenario hashes a tree the
// size of this repository without writing .aos/ into the checkout. Two reference rows separate process
// startup and module loading from the hook's own work. The last three scenarios carry the run to verify through
// the real operations, with this repository's tests as its frozen oracle, so a push re-hashes them on every
// call, and a recorded test run is stamped with the oracle's digest. Every timed call is checked against the decision
// its scenario expects; a call that printed something else, exited non-zero, or logged a hook error
// measured some other path, so it counts as an error, and a scenario with errors does not count.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approve, bindSession, evidenceRecord, humanActor, openContext, requestApproval, runStart, stageAdvance } from "@aos-harness/kernel";
import type { OpContext } from "@aos-harness/kernel";

const CHECKOUT = join(import.meta.dirname, "..");
const BIN = process.argv.includes("--bundle")
  ? join(CHECKOUT, "hosts/claude-code/dist/aos-hook.js")
  : join(CHECKOUT, "hosts/claude-code/bin/aos-hook.ts");
const PACK = join(CHECKOUT, "packs/feature-delivery");
const HOST = "claude-code";
const WARMUP = 2;

// What a scenario's hook must print on every call. An allow with nothing to say prints nothing, which
// is also what the user's own permission prompt depends on.
interface Expected { describe: string; matches: (stdout: string) => boolean }
const SILENT_ALLOW: Expected = { describe: "an allow (empty stdout)", matches: (stdout) => stdout === "" };
const denies = (fragment: string): Expected => ({
  describe: `a deny that mentions ${JSON.stringify(fragment)}`,
  matches: (stdout) => stdout.includes('"permissionDecision":"deny"') && stdout.includes(fragment),
});

interface Scenario { name: string; argv: string[]; stdin: string; expect: Expected }
interface Row { scenario: string; n: number; p50: number; p95: number; max: number; errors: number; unexpected: number; hookErrors: number }

function parseN(argv: string[]): number {
  const i = argv.indexOf("--n");
  if (i === -1) return 50;
  const n = Number(argv[i + 1]);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`--n needs a whole number of at least 1 (got ${JSON.stringify(argv[i + 1])}); using 50`);
    return 50;
  }
  return n;
}

// Nearest rank: the smallest sample with at least p percent of samples at or below it.
function percentile(sorted: number[], p: number): number {
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;
}

// The hook must see this clone as the project, not a Claude Code session running the benchmark, and no
// exported git variable may point it at another repository.
function childEnv(repo: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GIT_") || key.startsWith("CLAUDE_") || key.startsWith("AOS_")) continue;
    env[key] = value;
  }
  env.CLAUDE_PROJECT_DIR = repo;
  return env;
}

function payload(repo: string, session: string, event: string, tool: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: session, prompt_id: "bench", transcript_path: join(repo, "bench.jsonl"), cwd: repo,
    permission_mode: "default", hook_event_name: event, tool_use_id: "toolu_bench", ...tool,
  });
}

function errorLines(repo: string): number {
  const log = join(repo, ".aos", "hook-errors.log");
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l !== "").length : 0;
}

function measure(s: Scenario, repo: string, env: NodeJS.ProcessEnv, n: number): Row {
  const before = errorLines(repo);
  const times: number[] = [];
  let unexpected = 0;
  for (let i = 0; i < WARMUP + n; i++) {
    const t0 = performance.now();
    const r = spawnSync(process.execPath, s.argv, { cwd: repo, env, input: s.stdin, encoding: "utf8" });
    const ms = performance.now() - t0;
    if (i < WARMUP) continue;
    times.push(ms);
    if (r.status === 0 && s.expect.matches(r.stdout)) continue;
    // Report the first mismatch only, so a scenario that changed path does not flood the output.
    if (unexpected === 0) console.error(`${s.name}: expected ${s.expect.describe}, got exit ${r.status} and stdout ${JSON.stringify(r.stdout.slice(0, 300))}`);
    unexpected += 1;
  }
  times.sort((a, b) => a - b);
  const round = (x: number) => Math.round(x * 10) / 10;
  const hookErrors = errorLines(repo) - before;
  return {
    scenario: s.name, n, p50: round(percentile(times, 50)), p95: round(percentile(times, 95)), max: round(times[times.length - 1] ?? NaN),
    errors: unexpected + hookErrors, unexpected, hookErrors,
  };
}

// The oracle: this repository's tests and the script the test role runs through. The run reaches verify
// the way a session does: an approved design, then test runs the observer hook records.
const ORACLE = "kernel/tests/\npackage.json#/scripts/test\n";

function frozenScenarios(ctx: OpContext, runId: string, repo: string, session: string, env: NodeJS.ProcessEnv, test: Record<string, unknown>): Scenario[] {
  writeFileSync(join(repo, "aos-oracle.txt"), ORACLE);
  const observe = (tool = test) => spawnSync(process.execPath, [BIN, "post-tool-use"], { cwd: repo, env, input: payload(repo, session, "PostToolUse", tool), encoding: "utf8" });
  const advance = (to: string) => {
    const r = stageAdvance(ctx, { runId });
    if (!r.advanced || r.stage !== to) throw new Error(`the run did not reach ${to}: ${r.message ?? r.stage}`);
  };
  requestApproval(ctx, { runId, summary: "The benchmark design and the oracle that judges it" });
  approve({ root: ctx.root, run: runId }, { actor: humanActor(), reason: null });
  advance("build");
  observe();
  advance("verify");
  observe();
  // Supply the reference pack's other required verification event in the disposable session.
  observe({
    tool_name: "Bash",
    tool_input: { command: "pqc-scan --gate", description: "Check cryptography" },
    tool_response: { stdout: "pqc-scan gate: PASS\n", stderr: "", interrupted: false, isImage: false },
  });
  evidenceRecord(ctx, { runId, kind: "review", status: "approved", feedback: "Benchmark review.", reviewer: "bench" });

  const frozen = { tool_name: "Write", tool_input: { file_path: join(repo, "kernel/tests/helpers.ts"), content: "" } };
  const push = { tool_name: "Bash", tool_input: { command: "git push", description: "Push the branch" } };
  return [
    { name: "6. frozen PreToolUse Write to an oracle file", argv: [BIN, "pre-tool-use"], stdin: payload(repo, session, "PreToolUse", frozen), expect: denies("part of the oracle frozen") },
    { name: "7. frozen PreToolUse Bash git push (oracle re-hash)", argv: [BIN, "pre-tool-use"], stdin: payload(repo, session, "PreToolUse", push), expect: SILENT_ALLOW },
    { name: "8. frozen PostToolUse Bash bun test (fingerprint, oracle)", argv: [BIN, "post-tool-use"], stdin: payload(repo, session, "PostToolUse", test), expect: SILENT_ALLOW },
  ];
}

function main(): void {
  const n = parseN(process.argv.slice(2));
  const dir = mkdtempSync(join(tmpdir(), "aos-bench-"));
  const repo = join(dir, "repo");
  try {
    const clone = spawnSync("git", ["clone", "-q", "--depth", "1", `file://${CHECKOUT}`, repo], { encoding: "utf8" });
    if (clone.status !== 0) {
      console.error(`could not clone ${CHECKOUT}: ${clone.stderr.trim()}`);
      return;
    }

    // A real bounded run in its design stage, bound to one session; a second session stays unbound.
    const ctx = openContext({ cwd: repo, packDir: PACK, host: HOST });
    const { runId } = runStart(ctx, { brief: "Benchmark the hook entry point" });
    const bound = randomUUID();
    const unbound = randomUUID();
    bindSession(ctx.root, HOST, bound, runId);

    const ls = { tool_name: "Bash", tool_input: { command: "ls", description: "List files" } };
    const write = { tool_name: "Write", tool_input: { file_path: join(repo, "docs/specs/bench.md"), content: "# bench\n" } };
    const test = {
      tool_name: "Bash",
      tool_input: { command: "bun test", description: "Run tests" },
      tool_response: { stdout: " 1 pass\n 0 fail\n", stderr: "", interrupted: false, isImage: false },
    };
    const scenarios: Scenario[] = [
      { name: "reference: bun startup", argv: ["--eval", "0"], stdin: "", expect: SILENT_ALLOW },
      { name: "reference: load the hook modules", argv: ["--eval", `await import(${JSON.stringify(BIN)})`], stdin: "", expect: SILENT_ALLOW },
      { name: "1. unbound pass-through (PreToolUse Bash ls)", argv: [BIN, "pre-tool-use"], stdin: payload(repo, unbound, "PreToolUse", ls), expect: SILENT_ALLOW },
      { name: "2. bound PreToolUse Write in scope", argv: [BIN, "pre-tool-use"], stdin: payload(repo, bound, "PreToolUse", write), expect: SILENT_ALLOW },
      { name: "3. bound PreToolUse Bash ls", argv: [BIN, "pre-tool-use"], stdin: payload(repo, bound, "PreToolUse", ls), expect: SILENT_ALLOW },
      { name: "4. bound PreToolUse Bash bun test (fingerprint)", argv: [BIN, "pre-tool-use"], stdin: payload(repo, bound, "PreToolUse", test), expect: SILENT_ALLOW },
      { name: "5. bound PostToolUse Bash bun test (fingerprint)", argv: [BIN, "post-tool-use"], stdin: payload(repo, bound, "PostToolUse", test), expect: SILENT_ALLOW },
    ];

    const env = childEnv(repo);
    const rows = scenarios.map((s) => measure(s, repo, env, n));
    rows.push(...frozenScenarios(ctx, runId, repo, bound, env, test).map((s) => measure(s, repo, env, n)));
    const count = (args: string[]) => spawnSync("git", ["ls-files", ...args], { cwd: repo, encoding: "utf8" }).stdout.split("\n").filter((l) => l !== "").length;
    const files = count([]);
    const oracleFiles = count(["kernel/tests"]);

    console.log(`Hook latency (${BIN.endsWith(".js") ? "bundle" : "sources"}), n=${n} per scenario after ${WARMUP} warm-up runs, bun ${Bun.version}, ${process.platform}/${process.arch}, clone of ${files} tracked files, an oracle of ${oracleFiles}`);
    console.log("");
    const width = Math.max(...rows.map((r) => r.scenario.length));
    console.log(`${"scenario".padEnd(width)}  ${"p50 ms".padStart(8)}  ${"p95 ms".padStart(8)}  ${"max ms".padStart(8)}  errors`);
    for (const r of rows) {
      console.log(`${r.scenario.padEnd(width)}  ${r.p50.toFixed(1).padStart(8)}  ${r.p95.toFixed(1).padStart(8)}  ${r.max.toFixed(1).padStart(8)}  ${r.errors}`);
    }
    const counted = rows.filter((r) => !r.scenario.startsWith("reference") && r.errors === 0);
    const missed = counted.filter((r) => r.p95 >= 100).map((r) => r.scenario);
    const failed = rows.filter((r) => r.errors > 0).map((r) => r.scenario);
    console.log("");
    if (failed.length > 0) console.log(`Unexpected output or hook errors, so these timings are of some other path and do not count: ${failed.join("; ")}`);
    console.log(missed.length === 0 ? `${failed.length > 0 ? "Every other scenario" : "Every scenario"} meets the p95 < 100 ms target.` : `p95 at or over 100 ms: ${missed.join("; ")}`);
    console.log(JSON.stringify({ bench: "aos-hook", n, warmup: WARMUP, bun: Bun.version, platform: process.platform, arch: process.arch, trackedFiles: files, oracleFiles, rows }));
  } catch (err) {
    console.error(`benchmark failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
