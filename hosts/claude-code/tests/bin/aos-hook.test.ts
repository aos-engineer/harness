// Runs the real hook entry point as Claude Code does: a child process, the payload on stdin, the event as
// its argument, and JSON (or nothing) on stdout.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { at, bound, review, startRun, state, testRun } from "../../../../kernel/tests/hooks/helpers.ts";
import { tmpDir, tmpGitRepo } from "../../../../kernel/tests/helpers.ts";
import { payload, runStartPayload } from "./support.ts";

const BIN = join(import.meta.dir, "../../bin/aos-hook.ts");

function runHook(event: string, stdin: string, env: Record<string, string> = {}): { stdout: string; code: number | null } {
  // The test runner may itself run under Claude Code, whose own project dir must not leak into the child.
  const base = { ...process.env };
  delete base.AOS_HOOK_CAPTURE_DIR;
  delete base.CLAUDE_PROJECT_DIR;
  const r = Bun.spawnSync([process.execPath, BIN, event], { stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe", env: { ...base, ...env } });
  return { stdout: r.stdout.toString(), code: r.exitCode };
}

const json = (stdout: string) => JSON.parse(stdout) as Record<string, any>;

let repo: string;
beforeEach(() => {
  repo = tmpGitRepo();
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

function bindRun(): string {
  const run = startRun(repo, "bounded");
  bound(repo, run);
  return run;
}

describe("pass-through", () => {
  test("unbound session: empty stdout, exit 0", () => {
    expect(runHook("pre-tool-use", JSON.stringify(payload("pre-tool-use-write", repo)))).toEqual({ stdout: "", code: 0 });
    expect(existsSync(join(repo, ".aos"))).toBe(false);
  });

  test("an unknown event writes nothing and exits 0, even for a push", () => {
    bindRun();
    const push = payload("pre-tool-use-bash-true", repo, { command: "git push" });
    expect(runHook("constructor", JSON.stringify(push))).toEqual({ stdout: "", code: 0 });
    expect(runHook("", JSON.stringify(push))).toEqual({ stdout: "", code: 0 });
  });
});

describe("bound sessions", () => {
  test("bound design stage: Write outside docs/specs is denied", () => {
    bindRun();
    const r = runHook("pre-tool-use", JSON.stringify(payload("pre-tool-use-write", repo, { file: "src/x.ts" })));
    expect(r.code).toBe(0);
    const out = json(r.stdout).hookSpecificOutput;
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toContain("docs/specs/");
  });

  test("an allowed Write prints nothing, so the user's own permission prompt still applies", () => {
    bindRun();
    expect(runHook("pre-tool-use", JSON.stringify(payload("pre-tool-use-write", repo, { file: "docs/specs/x.md" })))).toEqual({ stdout: "", code: 0 });
  });

  test("aos_run_start binds the session and tells the model", () => {
    const run = startRun(repo, "bounded");
    const response = [{ type: "text", text: JSON.stringify({ runId: run, tier: "bounded" }) }];
    const r = runHook("post-tool-use", JSON.stringify(runStartPayload(repo, response)));
    expect(json(r.stdout).hookSpecificOutput).toEqual({
      hookEventName: "PostToolUse",
      additionalContext: `AOS: this session is bound to run ${run} (bounded). Gates apply from now on.`,
    });
  });

  test("CLAUDE_PROJECT_DIR finds the binding after the shell leaves the repo", () => {
    const run = bindRun();
    at({ root: repo, run }, "verify");
    const outside = tmpDir();
    try {
      const push = payload("pre-tool-use-bash-true", repo, { command: `git -C ${repo} push`, top: { cwd: outside } });
      expect(runHook("pre-tool-use", JSON.stringify(push))).toEqual({ stdout: "", code: 0 });
      const out = json(runHook("pre-tool-use", JSON.stringify(push), { CLAUDE_PROJECT_DIR: repo }).stdout).hookSpecificOutput;
      expect(out.permissionDecision).toBe("deny");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a failed test run is recorded from PostToolUseFailure", () => {
    const run = bindRun();
    at({ root: repo, run }, "build");
    expect(runHook("post-tool-use-failure", JSON.stringify(payload("post-tool-use-failure-bash-test-fail", repo)))).toEqual({ stdout: "", code: 0 });
    const ev = state({ root: repo, run }).evidence.at(-1);
    expect(ev).toMatchObject({ kind: "command", role: "test", exitCode: 1, provenance: "observed" });
  });

  test("a masked failing test run reaches the model next to the tool result", () => {
    const run = bindRun();
    at({ root: repo, run }, "build");
    const r = runHook("post-tool-use-failure", JSON.stringify(payload("post-tool-use-failure-bash-test-fail", repo, { command: "bun test | tail -5" })));
    const out = json(r.stdout).hookSpecificOutput;
    expect(out.hookEventName).toBe("PostToolUseFailure");
    expect(out.additionalContext).toContain("hidden by a pipe");
  });

  test("Stop blocks with the open gaps", () => {
    const run = bindRun();
    at({ root: repo, run }, "build");
    const out = json(runHook("stop", JSON.stringify(payload("stop", repo))).stdout);
    expect(out.decision).toBe("block");
    expect(out.reason).toContain('No observed "test" run');
  });

  test("SessionStart after compaction re-injects the run", () => {
    const run = bindRun();
    const out = json(runHook("session-start", JSON.stringify(payload("session-start-compact", repo))).stdout).hookSpecificOutput;
    expect(out.hookEventName).toBe("SessionStart");
    expect(out.additionalContext).toContain(`Run id: ${run}`);
  });
});

// What Claude Code sends after the agent runs the scanner, built from payloads captured from a real session.
describe("the pqc-scan gate holds push at verify", () => {
  // A passing test run and an approved review are in place, so only the crypto requirement is open.
  function atVerify(): string {
    const run = bindRun();
    const loc = { root: repo, run };
    at(loc, "verify");
    testRun(loc, 0);
    review(loc);
    return run;
  }
  const push = () => runHook("pre-tool-use", JSON.stringify(payload("captured/pre-tool-use-bash-true", repo, { command: "git push origin main" })));
  const denied = (r: { stdout: string }) => json(r.stdout).hookSpecificOutput.permissionDecisionReason as string;
  function scan(command: string, exitCode: number, lastLine: string): { stdout: string; code: number | null } {
    if (exitCode === 0) {
      const response = { stdout: `${lastLine}\n`, stderr: "", interrupted: false, isImage: false, noOutputExpected: false };
      return runHook("post-tool-use", JSON.stringify(payload("captured/post-tool-use-bash-true", repo, { command, top: { tool_response: response } })));
    }
    const error = `Exit code ${exitCode}\nPQC-f1317b8e app/client.py:5 certificate or host key verification disabled fix-now\n${lastLine}`;
    return runHook("post-tool-use-failure", JSON.stringify(payload("captured/post-tool-use-failure-bash-exit3", repo, { command, top: { error } })));
  }
  const PASS = "pqc-scan gate: PASS (0 new P1 findings since main 1a2b3c4)";
  const FAIL = "pqc-scan gate: FAIL (1 new P1 finding since main 1a2b3c4)";

  test("push names the scan it is waiting for", () => {
    atVerify();
    expect(denied(push())).toContain("pqc-scan --gate");
  });

  test("a passing scan from the repository root is recorded as observed and unlocks push", () => {
    const run = atVerify();
    expect(scan("pqc-scan --gate", 0, PASS)).toEqual({ stdout: "", code: 0 });
    expect(state({ root: repo, run }).evidence.at(-1)).toMatchObject({
      kind: "command", role: "crypto", command: "pqc-scan --gate", exitCode: 0, masked: false, exact: true, provenance: "observed",
    });
    expect(push()).toEqual({ stdout: "", code: 0 });
  });

  test("a scan that finds new fix-now cryptography keeps push blocked", () => {
    const run = atVerify();
    expect(scan("pqc-scan --gate", 2, FAIL)).toEqual({ stdout: "", code: 0 });
    expect(state({ root: repo, run }).evidence.at(-1)).toMatchObject({ role: "crypto", exitCode: 2 });
    expect(denied(push())).toContain('"crypto" run exited 2');
  });

  test("a piped scan is masked and does not unlock push", () => {
    atVerify();
    expect(json(scan("pqc-scan --gate | tail -1", 0, PASS).stdout).hookSpecificOutput.additionalContext).toContain("hidden by a pipe");
    expect(denied(push())).toContain("hidden by a pipe");
  });

  test("pqc-scan --help records nothing and does not unlock push", () => {
    const run = atVerify();
    const before = state({ root: repo, run }).evidence.length;
    scan("pqc-scan --help", 0, "usage: pqc-scan [-h]");
    expect(state({ root: repo, run }).evidence.length).toBe(before);
    expect(denied(push())).toContain("pqc-scan --gate");
  });

  test("a scan run by its full path is recorded but does not count while the oracle is frozen", () => {
    const run = atVerify();
    const r = scan(`${repo}/bin/pqc-scan --gate`, 0, PASS);
    expect(json(r.stdout).hookSpecificOutput.additionalContext).toContain("does not count while the oracle is frozen");
    expect(state({ root: repo, run }).evidence.at(-1)).toMatchObject({ role: "crypto", exitCode: 0, exact: false });
    expect(denied(push())).toContain("pqc-scan --gate");
  });
});

describe("malformed payloads", () => {
  // Missing session_id: normalize rejects it, so only the raw cwd, the project dir, and the command are known.
  const malformedPush = (cwd?: string) => JSON.stringify({ ...(cwd === undefined ? {} : { cwd }), tool_input: { command: "git push" } });

  test("a malformed payload with git push fails closed where AOS has state", () => {
    startRun(repo, "bounded");
    const r = runHook("pre-tool-use", malformedPush(join(repo, "src")));
    expect(r.code).toBe(0);
    const out = json(r.stdout).hookSpecificOutput;
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toContain("aos doctor");
  });

  test("a malformed push is denied when only the project dir has AOS state", () => {
    startRun(repo, "bounded");
    const out = json(runHook("pre-tool-use", malformedPush(), { CLAUDE_PROJECT_DIR: repo }).stdout).hookSpecificOutput;
    expect(out.permissionDecision).toBe("deny");
  });

  test("a malformed push passes through in a repo AOS never touched", () => {
    expect(runHook("pre-tool-use", malformedPush(repo), { CLAUDE_PROJECT_DIR: repo })).toEqual({ stdout: "", code: 0 });
    expect(runHook("pre-tool-use", malformedPush())).toEqual({ stdout: "", code: 0 });
    expect(existsSync(join(repo, ".aos"))).toBe(false);
  });

  test("a malformed payload otherwise passes through", () => {
    expect(runHook("pre-tool-use", "not json")).toEqual({ stdout: "", code: 0 });
    expect(runHook("pre-tool-use", '{"tool_input":{"command":"ls"}}')).toEqual({ stdout: "", code: 0 });
    expect(runHook("stop", '{"tool_input":{"command":"git push"}}')).toEqual({ stdout: "", code: 0 });
  });

  test("a parse or normalize failure is logged in the existing .aos it was found in", () => {
    startRun(repo, "bounded");
    runHook("pre-tool-use", malformedPush(join(repo, "src")));
    expect(readFileSync(join(repo, ".aos/hook-errors.log"), "utf8")).toMatch(/ pre-tool PayloadError: hook payload has no session_id\n$/);
  });

  test("a parse failure where AOS has no state is not logged and creates nothing", () => {
    runHook("pre-tool-use", malformedPush(repo), { CLAUDE_PROJECT_DIR: repo });
    runHook("pre-tool-use", "not json", { CLAUDE_PROJECT_DIR: repo });
    expect(existsSync(join(repo, ".aos"))).toBe(false);
  });

  test("an empty stdin passes through", () => {
    expect(runHook("pre-tool-use", "")).toEqual({ stdout: "", code: 0 });
  });
});

describe("capture", () => {
  test("AOS_HOOK_CAPTURE_DIR receives the raw payload", () => {
    const dir = join(tmpDir(), "captures");
    try {
      const raw = JSON.stringify(payload("pre-tool-use-write", repo));
      expect(runHook("pre-tool-use", raw, { AOS_HOOK_CAPTURE_DIR: dir })).toEqual({ stdout: "", code: 0 });
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/pre-tool-use/);
      expect(readFileSync(join(dir, files[0]!), "utf8")).toBe(raw);
      if (process.platform !== "win32") {
        expect(statSync(dir).mode & 0o077).toBe(0);
        expect(statSync(join(dir, files[0]!)).mode & 0o077).toBe(0);
      }
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });
});
