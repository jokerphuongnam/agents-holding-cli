// Offline tests verifying global vs company-scoped CLI classification in `holding`,
// `ah-cli.sh`, and non-company repo filtering in `update.sh`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "ah-cli-scope-"));

try {
  const scripts = join(tmp, "scripts");
  const home = join(tmp, "home");
  mkdirSync(scripts, { recursive: true });
  mkdirSync(join(home, ".config/agents-holding"), { recursive: true });
  writeFileSync(join(home, ".config/agents-holding/active"), "stale-active-company\n");

  for (const f of ["holding", "ah-cli.sh", "update.sh"]) {
    cpSync(join(here, f), join(scripts, f));
  }
  writeFileSync(join(scripts, "VERSION"), "2026120902\n");

  // Stub ah-cli.sh to inspect AH_CLI_SCOPE and AH_NO_COMPANY passed by `holding`.
  writeFileSync(
    join(scripts, "ah-cli.sh"),
    `#!/usr/bin/env bash\nprintf 'SCOPE=%s NO_CO=%s CMD=%s ARGS=%s\\n' "\${AH_CLI_SCOPE:-}" "\${AH_NO_COMPANY:-}" "\${1:-}" "\${2:-}"\n`,
    { mode: 0o755 }
  );
  // Stub update.sh --check to exit cleanly with scope printed
  writeFileSync(
    join(scripts, "update.sh"),
    `#!/usr/bin/env bash\nprintf 'UPDATE_SCOPE=%s NO_CO=%s ARGS=%s\\n' "\${AH_CLI_SCOPE:-}" "\${AH_NO_COMPANY:-}" "$*"\n`,
    { mode: 0o755 }
  );

  const runHolding = (args, extraEnv = {}) =>
    spawnSync("bash", [join(scripts, "holding"), ...args], {
      cwd: home,
      encoding: "utf8",
      env: { ...process.env, HOME: home, AH_NO_UPDATE_CHECK: "1", AH_COMPANY: "", ...extraEnv },
    });

  // 1. Global commands get AH_CLI_SCOPE=global and AH_NO_COMPANY=1 (do not inherit active company)
  for (const [args, expect] of [
    [["update"], "UPDATE_SCOPE=global NO_CO=1"],
    [["key", "show"], "SCOPE=global NO_CO=1 CMD=key ARGS=show"],
    [["credit", "show"], "SCOPE=global NO_CO=1 CMD=credit ARGS=show"],
    [["billing"], "SCOPE=global NO_CO=1 CMD=billing"],
    [["usage"], "SCOPE=global NO_CO=1 CMD=usage"],
    [["company", "list"], "SCOPE=global NO_CO=1 CMD=company ARGS=list"],
    [["company", "overview"], "SCOPE=global NO_CO=1 CMD=company ARGS=overview"],
    [["process", "library"], "SCOPE=global NO_CO=1 CMD=process ARGS=library"],
  ]) {
    const r = runHolding(args);
    assert.equal(r.status, 0, `expected 0 for ${args.join(" ")}: ${r.stderr}`);
    assert.ok(r.stdout.includes(expect), `expected ${expect} in ${r.stdout}`);
  }

  // 2. Company-scoped commands get AH_CLI_SCOPE=company and do NOT suppress company resolution
  for (const [args, expect] of [
    [["task", "list"], "SCOPE=company NO_CO= CMD=task ARGS=list"],
    [["flow", "show"], "SCOPE=company NO_CO= CMD=flow ARGS=show"],
    [["company", "show"], "SCOPE=company NO_CO= CMD=company ARGS=show"],
    [["jira", "sources"], "SCOPE=company NO_CO= CMD=jira ARGS=sources"],
  ]) {
    const r = runHolding(args);
    assert.equal(r.status, 0, `expected 0 for ${args.join(" ")}: ${r.stderr}`);
    assert.ok(r.stdout.includes(expect), `expected ${expect} in ${r.stdout}`);
  }

  // 3. Explicit --company on a global command preserves company override
  const explicit = runHolding(["usage", "--company", "acme"]);
  assert.equal(explicit.status, 0);
  assert.ok(explicit.stdout.includes("SCOPE=global NO_CO= CMD=usage"));

  // 4. Inside a registered terminal WITHOUT AH_COMPANY: global `holding update` still works,
  // while company-scoped `holding task list` is rejected.
  const updTerm = runHolding(["update"], { AH_TERMINAL_SESSION_ID: "term-1", AH_COMPANY: "" });
  assert.equal(updTerm.status, 0, `holding update should work in terminal without company: ${updTerm.stderr}`);
  const taskTerm = runHolding(["task", "list"], { AH_TERMINAL_SESSION_ID: "term-1", AH_COMPANY: "" });
  assert.equal(taskTerm.status, 2);
  assert.match(taskTerm.stderr, /registered terminal has no company context/);

  // 5. Real update.sh `ah_is_company_repo` distinguishes company repos vs plain workspaces
  const companyRepo = join(tmp, "co-repo");
  const registeredRepo = join(tmp, "reg-repo");
  const plainWorkspace = join(tmp, "plain-workspace");
  mkdirSync(join(companyRepo, ".agents"), { recursive: true });
  writeFileSync(join(companyRepo, ".agents/company.json"), JSON.stringify({ company: "acme" }));
  mkdirSync(registeredRepo, { recursive: true });
  mkdirSync(plainWorkspace, { recursive: true });
  writeFileSync(
    join(home, ".config/agents-holding/projects.json"),
    JSON.stringify({ version: 1, projects: [{ name: "reg", path: registeredRepo, boards: [{ project_key: "REG", company: "reg-co" }] }] })
  );

  const realUpdate = join(here, "update.sh");
  const checkRepo = (dir) =>
    spawnSync(
      "bash",
      [
        "-c",
        `eval "$(sed -n '/^ah_is_company_repo()/,/^}/p' "$1")"; ah_is_company_repo "$2"`,
        "--",
        realUpdate,
        dir,
      ],
      { env: { ...process.env, HOME: home }, encoding: "utf8" }
    ).status;

  assert.equal(checkRepo(companyRepo), 0, "repo with .agents/company.json is a company repo");
  assert.equal(checkRepo(registeredRepo), 0, "repo in projects.json with company board is a company repo");
  assert.equal(checkRepo(plainWorkspace), 1, "plain workspace without company.json or registration is NOT a company repo");
  assert.equal(checkRepo(join(tmp, "does-not-exist")), 1, "missing path is NOT a company repo");

  console.log("PASS cli_scope_test: global vs company CLI separation and update repo checks passed");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
