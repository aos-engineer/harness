// Hosts with a code mode run tool calls from a script, so an edit can land while a test command is still
// running. The run then proves nothing about the tree it ended on, and these tests keep it from counting.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { evaluateGate } from "../../src/gates/evaluate.ts";
import { handleHook } from "../../src/hooks/handle.ts";
import type { HookDecision, HookInput, RunLocation } from "../../src/types.ts";
import { tmpDir, tmpGitRepo, writeFile } from "../helpers.ts";
import { ALLOW, at, bashTool, bound, events, fp, input, lastEvidence, startRun, state, writeTool } from "./helpers.ts";

const OVERLAPPED =
  'AOS: files were edited while this "test" run was in progress, so it does not count. Wait for the edits to finish, then run it again.';

let repo: string;
let loc: RunLocation;

function setUp(dir: string): void {
  repo = dir;
  const run = startRun(repo, "bounded");
  loc = { root: repo, run };
  bound(repo, run);
  at(loc, "build");
}
beforeEach(() => setUp(tmpGitRepo()));
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const hook = (p: Partial<HookInput>): HookDecision => handleHook(input({ cwd: repo, ...p }));

const startTest = (call: string | null, command = "bun test") => hook({ event: "pre-tool", call, tool: bashTool(command) });
const endTest = (call: string | null, exitCode = 0) =>
  hook({ event: exitCode === 0 ? "post-tool" : "post-tool-failure", call, tool: bashTool("bun test"), result: { exitCode, output: "1 pass\n", raw: {} } });
const startEdit = (call: string, path: string) => hook({ event: "pre-tool", call, tool: writeTool(path) });
const endEdit = (call: string, path: string) => hook({ event: "post-tool", call, tool: writeTool(path), result: { exitCode: null, output: "", raw: {} } });

/** The build gate's gap for the test role, or null when an observed run satisfies it. */
const testGap = () => {
  const s = state(loc);
  return evaluateGate(s, "build", { fingerprint: fp(loc), weak: !s.git }).gaps.find((g) => g.requirement === "command:test") ?? null;
};

describe("a test run that an edit overlaps", () => {
  test("does not count, and the agent is told at once", () => {
    expect(startTest("t1")).toEqual(ALLOW);
    startEdit("e1", "src/a.ts");
    writeFile(repo, "src/a.ts", "export const a = 2;\n");
    endEdit("e1", "src/a.ts");
    expect(endTest("t1")).toEqual({ kind: "allow", notice: OVERLAPPED });
    expect(testGap()).toMatchObject({ kind: "stale" });
  });

  // The edit's own hook is a separate process, so the log can hear about the edit after the run ended.
  test("does not count when the edit is logged after the run", () => {
    startEdit("e1", "src/a.ts");
    startTest("t1");
    writeFile(repo, "src/a.ts", "export const a = 2;\n");
    endTest("t1");
    endEdit("e1", "src/a.ts");
    expect(testGap()).toMatchObject({ kind: "stale" });
  });

  test("does not fail the gate either, since the failure may belong to neither tree", () => {
    startTest("t1");
    writeFile(repo, "src/a.ts", "export const a = 2;\n");
    endEdit("e1", "src/a.ts");
    endTest("t1", 1);
    expect(testGap()).toMatchObject({ kind: "stale" });
  });

  test("counts once it is run again on its own", () => {
    startTest("t1");
    writeFile(repo, "src/a.ts", "export const a = 2;\n");
    endEdit("e1", "src/a.ts");
    endTest("t1");
    startTest("t2");
    expect(endTest("t2")).toEqual(ALLOW);
    expect(testGap()).toBeNull();
  });

  test("does not count outside git, where edits are the only fingerprint", () => {
    rmSync(repo, { recursive: true, force: true });
    setUp(tmpDir("aos-plain-"));
    startTest("t1");
    writeFile(repo, "src/a.ts", "export const a = 2;\n");
    endEdit("e1", "src/a.ts");
    expect(endTest("t1")).toEqual({ kind: "allow", notice: OVERLAPPED });
    expect(testGap()).toMatchObject({ kind: "stale" });
  });
});

describe("a test run that still counts", () => {
  test("when nothing was edited while it ran", () => {
    startTest("t1");
    expect(endTest("t1")).toEqual(ALLOW);
    expect(testGap()).toBeNull();
  });

  // A suite may write a snapshot or a report that git does not ignore. No agent edit is involved.
  test("when the tests themselves changed the tree", () => {
    endEdit("e0", "src/a.ts");
    startTest("t1");
    writeFile(repo, "report.xml", "<ok/>\n");
    expect(endTest("t1")).toEqual(ALLOW);
    expect(testGap()).toBeNull();
  });

  test("when the overlapping edit left the tree as it was", () => {
    startTest("t1");
    endEdit("e1", "src/a.ts");
    expect(endTest("t1")).toEqual(ALLOW);
    expect(testGap()).toBeNull();
  });

  test("when two runs overlap each other", () => {
    startTest("t1");
    startTest("t2");
    expect(endTest("t2")).toEqual(ALLOW);
    expect(endTest("t1")).toEqual(ALLOW);
    expect(testGap()).toBeNull();
  });

  test("when the host gives its calls no id, as before", () => {
    startTest(null);
    expect(endTest(null)).toEqual(ALLOW);
    expect(testGap()).toBeNull();
  });
});

describe("what a started run leaves in the log", () => {
  test("one event with the tree it started on, cleared from the state when it ends", () => {
    const before = fp(loc);
    startTest("t1");
    expect(events(loc).at(-1)).toMatchObject({ type: "command.started", data: { call: "t1", role: "test", fingerprint: before } });
    expect(state(loc).running).toEqual({ t1: { fingerprint: before, changes: 0 } });
    endTest("t1");
    expect(lastEvidence(loc)).toMatchObject({ call: "t1" });
    expect(state(loc).running).toEqual({});
  });

  test("nothing for a command with no role, a denied command, or a call with no id", () => {
    const n = events(loc).length;
    startTest("t1", "ls");
    startTest(null);
    expect(events(loc).length).toBe(n);
    expect(startTest("t2", "bun test && git push").kind).toBe("deny");
    expect(events(loc).map((e) => e.type)).not.toContain("command.started");
  });
});
