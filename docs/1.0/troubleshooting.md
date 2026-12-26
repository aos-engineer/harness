# Troubleshooting

Most problems show up first in `aos doctor` or in a block message that already says what to do. This page covers the doctor report, the hook error log, the common block messages, and the situations where AOS is quietly not enforcing anything: Bun missing, or a session that is not bound to the run.

## Start with aos doctor

Run it in the project:

```bash
aos doctor
```

It checks Bun, git, Claude Code, whether `.aos/` is gitignored, the pack and its bound skills, every run's hash chain, every session binding, and the hook error log. Each finding is `OK`, `WARN`, or `FAIL`, with a fix where one applies, and the command exits 1 if anything failed. [The CLI reference](cli.md#aos-doctor) lists every check.

| Finding | What to do |
|---|---|
| `FAIL not running under Bun` or `bun ... is older than 1.3.11` | Install or upgrade Bun (`bun upgrade`). |
| `WARN Claude Code ... is older than 2.1.295` | Upgrade Claude Code. Older versions cannot block a command when the Bash hook process itself crashes. |
| `WARN not inside a git repository` | Run AOS in a git checkout. Outside git, freshness is a counter of file edits and cannot see shell changes. |
| `WARN .aos/ is not gitignored` | Add `.aos/` to `.gitignore` yourself. In a gated session the agent cannot, because its Bash guard refuses any command that names `.aos/`. |
| `FAIL pack at <dir> does not load` | Fix each listed issue. See [packs](packs.md). |
| `WARN bound skill <skill> is not installed` | Install the plugin that provides it, such as superpowers. Without it the agent follows the stage's written instructions. |
| `FAIL run <run>: log tampered or corrupt at seq <n>` | The run's gates and evidence cannot be trusted. Release its sessions with `aos run cancel <run> --reason "..."`, inspect `.aos/runs/<run>/log.jsonl`, then move the run's directory out of `.aos/runs` to retire it. An ended run with the same damage is a WARN. |
| `WARN run <run>: the log ends in <n> torn bytes` | Crash damage, not tampering. The next append saves the bytes as an artifact and drops them. |
| `WARN run <run>: state.json is at seq <a> but the log is at seq <b>` | Nothing; the snapshot is rebuilt on the next append. |
| `WARN run <run>: state.json does not match what the log replays to` | Nothing breaks: AOS decides from the log, never from the snapshot's contents, and the next append rewrites it. It appears after an AOS upgrade in the middle of a run, or after something edited the file; if you did not upgrade, find out what wrote to `.aos/`. |
| `FAIL session binding ... points at run <run>, which does not exist` (or fails verification) | `aos run cancel <run> --reason "..."` releases the binding. |
| `WARN .aos/hook-errors.log has <n> lines` | See [the hook error log](#the-hook-error-log). |

## The hook error log

When a hook or the run store fails, it appends one line to `.aos/hook-errors.log` in the run's repository and carries on with its fail-safe decision. Each line is a timestamp, the event, and the error with its causes:

```
2026-10-19T14:02:11.408Z pre-tool TreeError: git write-tree failed in /path/to/greeter: <git's message>
2026-10-19T14:05:40.117Z store run 01JB2Q4X7N5K8M3R6T9V0W1Y2Z: state.json not written (ENOSPC): <message>
```

Causes are chained with `<-`, so a wrapped git or filesystem error keeps its origin. Logging never creates `.aos/`: a failure in a project with no `.aos/` directory is not logged anywhere. A hook process that crashes or cannot start is not logged either, because no AOS code ran: Claude Code blocks the Bash call (`onFailure: "block"`) and the log stays empty. So if a Bash call was blocked and the log is empty, the hook process itself failed before any AOS code ran; run `aos doctor` to check the toolchain. (A missing Bun does not block anything: the launcher steps aside instead.)

`aos doctor` shows the last three lines. Fix the cause, then clear the file yourself (`: > .aos/hook-errors.log`); the agent cannot, because `.aos/` is off limits to it.

## Block messages

Every refusal starts with `AOS:` and says what to do. The agent sees these; so do you, in the transcript.

| Message | Meaning and fix |
|---|---|
| `AOS: push blocked: verify gate pending.` followed by gaps | The verify gate does not pass at the current tree. Close each gap: reach the verify stage, run the tests and `pqc-scan --gate` on their own, record an approved review. The same form appears for `pr_create`. |
| `AOS: stage "design" allows writes only under docs/specs/. Pass its gate with aos_stage_advance first.` | The file is outside the stage's write scope. Wait for the next stage, or write the design under `docs/specs/`. |
| `AOS: stage "frame" allows no file writes. Get its approval first (aos_request_approval).` | Spike frame writes nothing; the probe stage opens writes after approval. |
| `AOS: .aos/ is kernel-owned. Read run state with the aos_status tool.` | The command or path names `.aos/`, in any letter case, or uses a glob or brace list that would expand to it (`.a*`, `.*`, `.{aos,git}`). The agent reads run state through `aos_status`; you can use `aos status`. |
| ``AOS: `aos approve` is a human-only command. Ask the human to run it in their own terminal.`` | Run the command yourself, in a real terminal. The same applies to `aos run cancel`. |
| `AOS: commit is allowed only in stages build, verify; the current stage is design.` | Commits open in build. |
| `AOS: push is not allowed in a spike run. Spike code is throwaway by design; start a bounded run to build it for real.` | Spike code never leaves the machine. Start a bounded run for the real change. |
| `AOS: deploy is not allowed in a bounded run.` | Deploy is never allowed inside a run. Deploy outside the session, through your normal release process. |
| ``AOS error, run `aos doctor`: <cause>`` | AOS itself failed, so push, PR create, and deploy are denied until it is fixed. Run `aos doctor` and read the hook error log. |

`aos approve` and `aos run cancel` refuse to run from an agent's shell. If you see `aos approve must be run by a person in their own terminal. This shell belongs to an agent session (CLAUDECODE is set).`, the command ran in a shell that carries a Claude Code session's variables, such as Claude's Bash tool. If you see `aos approve needs an interactive terminal (TTY).`, it ran without a terminal. Run it from a terminal outside Claude Code.

## A symlink under .aos/

```
aos: AOS refuses to write through the symlink .aos/runs/<run>; remove it and rerun
```

AOS will not write through a symlink at `.aos` or anywhere under it, because a link there could send the run's records somewhere else. Look at what the link points to and why it is there, remove it, and rerun the command. In a hook, the same refusal is a kernel error: push, PR create, and deploy are denied with `AOS error, run \`aos doctor\`: ...` until the link is gone, and the error is logged where possible. Through an MCP tool it comes back as an `internal:` error.

## A test run did not count

| Notice | Fix |
|---|---|
| `AOS: this test run's exit status was hidden by a pipe or chain, so it does not count as evidence. Re-run the test command on its own.` | Run `bun test`, not `bun test \| tail`, `bun test \|\| true`, `cd app; bun test`, or several commands on separate lines. `&&` before or after is fine: `cd app && bun test`. In a Claude Code Code Mode script, `.env({...})` puts an `export ...;` in front of the command, which hides the status too. |
| `AOS: this test run produced no exit code (it was backgrounded, interrupted, or timed out), so it does not count. Run the test command in the foreground on its own.` | Run it in the foreground and let it finish. In a code mode script, drop the timeout option: past it, the command goes to the background. |
| `AOS: files were edited while this "test" run was in progress, so it does not count. Wait for the edits to finish, then run it again.` | A script or a parallel agent edited files during the run. In a script, `await` the edits first, then the tests. |
| Gap: `No observed "test" run at the current tree. Run one of: ...` | The command must start with one of the listed prefixes. A test command the pack does not list, such as `npx vitest`, plays no role; add it to the pack's `test` role. |
| Gap: `The last observed "test" run predates the current tree (...). Re-run it.` | Something changed since the last run. Run the tests again. |

## The pqc-scan gate fails

The reference pack's verify gate needs `pqc-scan --gate` to exit 0 at the current tree. Its last line is the verdict, such as `pqc-scan gate: FAIL (1 new P1 finding since origin/main 9c2e41a)`. Each other line names one new finding as `<id> <path>:<line> <algorithm> <status>`, except a line that starts `copies of the pqc-readiness skill not scanned:`, which names the copies of the skill inside the repository that the scan skipped (their detection tables name weak algorithms on purpose).

| Symptom | Meaning and fix |
|---|---|
| Gap: `The last observed "crypto" run exited 2. Fix the failures and re-run it.` | The change adds fix-now (P1) cryptography. Fix each listed finding; the `aos:pqc-readiness` skill explains it and the safe replacement. If you decide to accept the risk, record that yourself in `pqc/triage.json` (the [pqc-readiness README](https://github.com/aos-engineer/pqc-readiness) has the format). The verify instructions tell the agent never to edit that file to get past the gate. |
| `pqc-scan: python3 is not on PATH. Install Python 3.9 or newer, then run pqc-scan again.` (exit 1) | Install Python 3.9 or newer. `aos doctor` checks it. |
| `pqc-scan: command not found` | The plugin's `bin/` is not on the Bash tool's `PATH`. Update the plugin and start a new session. Outside the Claude Code plugin, put the scanner on `PATH` yourself. |
| The last line says `against an empty baseline: ...` | The scanner found nothing to compare with, so every finding counts as new, including debt the repository already had. A shallow clone gives `HEAD and origin/main share no history in this clone (fetch with depth 0)`: run `git fetch --unshallow`. `no base branch` means none of `origin/HEAD`, `origin/main`, `origin/master`, `main`, or `master` exists: fetch the remote. `no commits yet` and `not a git repository` are what they say. |
| Committed changes are not reported | The gate compares with the merge base of `HEAD` and the first base branch that exists. On `main` with no remote-tracking branch, that base is `HEAD` itself, so only uncommitted changes count. Fetch the remote so `origin/main` exists. |
| A scan ran but the gap still asks for one | A piped run (`pqc-scan --gate \| tail -1`) is masked. Once the oracle is frozen, `/path/to/pqc-scan --gate` and `cd app && pqc-scan --gate` are recorded but do not count. Run `pqc-scan --gate` alone from the repository root. |

## The agent will not stop, or stops too soon

The Stop hook sends the agent back when it tries to stop with gaps it can close. It never sends the same gaps back twice in a row within a prompt, never while only you can act, and at most 20 times per run in the reference pack.

| Message | Meaning |
|---|---|
| `AOS: stop blocked: <stage> gate <verdict>.` then gaps, then `Keep working on the gaps above.` | The agent is sent back to work. |
| `AOS: waiting on the human.` | Only you can act. Usually an approval: run the `aos approve` command shown. |
| `AOS: no progress on these gaps since the last nudge, so handing back to you:` | The agent stopped with gaps open. Read them, then prompt it again or step in. |
| `AOS: iteration budget used (20/20). Open gaps:` | The run's budget for blocked stops is spent. The agent may now stop with gaps open; gates still hold. |

## Bun is not on PATH

The plugin's launcher steps aside when it cannot find Bun. Hooks allow every tool call, and each new session starts with this note to the agent:

```
AOS is installed but Bun is not on PATH, so AOS gates are off in this session. Tell the user: install Bun (https://bun.sh), then restart Claude Code.
```

The MCP server exits with `AOS needs Bun (https://bun.sh) on PATH; the AOS MCP server cannot start without it.`, so the `aos_*` tools are unavailable.

Install Bun 1.3.11 or later, make sure it is on the `PATH` that Claude Code starts with, and restart Claude Code. `aos doctor` also needs Bun, so a working `aos doctor` in the same environment is a good check.

## The session is not bound to the run

Gates apply only in the session that started the run (and its subagents). A session that is not bound gets this note at startup when a run is active in the project:

```
AOS: run 01JB2Q4X7N5K8M3R6T9V0W1Y2Z (bounded, stage build) is active in /path/to/greeter, but this session is not bound to it, so AOS gates do not apply to this session.
```

This happens after `/clear`, after forking a session, and in a second terminal or a new window: each has a new session id, and rejoining a run from a new session is not supported in this release. The reference skill tells the agent not to continue the old run. Your options:

- Go back to the session that started the run with `claude --resume` or `claude --continue`, which keep its session id, so the run is still gated there.
- Cancel the old run (`aos run cancel <run> --reason "..."`) and start a new run in this session with `/aos:run`.

If binding itself failed, the agent sees this right after `aos_run_start`:

```
AOS: could not bind this session to run <run>: there is no .aos/runs/<run> under <dirs>. AOS gates do not apply to this session. The aos MCP server may be running from a different directory than this session.
```

The MCP server creates runs under the directory Claude Code reports as the project. Start Claude Code from inside the repository you want gated, then start a new run.

## MCP tool errors

| Error | Fix |
|---|---|
| `invalid: no run was started in this session, so pass the runId that aos_run_start returned (a session-start note also names it).` | The MCP server restarted (for example on resume) and has no default run. Pass `runId` explicitly. |
| `refused: Run <run> is completed; only aos_status works on it. ...` | Start a new run for more work. |
| `refused: The run changed while this call ran; call aos_status and try again.` | Another writer kept changing the run. Check `aos_status` and retry. |
| `refused: The architectural tier is not available in this version of AOS (...)` | See [spikes and architectural work](getting-started.md#spikes-and-architectural-work). |
| `internal: invalid pack at <dir>: ...` | The pack does not load. Run `aos doctor --pack <dir>`. |

## aos approve problems

| Message | Fix |
|---|---|
| `aos approve: no run <run> under <root>. Pass --root if the run lives in another checkout.` | Run it from the project, or pass `--root /path/to/greeter`. The agent's instructions include `--root`. |
| `run <run> has no pending approval request for <stage>. ...` | The agent has not called `aos_request_approval` yet, or the request was already decided. |
| `run <run> is at build, not design. Only the current stage can be approved.` | That stage is past. Check `aos status <run>`. |
| `Not approved.` | The typed name did not match the stage. Run it again. |
| `Not approved: request <id> is no longer the pending request for <stage> (now <id>); review the new request first. ...` | The agent filed a newer request while you were reading. Run `aos approve` again to see it. |
| `Run log is tampered or corrupt at seq <n>; not approving. Run aos doctor.` | See the doctor finding above. |

## A run's lock is stuck

Writers take a lock file, `.aos/runs/<run>/log.lock`, for the few milliseconds an append takes. A waiter gives up after 3 seconds with `timed out after 3000 ms waiting for <path>, held by pid <pid> on <host>`. A lock whose holder process is dead on this host, or that is older than 30 seconds, is treated as stale and broken automatically, so a crash never wedges a run. Repeated timeouts mean something is holding the lock for real; check the named process.
