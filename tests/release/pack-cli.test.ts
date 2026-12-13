import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tmpDir, tmpGitRepo } from "../../kernel/tests/helpers.ts";

// Run outside the workspace. Missing command chunks or a validator resolved from node_modules
// would otherwise show up only after the user installed the package.
test("the packaged CLI loads every command and starts a run with its own pack", async () => {
  const out = tmpDir("aos-package-");
  const cwd = tmpGitRepo();
  const env = { PATH: process.env.PATH ?? "", HOME: out, AOS_DOCTOR_CLAUDE_VERSION: "" };
  const entry = join(out, "aos-harness/dist/aos.js");
  const run = (...args: string[]) => execFileSync(process.execPath, ["--no-install", entry, ...args], { cwd, env, encoding: "utf8" });
  const client = new Client({ name: "cli-smoke", version: "0" });
  try {
    execFileSync(process.execPath, [join(import.meta.dirname, "../../scripts/release/pack-cli.ts"), out]);
    for (const cmd of ["approve", "run", "status", "doctor", "mcp"]) {
      expect(run(cmd, "--help")).toContain(`Usage: aos ${cmd}`);
    }
    expect(run("doctor")).toContain("0 FAIL");
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-install", entry, "mcp"], env, cwd }));
    const invalid = await client.callTool({ name: "aos_run_start", arguments: { brief: "test", unexpected: true } });
    expect(invalid.isError).toBe(true);
    expect(JSON.parse(run("status", "--json"))).toEqual([]);
    const started = await client.callTool({ name: "aos_run_start", arguments: { brief: "add a widget" } });
    expect(started.isError).toBeFalsy();
    const [row] = JSON.parse(run("status", "--json"));
    expect(row).toMatchObject({ status: "active", stage: "design" });
    expect(started.structuredContent).toMatchObject({ runId: row.run });
  } finally {
    await client.close();
    rmSync(out, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
