// Run one staff call through its configured AgentProvider outside the listener (holding ceo, /ceo hook, delegated staff runs).
// Same resolution as lean runs: AH_* env > company staff mapping > global agents.json > defaults (agents.mjs resolveAgent).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as L from "./lean.mjs";
import { getProvider } from "./providers/index.mjs";
import * as S from "./subagent.mjs";
import * as POL from "./policy.mjs";
import * as X from "./resilience.mjs";
import { localStaffContext } from "./staff-context.mjs";
export function simpleSpawn(cwd, buf, pol = {}) {
  return (args, o = {}) => new Promise((res) => {
    const env0 = { ...(o.env ?? process.env), ...(o.home ? { GROK_HOME: o.home } : {}) }; delete env0.AGENTS_HOLDING_KEY; // staff runs never get server access
    const w = POL.wrapLaunch({ co: pol.company, role: pol.role, bin: o.bin, args, env: env0, cwd }), env = w.env; // unified staff policy: native config + OS sandbox
    const ch = spawn(w.bin, w.args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    ch.stdout.on("data", (d) => buf.push(d)); ch.stderr.on("data", (d) => { buf.err = ((buf.err ?? "") + d).slice(-4000); });
    const t = setTimeout(() => ch.kill("SIGTERM"), Number(process.env.AH_RUN_TIMEOUT_MS) || 15 * 60000);
    ch.on("close", (c, s) => { clearTimeout(t); res(c ?? s); }); ch.on("error", (e) => { buf.err = e.message; clearTimeout(t); res(127); });
  });
}
export async function runStaff({ home = homedir(), company, role, kind = "text", prompt, system, schema, cwd = process.cwd(), stageModel = null, noTools = false, context = null, files = [], attachments = [], history = null, continue: cont, opt = S.optOn() }) {
  // history is accepted only to be dropped: staff never get the chat history (subagent.mjs).
  let sess = null;
  const repoCfg = (() => { try { const j = JSON.parse(readFileSync(join(cwd, ".agents", "company.json"), "utf8")); return { ...j, staff: L.flattenStaffs(j.staffs ?? j.staff ?? {}) }; } catch { return {}; } })();
  const baseCfg = L.loadAgentCfg(home, company), cfg = { ...baseCfg, ...repoCfg, staff: { ...(baseCfg.staff ?? {}), ...(repoCfg.staff ?? {}) } }, text = kind !== "code";
  if (role) context = [context, localStaffContext(role, cfg.staff[role], cwd)].filter(Boolean).join("\n\n") || null;
  if (opt) { const sl = S.slimBrief(prompt, { cwd, history }); prompt = [sl.text, S.fileRefs([...files, ...sl.files], cwd)].filter(Boolean).join("\n\n");
    ({ system, context } = S.stablePrefix(system, context)); schema = schema ?? S.SUMMARY_SCHEMA; sess = S.sessionFor(home, { company, role, cwd, kind }, prompt, { continue: cont, contextHash: S.contextHash(system, context) }); }
  if (company && role) { const pol = POL.loadPolicy(home, company, role); context = [context, POL.rulesText(pol)].filter(Boolean).join("\n\n"); }
  prompt = POL.redactText(prompt); if (context) context = POL.redactText(context); if (system) system = POL.redactText(system);
  const r = L.resolveAgent({ cfg, text, role, stageModel });
  const logDir = join(home, ".config/agents-holding/logs"); mkdirSync(logDir, { recursive: true });
  const providers = { ...(L.loadGlobalCfg(home).providers ?? {}), ...(cfg.providers ?? {}) };
  const once = async (c, first) => {
    if (c.command) { const { runCommand, kindOf } = await import("./providers/command.mjs");
      const res = await runCommand(c.binding, { prompt, system, context, cwd, company, role }).catch((e) => ({ result: {}, exitCode: 1, error: e.message }));
      return { ...res, kind: kindOf(c.command), provider: "command", command: c.command, model: c.binding?.model ?? null, effort: c.binding?.effort ?? null }; }
    const buf = [], sid = (first && sess?.sid) || randomUUID(), resume = first && !!sess?.resume;
    const ctx = { spawn: simpleSpawn(cwd, buf, { company, role }), stdout: () => Buffer.concat(buf).toString("utf8"), leanHome: c.agent === "grok" ? L.leanGrokHome(home) : null, logDir, log: () => {} };
    let prov = {}, res;
    try { prov = await getProvider(c.agent, home, { providers }); res = await prov.run({ prompt, system, context, schema, kind, text, cwd, company, role, model: c.model, effort: c.effort, sid, resume, bin: c.bin, noTools, files: attachments }, ctx); }
    catch (e) { res = { result: {}, exitCode: 1, error: e.message }; }
    // A CLI that only wrote to stderr used to look like an empty answer.
    if (!res.error && res.exitCode && !Object.keys(res.result ?? {}).length) res = { ...res, error: String(buf.err || ctx.stdout().slice(-600) || `${c.agent} exited ${res.exitCode}`).trim().slice(-600) };
    if (opt && !res.error && (prov.supportsResume ?? false)) S.rememberSession(home, { company, role, cwd, kind }, sid, Date.now(), S.contextHash(system, context));
    return { ...res, kind: c.agent, reused: resume && (prov.supportsResume ?? false), provider: c.agent, model: c.model, effort: c.effort };
  };
  const cands = r.chain.map((c) => ({ ...c, provider: c.command ? null : c.agent })), switched = [];
  let i = 0, res = await once(cands[0], true);
  while (res.error) {
    const c = X.classifyAgentError(res.kind, res.error, res.exitCode), next = c.switchable ? X.nextCandidate(cands, i, c.cause) : -1;
    if (next < 0) break;
    switched.push(X.switchNote(L.getLang(), L.candidateLabel(cands[i]), L.candidateLabel(cands[next]), c));
    i = next; res = await once(cands[i], false);
  }
  const { kind: _kind, ...answer } = res;
  return { ...answer, ...(switched.length ? { switched } : {}), ...(opt && !res.command ? { short: S.shortResult(res.error ? { ...res.result, error: res.error } : res.result) } : {}) };
}
/** Several small same-type tasks -> as few staff calls as possible; returns one short result per task, in input order. */
export async function runBatch(tasks, common = {}) {
  const out = []; for (const b of S.batchTasks(tasks)) {
    const one = b.length === 1, t0 = b[0];
    const r = await runStaff({ ...common, role: t0.role, kind: t0.kind ?? "text", prompt: S.batchPrompt(b), schema: one ? undefined : S.BATCH_SCHEMA, continue: false });
    S.splitBatch(b, r.error ? { status: "blocked", summary: r.error } : r.result).forEach((x, n) => { out[b[n].i] = { ...x, batched: b.length, provider: r.provider }; });
  } return out;
}
