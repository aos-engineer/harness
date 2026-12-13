// The reference pack holds a bounded run's push until the pqc-readiness scanner's gate passes at the current
// tree. These drive the kernel's own role matcher and gate evaluator with the reference pack, on a real run.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { evaluateGate } from "../../src/gates/evaluate.ts";
import { matchRole } from "../../src/shell/match.ts";
import { treeFingerprint } from "../../src/tree/fingerprint.ts";
import { withOracle } from "../../src/tree/oracle.ts";
import type { RunLocation } from "../../src/types.ts";
import { tmpGitRepo, writeFile } from "../helpers.ts";
import { at, cryptoRun, pack, review, startRun, state, testRun } from "../hooks/helpers.ts";

describe("the crypto role", () => {
  test.each(["pqc-scan --gate", "/opt/aos/bin/pqc-scan --gate", "cd services/api && pqc-scan --gate"])("%s is a crypto run with a usable status", (cmd) =>
    expect(matchRole(cmd, pack().roles)).toMatchObject({ role: "crypto", masked: false }));

  // Once the oracle is frozen, only an exact command counts, so the other two forms are recorded but set aside.
  test.each([["pqc-scan --gate", true], ["/opt/aos/bin/pqc-scan --gate", false], ["cd services/api && pqc-scan --gate", false]] as const)(
    "%s is exact: %p", (cmd, exact) => expect(matchRole(cmd, pack().roles)?.exact).toBe(exact));

  test("pqc-scan --help is not a crypto run", () => expect(matchRole("pqc-scan --help", pack().roles)).toBeNull());

  test("a piped run's status is masked", () =>
    expect(matchRole("pqc-scan --gate | tail -1", pack().roles)).toMatchObject({ role: "crypto", masked: true }));
});

describe("the bounded verify gate", () => {
  let repo: string;
  let loc: RunLocation;
  // A passing test run and an approved review are in place, so the crypto requirement is the only one open.
  beforeEach(() => {
    repo = tmpGitRepo();
    loc = { root: repo, run: startRun(repo, "bounded") };
    at(loc, "verify");
    testRun(loc, 0);
    review(loc);
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  const verify = () => {
    const s = state(loc);
    return evaluateGate(s, "verify", withOracle(s, treeFingerprint(s.root, { git: s.git, changes: s.changes })));
  };
  const cryptoGap = () => verify().gaps.find((g) => g.requirement === "command:crypto");

  test("is pending without an observed pqc-scan run, and names the command", () => {
    expect(verify().verdict).toBe("pending");
    expect(cryptoGap()).toMatchObject({ kind: "missing", who: "agent" });
    expect(cryptoGap()!.text).toContain("pqc-scan --gate");
  });

  test("passes on an observed exit 0 at the current tree", () => {
    cryptoRun(loc, 0);
    expect(verify()).toMatchObject({ verdict: "pass", gaps: [] });
  });

  test("fails when the scan exits 2", () => {
    cryptoRun(loc, 2);
    expect(verify().verdict).toBe("fail");
    expect(cryptoGap()).toMatchObject({ kind: "failed" });
    expect(cryptoGap()!.text).toContain('"crypto" run exited 2');
  });

  test("goes stale when the tree changes after the scan", () => {
    cryptoRun(loc, 0);
    writeFile(repo, "src/client.py", "print('changed')\n");
    expect(verify().verdict).toBe("pending");
    expect(cryptoGap()).toMatchObject({ kind: "stale" });
  });
});
