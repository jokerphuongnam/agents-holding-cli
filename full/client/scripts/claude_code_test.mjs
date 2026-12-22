// Offline tests for Claude Code: staff runs, launch policy, and MCP registration (used by `holding update`).
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as A from "./agents.mjs";
import claude from "./providers/claude.mjs";
import * as POL from "./policy.mjs";
import { DEFAULT_URL } from "./mcp-stdio-bridge.mjs";
import { SKILL_MARKER, syncAgentClients } from "./sync-agent-clients.mjs";

const tmp = mkdtempSync(join(tmpdir(), "ah-claude-"));
try {
  // 1. Staff runs: the registered terminal is available to code and QC/lead roles, pinned to the run
  let spawned;
  const ctx = { async spawn(args, opts) { spawned = { args, opts }; return 0; }, stdout: () => JSON.stringify({ type: "result", structured_output: { status: "done" } }) };
  const mcpOf = () => JSON.parse(spawned.args[spawned.args.indexOf("--mcp-config") + 1]).mcpServers;
  const base = { prompt: "- fix it", schema: { type: "object" }, cwd: "/repo", company: "acme", bin: "claude" };
  const res = await claude.run({ ...base, role: "developer", kind: "code", text: false }, ctx);
  assert.equal(res.result.status, "done");
  assert.deepEqual(mcpOf()["agents-holding-terminal"].env, { AH_COMPANY: "acme", AH_STAFF: "developer", AH_WORKSPACE_ROOT: "/repo" });
  assert.ok(existsSync(mcpOf()["agents-holding-terminal"].args[0]));
  assert.deepEqual(spawned.args.slice(-2), ["--", "- fix it"], "a prompt that starts with a dash is not an option");
  await claude.run({ ...base, role: "web-qc", kind: "text", text: true }, ctx);
  assert.ok(mcpOf()["agents-holding-terminal"]);
  await claude.run({ ...base, role: "po-new", kind: "text", text: true }, ctx);
  assert.deepEqual(mcpOf(), {});
  assert.ok(!A.claudeArgs({ text: true, prompt: "x" }).includes(undefined), "no schema leaves no hole in argv");

  // 2. Launch policy: settings come before the prompt, and the run has its own seat
  const w = POL.wrapLaunch({ home: tmp, co: "acme", role: "developer", bin: "claude", args: ["-p", "--", "hi"], env: { AGENTS_STAFF: "ceo", AH_SANDBOX: "off" }, cwd: tmp, platform: "test" });
  assert.equal(w.env.AGENTS_STAFF, "developer");
  assert.ok(w.args.indexOf("--settings") < w.args.indexOf("--"));
  const native = POL.nativeConfigs({ files: { deny: ["/abs/secret", "~/x", ".env"] }, shell: { allow: [], deny: [] } }, { home: tmp, co: "acme", role: "dev", hookCmd: "x" });
  assert.ok(native.claude.permissions.deny.includes("Read(//abs/secret)"), "absolute deny uses Claude's // form");
  assert.ok(native.claude.permissions.deny.includes("Read(~/x)"));
  assert.ok(native.grokArgs.includes("Read(/abs/secret)"), "Grok rules are unchanged");

  // 3. MCP registration goes through a stub `claude mcp`
  const bin = join(tmp, "bin"), home = join(tmp, "home"), cfg = join(home, ".claude.json");
  mkdirSync(bin); mkdirSync(home);
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
const fs=require("fs"),p=process.env.HOME+"/.claude.json",a=process.argv.slice(2);let j={};try{j=JSON.parse(fs.readFileSync(p,"utf8"))}catch{}
j.mcpServers??={};const n=a[4];
if(a[1]==="remove"){if(!j.mcpServers[n])process.exit(1);delete j.mcpServers[n]}
if(a[1]==="add-json"){if(j.mcpServers[n])process.exit(1);if(process.env.FAIL_ADD&&a[5].includes("bridge"))process.exit(1);j.mcpServers[n]=JSON.parse(a[5])}
fs.writeFileSync(p,JSON.stringify(j));`);
  chmodSync(join(bin, "claude"), 0o755);
  const sync = (env = {}) => syncAgentClients({ home, nodeBin: "/n/node", checkApps: false, env: { PATH: `${bin}:/bin:/usr/bin`, AH_SKIP_KEYCHAIN: "1", AGENTS_HOLDING_KEY: "ah_test_secret", ...env } });
  const servers = () => JSON.parse(readFileSync(cfg, "utf8")).mcpServers;
  const oauth = { type: "http", url: DEFAULT_URL };

  writeFileSync(cfg, JSON.stringify({ theme: "dark", mcpServers: { keep: { command: "echo" }, "agents-holding": oauth } }));
  sync({ AGENTS_HOLDING_KEY: "" });
  assert.deepEqual(servers()["agents-holding"], oauth, "an OAuth-only install keeps its entry");
  sync({ FAIL_ADD: "1" });
  assert.ok(servers()["agents-holding"].args[0].endsWith("mcp-stdio-bridge.mjs"), "a failing claude command falls back to the file");
  assert.ok(servers().keep, "the fallback keeps other servers");
  writeFileSync(cfg, JSON.stringify({ theme: "dark", mcpServers: { keep: { command: "echo" }, "agents-holding": oauth } }));
  sync();
  assert.ok(servers()["agents-holding"].args[0].endsWith("mcp-stdio-bridge.mjs"));
  assert.ok(servers()["agents-holding-terminal"].args[0].endsWith("terminal-mcp.mjs"));
  assert.ok(servers().keep && JSON.parse(readFileSync(cfg, "utf8")).theme === "dark", "other settings stay");
  assert.ok(!readFileSync(cfg, "utf8").includes("ah_test_secret"), "the key is never written");
  assert.ok(readFileSync(join(home, ".claude/skills/agents-holding-ceo/SKILL.md"), "utf8").includes(SKILL_MARKER));
  assert.ok(sync().results.claude.every((r) => r.alreadyCurrent), "second run changes nothing");
  writeFileSync(cfg, JSON.stringify({ mcpServers: { "agents-holding": { type: "http", url: "https://self.hosted/mcp" } } }));
  sync();
  assert.equal(servers()["agents-holding"].url, "https://self.hosted/mcp", "a custom server is not replaced");

  // 4. Desktop app only: no `claude` command, an old project-level entry, and the chat config
  const home2 = join(tmp, "home2"), cfg2 = join(home2, ".claude.json"), appDir = join(home2, "Library/Application Support/Claude"), app = join(appDir, "claude_desktop_config.json");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(cfg2, JSON.stringify({ oauthAccount: { a: 1 }, projects: { "/r": { mcpServers: { "agents-holding": { type: "http", url: `${DEFAULT_URL}/` }, mine: { command: "x" } } } } }), { mode: 0o600 });
  writeFileSync(app, JSON.stringify({ globalShortcut: "k", mcpServers: { other: { command: "echo" } } }));
  const sync2 = (env = {}) => syncAgentClients({ home: home2, nodeBin: "/n/node", checkApps: false, env: { PATH: "/bin:/usr/bin", AH_SKIP_KEYCHAIN: "1", AGENTS_HOLDING_KEY: "ah_test_secret", ...env } });
  const read = (p) => JSON.parse(readFileSync(p, "utf8"));
  sync2({ AGENTS_HOLDING_KEY: "" });
  assert.ok(read(cfg2).projects["/r"].mcpServers["agents-holding"] && !read(app).mcpServers["agents-holding"], "without a key the OAuth entry stays");
  sync2();
  assert.ok(read(cfg2).mcpServers["agents-holding"].args[0].endsWith("mcp-stdio-bridge.mjs"));
  assert.ok(read(cfg2).mcpServers["agents-holding-terminal"]);
  assert.deepEqual(Object.keys(read(cfg2).projects["/r"].mcpServers), ["mine"], "the shadowing entry is gone, others stay");
  assert.deepEqual(read(cfg2).oauthAccount, { a: 1 });
  assert.equal(statSync(cfg2).mode & 0o777, 0o600);
  assert.ok(existsSync(`${cfg2}.bak-ah`));
  assert.deepEqual(Object.keys(read(app).mcpServers).sort(), ["agents-holding", "agents-holding-terminal", "other"]);
  assert.equal(read(app).globalShortcut, "k");
  assert.ok(!(readFileSync(cfg2, "utf8") + readFileSync(app, "utf8")).includes("ah_test_secret"), "the key is never written");
  const again = sync2().results;
  assert.ok([...again.claude, ...again.claudeDesktop].every((r) => r.alreadyCurrent), "second run changes nothing");
  writeFileSync(cfg2, "{broken");
  assert.ok(sync2().results.claude.every((r) => r.skipped));
  assert.equal(readFileSync(cfg2, "utf8"), "{broken", "an unreadable file is not touched");

  console.log("PASS claude_code_test: all assertions passed");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
