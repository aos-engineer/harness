// PostToolUse and PostToolUseFailure: the only place observed evidence comes from. Role-matched commands
// become command evidence, file writes become worktree changes, and skill calls become skill evidence.
// It runs on completed runs too, so a test run after completion can still block or re-open a push.
import { overlapped } from "../gates/evaluate.ts";
import { matchRole } from "../shell/match.ts";
import { captureOutput, redact } from "../shell/redact.ts";
import type { CommandEvidence, Evidence, HookDecision, HookTool, SkillEvidence } from "../types.ts";
import { ulid } from "../util/ulid.ts";
import { allow, type HookContext } from "./context.ts";
import { rootRelative } from "./paths.ts";

const MASKED_TEXT = "AOS: this test run's exit status was hidden by a pipe or chain, so it does not count as evidence. Re-run the test command on its own.";
const NO_EXIT_CODE_TEXT =
  "AOS: this test run produced no exit code (it was backgrounded, interrupted, or timed out), so it does not count. Run the test command in the foreground on its own.";

/**
 * Before an allowed command runs. A code mode script can edit files while a test command is still running, so
 * the tree a role's command starts on is logged, and its evidence is compared with it at the end. A masked run
 * never counts, and a call the host gives no id cannot be matched to its end.
 */
export function observeStart(ctx: HookContext): void {
  const { call, tool } = ctx.input;
  if (call === null || tool?.kind !== "bash" || tool.command === null) return;
  const hit = matchRole(tool.command, ctx.state.pack.roles);
  if (hit === null || hit.masked) return;
  ctx.append([{ type: "command.started", actor: ctx.actor, data: { call, role: hit.role, fingerprint: ctx.tree().fingerprint } }]);
}

export function observe(ctx: HookContext): HookDecision {
  const tool = ctx.input.tool;
  const succeeded = ctx.input.event === "post-tool";
  switch (tool?.kind) {
    case "bash":
      return observeCommand(ctx, tool);
    case "write":
      return succeeded ? observeWrite(ctx, tool) : allow();
    case "skill":
      return succeeded ? observeSkill(ctx, tool) : allow();
    default:
      return allow();
  }
}

function observeCommand(ctx: HookContext, tool: HookTool): HookDecision {
  if (tool.command === null) return allow();
  const hit = matchRole(tool.command, ctx.state.pack.roles);
  if (hit === null) return allow();
  const result = ctx.input.result;
  const exitCode = result?.exitCode ?? null;
  // A backgrounded, interrupted, or timed-out run has no status to judge. Recording it would add a
  // failure the agent did not cause, so it is skipped and the agent is told how to get a real one.
  if (!hit.masked && exitCode === null) return allow(NO_EXIT_CODE_TEXT);
  const evidence: CommandEvidence = {
    ...observed(ctx),
    kind: "command",
    role: hit.role,
    command: redact(tool.command),
    masked: hit.masked,
    // A pipe or chain reports some other command's status, so a masked run never carries one.
    exitCode: hit.masked ? null : exitCode,
    ...captureOutput(result?.output ?? ""),
    ...sinceStart(ctx),
  };
  const stamp = frozen(ctx, hit.exact);
  record(ctx, { ...evidence, ...stamp });
  if (hit.masked) return allow(MASKED_TEXT);
  return allow(uncountedText(ctx, hit.role, stamp) ?? (overlapped(ctx.state, evidence) ? overlappedText(hit.role) : null));
}

const overlappedText = (role: string) =>
  `AOS: files were edited while this "${role}" run was in progress, so it does not count. Wait for the edits to finish, then run it again.`;

function sinceStart(ctx: HookContext): Pick<CommandEvidence, "call" | "moved"> & Partial<Pick<CommandEvidence, "changes">> {
  const { call } = ctx.input;
  const start = call === null ? undefined : ctx.state.running?.[call];
  if (call === null || start === undefined) return {};
  return ctx.tree().fingerprint === start.fingerprint ? { call } : { call, moved: true, changes: start.changes };
}

interface Stamp { exact?: boolean; oracle?: string }

// Freshness cannot see an ignored file, or anything outside git, so a run made while the oracle differed from
// the pin could look current once the edit is undone. The digest it ran against travels with the evidence.
// An exact command counts only from the run's root: the host keeps the shell's directory from an earlier
// `cd`, so another directory's test script could otherwise stand in for the root's.
function frozen(ctx: HookContext, exact: boolean): Stamp {
  if (ctx.state.oracle === undefined) return {};
  const atRoot = ctx.input.cwd !== "" && rootRelative(ctx.state.root, ctx.input.cwd) === "";
  const digest = ctx.tree().oracle?.().digest;
  return digest === undefined ? { exact: exact && atRoot } : { exact: exact && atRoot, oracle: digest };
}

// Said when the run is observed, so the agent does not wait for a gate to learn its run was set aside.
function uncountedText(ctx: HookContext, role: string, stamp: Stamp): string | null {
  const pin = ctx.state.oracle;
  if (pin === undefined) return null;
  if (stamp.exact !== true) {
    const listed = (ctx.state.pack.roles[role] ?? []).join(", ");
    return `AOS: this "${role}" run does not count while the oracle is frozen. Run one of ${listed} exactly as written, with nothing before or after it, from ${ctx.state.root}.`;
  }
  if (stamp.oracle !== pin.digest) {
    return `AOS: this "${role}" run does not count: the oracle differed from the one frozen when ${pin.stage} began. Put it back as it was frozen, then run the tests again.`;
  }
  return null;
}

function observeWrite(ctx: HookContext, tool: HookTool): HookDecision {
  if (tool.path === null) return allow();
  const rel = rootRelative(ctx.state.root, tool.path);
  if (rel === null) return allow();
  ctx.append([{ type: "worktree.changed", actor: ctx.actor, data: { path: rel, tool: tool.name } }]);
  return allow();
}

function observeSkill(ctx: HookContext, tool: HookTool): HookDecision {
  if (tool.skill === null) return allow();
  const evidence: SkillEvidence = { ...observed(ctx), kind: "skill", skill: tool.skill };
  record(ctx, evidence);
  return allow();
}

function observed(ctx: HookContext): { id: string; provenance: "observed"; fingerprint: string; changes: number; stage: string; agent: string | null } {
  const { state, input } = ctx;
  return { id: ulid(), provenance: "observed", fingerprint: ctx.tree().fingerprint, changes: state.changes, stage: state.current.stage, agent: input.agent };
}

function record(ctx: HookContext, evidence: Evidence): void {
  ctx.append([{ type: "evidence.recorded", actor: ctx.actor, data: evidence }]);
}
