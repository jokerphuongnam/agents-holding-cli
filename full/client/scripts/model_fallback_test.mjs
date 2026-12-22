// Offline tests: switching provider/model, refused models, and the fallback list. Mock CLIs only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as A from "./agents.mjs";
import * as X from "./resilience.mjs";

const here = dirname(fileURLToPath(import.meta.url)), home = mkdtempSync(join(tmpdir(), "ah-fallback-")), repo = join(home, "repo"), bin = join(home, "bin"), log = join(home, "calls");
try {
  mkdirSync(join(repo, ".agents"), { recursive: true }); mkdirSync(bin);
  writeFileSync(join(repo, ".agents/company.json"), '{"company":"acme"}');
  const names = (r) => r.chain.map((c) => `${A.candidateLabel(c)}${c.auto ? "*" : ""}`);
  const res = (cfg, o = {}) => A.resolveAgent({ env: { HOME: home, ...o.env }, global: {}, cfg, text: o.text ?? false, role: "dev", stageModel: o.stageModel ?? null });

  // 1. Resolution
  assert.equal(res({ staff: { dev: { provider: "claude", model: "gpt-5" } } }).model, null, "a Codex model does not follow a switch to Claude");
  assert.equal(res({ staff: { dev: { provider: "claude" } } }, { stageModel: "grok-4.5" }).model, null, "nor does a server stage model");
  assert.equal(res({ staff: { dev: { provider: "claude", model: "gpt-5" } } }, { env: { ANTHROPIC_BASE_URL: "http://x" } }).model, "gpt-5", "a gateway may serve any name");
  assert.equal(res({ staff: { dev: { provider: "claude", model: "my-custom" } } }).model, "my-custom");
  assert.equal(res({ staff: { dev: { provider: "antigravity", model: "claude-x" } } }).model, "claude-x");
  assert.deepEqual(names(res({ staff: { dev: { provider: "claude", model: "opus", fallback: ["claude/sonnet", "codex/gpt-5", "grok", "my-llm --x {prompt}"] } } })),
    ["claude/opus", "claude/sonnet", "codex/gpt-5", "grok/default", "my-llm --x {prompt}", "claude/default*"]);
  assert.deepEqual(names(res({ fallback: ["grok"], staff: { dev: { provider: "claude", model: "opus" } } })), ["claude/opus", "grok/default", "claude/default*"], "company list applies to staff without one");
  assert.deepEqual(A.parseFallback("haiku, codex/gpt-5,grok", "claude"), ["claude/haiku", "codex/gpt-5", "grok"]);
  assert.deepEqual(A.parseFallback("codex exec {prompt}", "claude"), ["codex exec {prompt}"]);
  assert.deepEqual(A.parseFallback("none", "claude"), []);

  // 2. Classification
  for (const s of ["There's an issue with the selected model (x). It may not exist or you may not have access to it.", "The 'gpt-x' model is not supported when using Codex with a ChatGPT account.", '{"error":{"code":"model_not_found"}}', "The model `gpt-9` does not exist or you do not have access to it.", "Unknown model: grok-0"])
    assert.equal(X.classifyAgentError("claude", s, 1).cause, "model", s);
  assert.equal(X.classifyAgentError("claude", "401 invalid x-api-key", 1).cause, "auth");
  assert.equal(X.classifyAgentError("codex", "429 rate limit reached for gpt-5", 1).cause, "rate_limit");
  const c3 = [{ provider: "claude" }, { provider: "claude" }, { provider: "grok" }, { provider: "claude", auto: true }];
  assert.equal(X.nextCandidate(c3, 0, "auth"), 2); assert.equal(X.nextCandidate(c3, 0, "model"), 1); assert.equal(X.nextCandidate(c3, 2, "quota"), -1); assert.equal(X.nextCandidate(c3, 2, "model"), 3);

  // 3. holding staff run path, with mock CLIs
  const mock = (name, body) => { writeFileSync(join(bin, name), `#!${process.execPath}\nconst a=process.argv.slice(2),m=a[a.indexOf(a.includes("--model")?"--model":"-m")+1],has=a.includes("--model")||a.includes("-m");require("fs").appendFileSync(${JSON.stringify(log)},${JSON.stringify(name)}+"/"+(has?m:"default")+"\\n");${body}`); chmodSync(join(bin, name), 0o755); };
  mock("claude", `if(has&&m==="old"){console.log(JSON.stringify({type:"result",is_error:true,result:"There's an issue with the selected model (old). It may not exist or you may not have access to it."}));process.exit(1)}
if(has&&m==="broke"){console.log(JSON.stringify({type:"result",is_error:true,result:"Credit balance is too low"}));process.exit(1)}
console.log(JSON.stringify({type:"result",structured_output:{summary:"claude ok"}}))`);
  mock("codex", `if(has&&m==="gone"){console.error("The model gone does not exist");process.exit(1)}console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify({summary:"codex ok"})}}))`);
  Object.assign(process.env, { HOME: home, PATH: `${bin}:${process.env.PATH}`, AH_POLICY: "off", AH_SKIP_KEYCHAIN: "1" });
  for (const k of ["AH_AGENT", "AH_MODEL", "AH_TEXT_MODEL", "ANTHROPIC_BASE_URL"]) delete process.env[k];
  const { runStaff } = await import("./provider-run.mjs");
  const run = async (staff) => { rmSync(log, { force: true }); A.saveAgentCfg(home, "acme", { staff: { dev: staff } }); const r = await runStaff({ home, company: "acme", role: "dev", kind: "code", prompt: "do it", cwd: repo, continue: false }); return { r, calls: readFileSync(log, "utf8").trim().split("\n") }; };
  let t = await run({ provider: "claude", model: "old" });
  assert.deepEqual(t.calls, ["claude/old", "claude/default"]); assert.equal(t.r.error, null); assert.equal(t.r.model, null); assert.equal(t.r.switched.length, 1);
  t = await run({ provider: "claude", model: "old", fallback: ["codex/gone", "claude/haiku"] });
  assert.deepEqual(t.calls, ["claude/old", "codex/gone", "claude/haiku"], "stderr-only errors are classified too"); assert.equal(t.r.provider, "claude"); assert.equal(t.r.model, "haiku");
  t = await run({ provider: "claude", model: "broke" });
  assert.deepEqual(t.calls, ["claude/broke"], "a billing error never changes the model by itself"); assert.match(t.r.error, /Credit balance/); assert.equal(t.r.switched, undefined);
  t = await run({ provider: "claude", model: "broke", fallback: ["codex"] });
  assert.deepEqual(t.calls, ["claude/broke", "codex/default"]); assert.equal(t.r.provider, "codex");
  t = await run({ command: "claude -p --model {model} {prompt}", model: "old" });
  assert.deepEqual(t.calls, ["claude/old", "claude/default"], "a fixed command drops its refused {model}");
  t = await run({ provider: "claude", model: "sonnet" });
  assert.deepEqual(t.calls, ["claude/sonnet"]); assert.equal(t.r.switched, undefined);

  // 4. Listener loop
  const tried = [];
  const { used } = await X.runWithFallback([{ label: "a", provider: "claude" }, { label: "b", provider: "claude" }, { label: "c", provider: "codex" }], async (c) => { tried.push(c.label); return c.label === "c" ? { ok: true } : { ok: false, out: "not logged in", code: 1, kind: "claude" }; }, { sleep: async () => {} });
  assert.equal(used.label, "c"); assert.deepEqual(tried, ["a", "c"]);

  // 5. Commands
  const cli = (...a) => execFileSync(process.execPath, [join(here, "agent-cli.mjs"), ...a, "--company", "acme"], { cwd: repo, encoding: "utf8", env: process.env });
  const saved = () => A.loadAgentCfg(home, "acme");
  assert.match(cli("set", "dev", "claude", "sonnet", "low", "--fallback", "haiku,codex/gpt-5"), /claude · sonnet - low; fallback claude\/haiku → codex\/gpt-5/);
  cli("set", "dev", "codex"); assert.equal(saved().staff.dev.model, undefined); assert.deepEqual(saved().staff.dev.fallback, ["claude/haiku", "codex/gpt-5"], "the list survives a provider change");
  cli("codex", "--model", "gpt-5"); cli("claude"); assert.equal(saved().agent, "claude"); assert.ok(!saved().model, "company switch drops the old model");
  cli("codex", "--staff", "qa", "--model", "gpt-5"); cli("claude", "--staff", "qa"); assert.equal(saved().staff.qa.provider, "claude"); assert.equal(saved().staff.qa.model, undefined);
  cli("set", "dev", "claude", "sonnet", "--fallback", "none"); assert.equal(A.resolveAgent({ cfg: saved(), text: false, role: "dev" }).fallback.length, 0);
  console.log("PASS model_fallback_test: all assertions passed");
} finally { rmSync(home, { recursive: true, force: true }); }
