# AOS for Claude Code

This plugin runs AOS inside Claude Code. You hand Claude a piece of work with `/aos:run`, and AOS splits it into stages that each end at a gate. For a bounded change that is design, build, and verify. A gate passes only on evidence: test runs AOS watched Claude run, reviews Claude records, and approvals only you can give, from your own terminal. Until the gate passes, the stage's limits hold. In design, Claude's file-edit tools can write only specs (shell commands are not scope-checked), a stop with work left sends Claude back to it, and `git push` waits for verify.

The plugin does this with Claude Code's own extension points. MCP tools let Claude start a run, advance it, and record what it did. Hooks check every Bash command and file edit before it runs, observe test runs and edits after they finish, re-inject the run's state when a session starts or is compacted, and decide whether Claude may stop. Every change to a run is appended to a hash-chained log under `.aos/runs/<run>/`, so an edit that breaks a run's chain is detectable and its gate verdicts can be re-derived from the log. Sessions with no run see none of this: an unbound session costs one lookup per hook and is otherwise untouched.

AOS is a guardrail for a cooperating agent, not a security boundary. [What AOS does not defend](#what-aos-does-not-defend) says exactly where it stops.

The full documentation is in [`docs/1.0`](../../docs/1.0/): [getting started](../../docs/1.0/getting-started.md), [concepts](../../docs/1.0/concepts.md), the [CLI](../../docs/1.0/cli.md) and [MCP tool](../../docs/1.0/mcp-tools.md) references, [packs](../../docs/1.0/packs.md), the [security model](../../docs/1.0/security.md), and [troubleshooting](../../docs/1.0/troubleshooting.md).

## Install

You need Claude Code 2.1.295 or newer, which the Bash guard's fail-closed setting (`onFailure: "block"`) needs, [Bun](https://bun.sh) 1.3.11 or newer on `PATH`, git, and python3 3.9 or newer, which the reference pack's verify gate needs to run `pqc-scan`. The reference pack's stages name skills from the [superpowers](https://github.com/obra/superpowers) plugin; install it so Claude can load them.

Install the plugin in Claude Code:

```
/plugin install aos --marketplace aos-engineer/harness
```

Or in two steps, `/plugin marketplace add aos-engineer/harness` then `/plugin install aos@aos-harness`. From a shell: `claude plugin marketplace add aos-engineer/harness` then `claude plugin install aos@aos-harness --scope user`. To pin a release instead of following `main`, add the marketplace as `aos-engineer/harness#v1.0.0-next.0`. Start a new session afterwards so the hooks and the MCP server load.

The plugin is self-contained: `dist/` holds the bundled hook and MCP entry points, and `pack/` holds a copy of the reference pack. `bin/aos.sh` runs them under Bun; without Bun it steps aside, hooks pass through, and each new session says why AOS is off.

`skills/pqc-readiness` is the [pqc-readiness](https://github.com/aos-engineer/pqc-readiness) skill, vendored verbatim at the commit that `pqc-readiness.pin.json` records with a sha256 per file, and a test fails when a vendored file no longer matches its pin. Claude Code puts `bin/` on the Bash tool's `PATH`, so `bin/pqc-scan` lets Claude run the skill's scanner as `pqc-scan --gate`, the command the verify gate asks for. To move to another commit, run `bun run scripts/vendor-pqc-readiness.ts <clone> <commit>` from a checkout and commit the result.

Then install the human-side CLI and prepare your project:

```bash
npm install -g aos-harness@next           # or: bun add -g aos-harness@next

cd /path/to/your/project
echo ".aos/" >> .gitignore                # run logs are AOS's records, not your project's
aos doctor
```

`aos doctor` checks Bun, git, Python, Claude Code, the pack, its bound skills, session bindings, and every run log.

### From a checkout

To work on the plugin itself, run it from a clone with `claude --plugin-dir /path/to/harness/hosts/claude-code`. That runs the committed bundles in `dist/`; set `AOS_PLUGIN_SOURCE=1` to run the TypeScript sources in `bin/` instead, which needs `bun install` in the clone. [CONTRIBUTING.md](../../CONTRIBUTING.md) covers rebuilding the bundles.

## First run

In Claude Code:

```
/aos:run add a --shout flag to greet
```

1. Claude starts a run and tells you the tier and why. A brief with no spike or architectural signal is `bounded`.
2. **Design.** Claude may write only under `docs/specs/`. It presents the design, requests approval, and stops.
3. **You approve** from your own terminal: `aos approve <run> design`. It shows the request Claude filed and asks you to type the stage name. Then tell Claude to continue.
4. **Build.** Claude writes the change and runs the tests. AOS records the exit code of the test command itself, so a run piped through `tail` or chained with `|| true` does not count, and Claude is told to run it again on its own. A failing run sends Claude back to fix it.
5. **Verify.** Claude runs `pqc-scan --gate`, reviews the change, and records the review. Push and `gh pr create` stay blocked until the tests pass, the scan passes, and an approved review exists, all at the current tree. The scan fails only on fix-now cryptography the change adds, never on what the repository already had. An edit after any of them makes it stale.

A spike (`/aos:run spike: can we ...`) has two stages: frame, where you approve the question and the probe before any file is written, and probe, where Claude may write and commit anything. Spike code can never be pushed or opened as a pull request.

## The commands

In Claude Code, `/aos:run <request>` starts a run or continues the session's active one.

In your terminal:

| Command | What it does |
|---|---|
| `aos approve <run> [stage] [--reason "..."]` | Approve the pending request for the run's current stage. |
| `aos approve <run> [stage] --deny --reason "..."` | Deny it. Claude revises from the reason. |
| `aos status [run] [--json]` | List runs, or show one run's stage, gate, and open gaps. Either way it verifies each log first. |
| `aos doctor [--pack <dir>]` | Check the toolchain, the pack, its skills, session bindings, and every run's hash chain. |
| `aos run cancel <run> --reason "..."` | End a run and release its sessions, so they go back to pass-through. |

Each takes `--root <path>` when the runs live in another checkout. `aos approve` and `aos run cancel` are human-only: they need an interactive terminal, which Claude's Bash tool does not have, they refuse when Claude Code's environment variables show an agent's shell started them, and in a session bound to a run the Bash guard refuses them outright. The [CLI reference](../../docs/1.0/cli.md) lists every flag and exit code.

The MCP tools Claude uses are `aos_run_start`, `aos_status`, `aos_gate_check`, `aos_stage_advance`, `aos_task_add`, `aos_task_complete`, `aos_evidence_record`, and `aos_request_approval`. None of them can approve, cancel, lower a tier, or record a test run: evidence recorded through MCP is always marked as claimed, and only the hooks record observed evidence.

## Tiers and what each enforces

The [feature-delivery pack README](../../packs/feature-delivery/README.md) has the full tables: stages, write scopes, gates, bound skills, and which actions each tier allows.

## How the hooks behave

| Hook | Does | When the hook itself fails |
|---|---|---|
| PreToolUse, Bash | Refuses human-only `aos` commands and anything touching `.aos/`; applies the pack's commit, push, PR, and deploy policies. | Fails closed. The Bash entry sets `onFailure: "block"`, so a hook process that fails blocks the command. A kernel error, including a run log that fails verification, denies push, PR create, and deploy and allows the rest. |
| PreToolUse, Write, Edit, MultiEdit, NotebookEdit | Checks the path against the stage's write scope and refuses `.aos/`. | Fails open, so a hook bug never stops ordinary editing. |
| PostToolUse, PostToolUseFailure | Records test runs, file edits, and skill use as observed evidence. After `aos_run_start`, binds the session to the new run. | Records nothing. |
| SessionStart | In a bound session, re-injects a short run summary on resume and compaction. After startup, `/clear`, or a fork the session id is new and unbound, so it says instead when a run is active that this session is not bound to. | Says nothing. |
| Stop | While a gap Claude can close remains, blocks the stop and hands the gaps back. Never blocks while only you can act, and never twice in a row for the same gaps in a prompt. After 20 blocked stops (the pack's iteration budget) it lets Claude stop. | Allows the stop. |

The hooks work the same in Claude Code's [Code Mode](https://code.claude.com/docs/en/code-mode), checked live on 2.1.358: every Bash, file, Skill, and MCP call a script makes fires them under its usual tool name. A script can edit files while its tests run, and AOS does not count such a run. Code Mode refuses a call whose PreToolUse hook times out, so there a timed-out file-edit hook blocks the edit instead of allowing it.

An allowed tool call prints nothing, so your own permission prompts still apply: AOS never approves a tool call on your behalf. Hook errors go to `.aos/hook-errors.log`, which `aos doctor` reports.

Each hook starts a new Bun process. The table shows one local run of `bun run scripts/bench-hook.ts --bundle --n 40` on Apple Silicon with Bun 1.4.5, 545 tracked files and 76 test files in the oracle. All eight scenarios produced the expected decisions with no hook errors.

| Hook | Median | p95 |
|---|---:|---:|
| Unbound Bash pass-through | 21.3 ms | 23.4 ms |
| In-scope write | 22.7 ms | 26.6 ms |
| Bound Bash `ls` | 23.3 ms | 28.6 ms |
| Start a test run | 66.4 ms | 70.6 ms |
| Record a test run | 66.0 ms | 69.0 ms |
| Block a write to a frozen test | 27.4 ms | 29.8 ms |
| Check a push against frozen tests | 84.2 ms | 88.1 ms |
| Record a test run with frozen tests | 82.6 ms | 86.1 ms |

Every scenario met the 100 ms p95 target in this run. Starting and recording a test run each fingerprint the working tree. Once the oracle is frozen, test runs and pushes that evaluate the gate also re-hash the files in the oracle. These timings vary with repository size and machine load.

## What AOS does not defend

AOS stops lazy or accidental bypass by an agent that is trying to follow the process. It does not stop an agent that is working against it.

- **Hooks are not a security boundary.** They see the tool calls Claude Code reports to them, and nothing else.
- **An agent with shell access can get around the log.** It can write `.aos/` through a process the hooks cannot see, such as a script or an interpreter, or rebuild the whole hash chain and snapshot. The chain detects edits that break it, and every hook call verifies and replays it rather than trusting `state.json`, but it is not signed, so a process that rewrites the whole log consistently is not detected. Defending against that needs an anchor outside the agent's reach: host sandboxing, CI verification of exported runs, or signed attestations.
- **Bash writes are not checked against write scopes.** Scopes apply to the file-edit tools only. The tree fingerprint still sees what a shell command changed, so evidence recorded before the change goes stale.
- **The shell guards are best-effort text analysis.** They split a command line the way a shell would and follow `bash -c`, `eval`, scripts a shell reads from a heredoc, herestring, or pipe, wrappers, substitutions, and aliases defined on the same line with `git -c alias.NAME=...`, match command words in any letter case, and judge a command word or subcommand that comes from a variable by the words around it, but they never expand variables or run anything. Commands run through `xargs`, `watch`, or `find -exec`, aliases saved earlier with `git config`, `--config-env` aliases, interpreter one-liners that push, and script files are not seen.
- **Redaction is best-effort by format.** A test run's output is kept as a digest plus a redacted 4,096-byte tail. Redaction recognizes common key, token, and personal-data formats; a secret in any other format is kept as printed.
- **The human-only checks stop lazy bypass, not a determined one.** `aos approve` and `aos run cancel` refuse in an agent session and without a terminal, but a process can clear the variables they check and allocate a pseudo-terminal. The run log records who decided and why.
- **Changes made outside the file tools while the tests run can ride on that run's pass.** AOS sets aside a run that a file-tool edit overlapped, but it cannot tell what a shell command, or you in your own editor, changed from the tests' own output.
- **Review evidence is claimed by the agent.** AOS records the review Claude reports; it does not verify that the review happened.
- **The crypto gate sees only what a static scan of the repository can.** It cannot see deployed certificates or runtime settings, and a finding marked `accepted-risk` in `pqc/triage.json` does not fail it. Claude is told never to edit that file to pass the gate; nothing enforces it.

The [security model](../../docs/1.0/security.md) has the complete list, including how each hook fails.

## Known limits in this release

- **Payload shapes come from fixtures.** The contract tests run against payloads captured from a real Claude Code session, including the `aos_run_start` response that session binding reads and the Bash success shape, plus docs-derived fixtures for cases a capture has not covered yet, such as SessionStart after compaction. A Claude Code upgrade can change a shape. The plugin rejects a payload it cannot read rather than guessing, so a changed shape fails safe, but it can stop binding or observing. Re-capture after upgrading; `tools/README.md` describes how.
- **Only the session that started a run is gated.** Calling `aos_run_start` binds the calling session to the run, and nothing else binds one. Its subagents are gated too: a subagent's tool calls carry the parent session id, which a live session confirmed, and the evidence they produce records which agent it came from. Any other session in the same repository is not gated, including a second terminal and a session after `/clear` or a fork, which gets a new session id: write scopes, action policies, the `aos approve` refusal, and the `.aos/` guard do not apply there. SessionStart in such a session names the active run, and Claude then tells you, does not continue the old run, and asks whether you want to end it (you run `aos run cancel <run> --reason "..."` in your own terminal) and start a new run in this session.
- **The installed plugin always uses its bundled reference pack.** A run records its pack when it starts, and only the plugin's MCP server chooses it, from `AOS_PACK`, which `.mcp.json` pins to `pack/`. A custom pack needs a local copy of the plugin with `AOS_PACK` pointed at your pack, run with `claude --plugin-dir`; [packs](../../docs/1.0/packs.md#using-a-custom-pack-with-the-claude-code-plugin) has the steps. Registering `aos mcp` as a separate server is not gated, because the hooks bind only on the plugin's own `aos_run_start`.
- **The iteration budget lets Claude stop when it runs out;** it does not block further tool calls.
- **Not in this release:** context packets for subagents, a structured decision tool, waivers, `aos run pause`, budgets beyond iterations (wall time, tool calls, cost), raising the tier mid-run, the architectural tier (a brief that classifies as architectural is refused, with the reason), rejoining a run from a new session, a status line, an agent reviewer, a `pre-push` git hook backstop, selecting a pack for the installed plugin, `aos pack add` and a pack lockfile, pack overlays, Codex and Pi hosts, headless runs, and an `aos hook` CLI command.
