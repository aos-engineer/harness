# feature-delivery

The reference methodology pack for AOS. It turns "build this feature" into staged work with gates: the agent cannot push, open a pull request, or deploy until the evidence the pack asks for exists.

The pack is data only. `pack.yaml` declares tiers, stages, gates, write scopes, and action policies, and `stages/<tier>/<stage>.md` holds the instructions the agent sees in each stage. Nothing in a pack runs code, and the loader rejects script files, executable files, and symlinks. Hidden files are pack content too; only `.git`, `node_modules`, and `.DS_Store` are left out. Filesystems that report every file as executable, such as some mounted Windows or exFAT volumes, fail the executable check, so keep packs on a filesystem with real permission bits. The full format is the JSON Schema in `kernel/schema/pack.schema.json`.

These rules are guardrails for a cooperating agent, not a security boundary.

## What it enforces

A run starts in a tier. The `classify` rules propose one from the brief, and a person can raise it.

| Tier | Stages | Gates | Human approvals |
|---|---|---|---|
| `spike` | frame, probe | The human approves the question and the probe before any file is written. Spike code can be committed, but never pushed or opened as a pull request. | 1 |
| `bounded` | design, build, verify | The human approves a short design and the oracle that will judge it. Build passes on an observed test run at the current tree with every task done and the oracle unchanged since build began. Verify adds an observed `pqc-scan --gate` run that exits 0 and an approved code review, both after the last edit. | 1 |

Briefs that mention a database schema or schema change, a migration, authentication or authorization (OAuth, Auth0, SSO), a public API, or a new service classify as `architectural`. This version of the pack defines no architectural tier, so a run cannot start under it. Briefs that match no rule are `bounded`. The rules favor strong signals ("schema docs" and "the auth helper" stay bounded): a false architectural match stops work that should run, while a miss still gets a design approval, tests, and a review.

| Stage | Writes | Bound skills | Model hint |
|---|---|---|---|
| spike/frame | none | superpowers:brainstorming | reasoning |
| spike/probe | anywhere except `.aos/` | none | fast |
| bounded/design | `docs/specs/`, `aos-oracle.txt`, and what it lists | superpowers:brainstorming, aos:pqc-readiness | reasoning |
| bounded/build | anywhere except `.aos/` and the frozen oracle | superpowers:test-driven-development, aos:pqc-readiness | fast |
| bounded/verify | anywhere except `.aos/` and the frozen oracle | superpowers:verification-before-completion, superpowers:requesting-code-review | reasoning |

| Action | spike | bounded |
|---|---|---|
| commit | always | in build and verify |
| push | never | after the verify gate passes |
| PR create | never | after the verify gate passes |
| deploy | never | never |

## The fields

- **`writes`** is a stage's write scope for file-edit tools: `any` (anywhere except `.aos/`), or a list of path prefixes that end in `/`. An empty list allows no file writes. Shell commands are not scope-checked; the tree fingerprint still sees what they change, so evidence recorded before such a change goes stale.
- **`actions`** names the consequential shell commands (commit, push, PR create, deploy) with regular expressions, and gives each tier a policy: `always`, `never`, `in_stages` (only in the listed stages), or `after_gate` (only once the named stage's gate has passed). Every action needs a policy for every tier the pack defines.
- **`roles`** maps a role name to the commands that play it. A gate asks for "an observed `test` run that exited zero", and any listed test command counts. The command has to run by itself: a pipe, `|| true`, or a chained command masks the exit status, and a masked run does not count as a pass. The `crypto` role is `pqc-scan --gate`, the [pqc-readiness](https://github.com/aos-engineer/pqc-readiness) scanner's gate, which the Claude Code plugin ships. It needs python3 3.9 or newer and git, and exits 2 only for fix-now (P1) cryptography that is new since the merge base with the default branch, so existing crypto debt never blocks a push. Design and build bind `aos:pqc-readiness` for changes that touch keys, secrets, TLS, tokens, certificates, signatures, or stored crypto material, or that create a new app or service.
- **`oracle`** names the repository file that lists the oracle: the acceptance tests a run is judged by, the config they run under, and the scripts the test role runs through (`package.json#/scripts/test` pins one JSON value without freezing the rest of the file). A tier's **`freeze_oracle_at`** names the stage where it freezes. Before that stage the listed files are writable in any stage; the gate that leads into it needs at least one listed file to exist, and an approval requested before it is void if the oracle changes afterwards. From that stage on, file tools cannot write the oracle, every gate fails while it differs from the pin, and a test run counts only if it was the role's command exactly as listed, typed alone, from the repository root, against the pinned oracle. In this pack the bounded tier freezes it at build, so tests the agent writes during build go outside it.
- **`classify`** rules run in order, matched case-insensitively against the brief. The first match wins.
- **`budget.iterations`** limits blocked stops: each time the agent tries to stop with a gate still open and AOS sends it back to work, that is one iteration. Once the budget is spent, AOS lets the agent stop. Stage retries are not charged in this release.

Keywords, roles, deploy patterns, and the budget are starting values. They will be tuned from real runs, not measured thresholds yet.

## Personal and team skills

This pack binds only public skills, from the superpowers plugin and the pqc-readiness skill the AOS plugin ships, so it works for anyone. Personal or team bindings, such as your own review or security skills, belong in an overlay pack that extends this one, not in this pack. Overlays are not supported yet.
