// End to end: `holding staff run` against a mock MCP server and mock CLIs. Every provider must receive the company rules,
// the full persona, the full matching skill and the repo's staff description, on every run.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)), home = mkdtempSync(join(tmpdir(), "ah-ctx-")), repo = join(home, "repo"), bin = join(home, "bin"), log = join(home, "calls.json");
const long = (tag, n) => `${tag}-START ${"x".repeat(n)} ${tag}-END`;
const down = new Set(), calls = [];
const srv = createServer((req, res) => { let b = "";
  if (req.url.includes("/attachment/content/")) return res.end("ATTACHED-SPEC-BODY");
  if (req.url.includes("/issue/KAN-7")) { assert.match(req.headers.authorization, /^Basic /); return res.end(JSON.stringify({ fields: { attachment: [{ id: "9", filename: "spec.txt", size: 18, mimeType: "text/plain" }, { id: "8", filename: "shot.png", size: 18, mimeType: "image/png" }] } })); } req.on("data", (d) => (b += d)); req.on("end", () => {
  const { params: { name, arguments: a } } = JSON.parse(b); calls.push(name);
  const data = {
    staffing_check: { kind: "ok" },
    staff_brief: { role: "dev", persona: "SHORT-PERSONA", skills: [{ id: "api-design", summary: "SHORT-SKILL" }] },
    get_role: { role: "dev", persona: long("PERSONA", 5000) },
    get_skill: { skill_id: a.skill_id, content: long("SKILL", 7000) },
    history: { conventions: `- ${long("RULE", 3000)}\n- Luôn viết test`, decisions: [{ text: "DECISION-ONE" }] },
  }[name];
  const result = down.has(name) || !data ? { isError: true, content: [{ type: "text", text: `${name} down` }] } : { content: [{ type: "text", text: JSON.stringify(data) }] };
  res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
}); });
try {
  mkdirSync(join(repo, ".agents/custom/skills/public/house"), { recursive: true }); mkdirSync(bin);
  writeFileSync(join(repo, ".agents/custom/skills/public/house/SKILL.md"), "HOUSE-SKILL-BODY");
  const out = JSON.stringify({ summary: "ok", steps: [], tests: "", changed_files: [] });
  const reply = { claude: { type: "result", structured_output: JSON.parse(out) }, codex: { type: "item.completed", item: { type: "agent_message", text: out } }, gemini: { response: out }, agy: { response: out }, grok: { structuredOutput: JSON.parse(out) } };
  for (const [n, r] of Object.entries({ ...reply, ollama: JSON.parse(out) })) writeFileSync(join(bin, n), `#!${process.execPath}
const fs=require("fs"),e=process.env,read=(f)=>f&&fs.existsSync(f)?fs.readFileSync(f,"utf8"):"";
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({cli:${JSON.stringify(n)},args:process.argv.slice(2),gemini:read(e.GEMINI_SYSTEM_MD),stdin:${n === "ollama"}?fs.readFileSync(0,"utf8"):""})+"\\n");
console.log(${JSON.stringify(JSON.stringify(r))})`, { mode: 0o755 });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const env = { ...process.env, HOME: home, USER: "t", PATH: `${bin}:${process.env.PATH}`, AH_MCP_URL: `http://127.0.0.1:${srv.address().port}/`, AGENTS_HOLDING_KEY: "k", AGENTS_HOLDING_DEVICE: "d", AH_POLICY: "off", AH_SANDBOX: "off", AH_SKIP_KEYCHAIN: "1" };
  for (const k of ["AH_AGENT", "AH_MODEL", "AH_TEXT_MODEL", "AH_COMPANY", "ANTHROPIC_BASE_URL"]) delete env[k];
  const run = (staff, args = ["build the api"]) => new Promise((res) => {
    writeFileSync(join(repo, ".agents/company.json"), JSON.stringify({ company: "acme", staffs: { dev: { ...staff, description: "REPO-DESCRIPTION", responsibilities: ["REPO-DUTY"], skills: ["house"] } } }));
    rmSync(log, { force: true }); calls.length = 0;
    execFile(process.execPath, [join(here, "run-cli.mjs"), "dev", ...args], { cwd: repo, env }, (e, so, se) => res({ code: e?.code ?? 0, out: so + se, runs: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((x) => JSON.parse(x)) : [] })).stdin.end();
  });
  const WANT = ["RULE-START", "RULE-END", "Luôn viết test", "DECISION-ONE", "PERSONA-END", "SKILL-END", "REPO-DESCRIPTION", "REPO-DUTY", "HOUSE-SKILL-BODY"];
  const after = (c, f) => c.args[c.args.indexOf(f) + 1] ?? "";
  const channel = {
    claude: (c) => after(c, "--append-system-prompt"), codex: (c) => c.args.find((x) => x.startsWith("developer_instructions=")) ?? "", gemini: (c) => c.gemini,
    grok: (c) => after(c, "--rules"), agy: (c) => after(c, "-p"), ollama: (c) => c.stdin,
  };
  const cases = [["claude", { provider: "claude" }], ["codex", { provider: "codex" }], ["gemini", { provider: "gemini" }], ["grok", { provider: "grok" }], ["agy", { provider: "antigravity" }],
    ["agy", { command: "agy -p {prompt}" }], ["gemini", { command: "gemini -p {prompt}" }], ["ollama", { command: "ollama run m" }]];
  for (const [cli, staff] of cases) for (const args of [["build the api"], ["one;;two", "--batch"]]) {
    const r = await run(staff, args), at = `${cli} ${JSON.stringify(staff)} ${args.join(" ")}`;
    if (args.length === 1) assert.equal(r.code, 0, `${at}: ${r.out}`); assert.equal(r.runs.length, 1, at); assert.equal(r.runs[0].cli, cli, at);
    const got = channel[cli](r.runs[0]); for (const w of WANT) assert.ok(got.includes(w), `${at}: missing ${w}`);
  }
  // The attachments of a Jira issue named in the task come along; a plain task asks Jira nothing.
  const cfgDir = join(home, ".config/agents-holding"); mkdirSync(cfgDir, { recursive: true });
  const site = `http://127.0.0.1:${srv.address().port}`; writeFileSync(join(cfgDir, "jira.json"), JSON.stringify({ site, email: "a@b.c", keychain_service: "ah-jira-test" }));
  writeFileSync(join(cfgDir, "projects.json"), JSON.stringify({ version: 1, projects: [{ name: "r", path: repo, boards: [{ site, project_key: "KAN", company: "acme" }] }] }));
  // A stand-in Keychain for this test process only (kc-guard.mjs otherwise refuses keychain access under a fake HOME).
  writeFileSync(join(home, "kc.mjs"), 'import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module"; const o = cp.execFileSync; cp.execFileSync = (f, a, ...r) => { if (f !== "security") return o(f, a, ...r); if (a.includes("ah-jira-test")) return "tok"; throw new Error("not found"); }; cp.__ahKcGuard = true; syncBuiltinESMExports();');
  env.NODE_OPTIONS = `--import=${pathToFileURL(join(home, "kc.mjs")).href}`;
  for (const args of [["Fix KAN-7"], ["Fix KAN-7;;Check KAN-7", "--batch"]]) {
    const x = await run({ provider: "codex" }, args), a = x.runs[0].args, p = a.at(-1), shot = join(".agents/cache/tickets/KAN-7/attachments/8-shot.png");
    assert.ok(p.includes("ATTACHED-SPEC-BODY") && p.includes(shot), x.out + p); assert.ok(a[a.indexOf("--image") + 1].endsWith(shot)); assert.equal(a.at(-2), "--");
  }
  // A failed full text falls back to the summary and says so; missing rules stop the run.
  down.add("get_skill"); down.add("get_role"); let r = await run({ provider: "codex" });
  assert.equal(r.code, 0, r.out); assert.match(r.out, /using the summary/); assert.ok(channel.codex(r.runs[0]).includes("SHORT-SKILL") && channel.codex(r.runs[0]).includes("SHORT-PERSONA"));
  down.add("history"); r = await run({ provider: "codex" });
  assert.equal(r.code, 5); assert.equal(r.runs.length, 0, "never dispatched without the company rules"); assert.equal(calls.filter((c) => c === "history").length, 2, "retried once");
  // Huge input stays within one argv entry and keeps the rules whole.
  const L = await import("./lean.mjs");
  const big = L.contextOf({ brief: { role: "dev", persona: "p".repeat(5e4), conventions: long("RULE", 19000), skills: Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, content: "c".repeat(3e4), summary: "u".repeat(1400) })) } });
  assert.ok(big.includes("RULE-END") && big.length < 75000, String(big.length)); assert.match(big, /Other skills you have/);
  console.log("PASS staff_context_test: all assertions passed");
} finally { srv.close(); rmSync(home, { recursive: true, force: true }); }
