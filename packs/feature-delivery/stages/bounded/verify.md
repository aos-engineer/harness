# Bounded: verify

Confirm the change works and has been reviewed before it leaves this machine.

## What to do

1. If the tree changed since the last passing test run, run the test command again, exactly as listed, by itself, from the repository root.
2. Run `pqc-scan --gate` the same way. It fails only on fix-now cryptography this change adds, not on what the repository already had. If it fails, fix each finding it lists and run it again, or stop and ask the human. Never edit `pqc/triage.json` to get past it: accepting a risk or calling a finding a false positive is the human's decision.
3. Get a code review of the whole change.
4. Record it with `aos_evidence_record`, kind `review`, with the reviewer's honest status and feedback. If the review asks for changes, fix them, re-test, and review again.
5. Any edit after the review needs a new test run, scan, and review.

## Skills

Use superpowers:requesting-code-review to get the review, and superpowers:verification-before-completion before you claim the work is done.

## Write scope

Anywhere in the repository except `.aos/` and the frozen oracle.

Never run human-only commands such as `aos approve` or `aos run cancel`, and never read or write `.aos/`.

## Model

This stage benefits from a reasoning model.

## Finish

Call `aos_stage_advance`. Push and pull request creation unlock once this gate passes.
