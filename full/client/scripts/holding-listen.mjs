#!/usr/bin/env node
import "./kc-guard.mjs"; // pin keychain calls to the real login keychain (never a dialog under a fake HOME)
// holding listener run: wake the LOCAL agent when the server broadcasts a next_action for this repo's company.
// Multi-project: one process for every repo in ~/.config/agents-holding/projects.json (see registry.mjs; --repo DIR = only that repo).
// Usage: holding listener run [--repo DIR] [--once] [--dry-jira] | [--run ISSUE --event E --stage S [--dry-jira]]   (license: $AGENTS_HOLDING_KEY or Keychain agents-holding-license|agents-holding-test-license)
// One agent run at a time; events arriving during a run are coalesced into one follow-up run. Logs: ~/Library/Logs/agents-holding/.
import * as O from "./outbound.mjs";
import { localMeta, crawlPublic } from "./skills.mjs";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, openSync, closeSync, unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import * as L from "./lean.mjs";
import { enrichBriefWithPackSkills, enrichBriefWithLocalSkills } from "./pack-skills.mjs";
import * as P from "./providers/index.mjs";
import * as R from "./registry.mjs";
import * as X from "./resilience.mjs";
import * as POL from "./policy.mjs";
import * as XT from "./crossteam.mjs";
import { client as jiraRaw } from "./jira.mjs";
import * as JR from "./jira-rules.mjs";
import * as ME from "./mirror-executor.mjs";
import { projectConfig } from "./server-mcp.mjs";
import { dispatchAvailableTerminal } from "./terminal-runtime.mjs";
import { atlassianToken } from "./attach.mjs";
import { isAutomationEcho } from "./listener-events.mjs";
import { readFileSync as readFileSync_AH } from "node:fs";
const AH_CLIENT_VERSION = (() => { try { return readFileSync_AH(new URL("./VERSION", import.meta.url), "utf8").trim(); } catch { return "0"; } })();

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const repoArg = opt("--repo");
// Accept a repo path, a registered repo name, or the current repo name.  In
// particular, from .../Nailly, `--repo Nailly` must not become
// .../Nailly/Nailly.
const onlyRepo = repoArg ? (() => {
  const raw = String(repoArg);
  const direct = resolve(raw);
  if (existsSync(direct)) return direct;
  const cwd = resolve(process.cwd());
  if (basename(cwd) === raw) return cwd;
  return direct;
})() : null;
let repo = onlyRepo ?? process.cwd(); // current run's repo (one run at a time; set per run by useCtx)
let runRepos = [repo];
const once = args.includes("--once");
const base = process.env.AH_URL ?? "https://mznrffnvmhmiudvfuquk.supabase.co";
const grokBin = process.env.GROK_BIN ?? "grok";
const logDir = join(homedir(), "Library/Logs/agents-holding");
mkdirSync(logDir, { recursive: true });
const logFile = join(logDir, "jira-listener.log");
process.title = "Jira Listener";
// Working/QC may legitimately spend a long time in host-native builds. Keep a
// safety cap, but do not kill normal Marlin integration work after 15 minutes.
// Projects can still override this with AH_RUN_TIMEOUT_MIN.
const runTimeoutMs = Number(process.env.AH_RUN_TIMEOUT_MIN ?? 60) * 60 * 1000; // hard cap per agent run
const stallMs = Number(process.env.AH_STALL_MIN ?? 5) * 60 * 1000;            // no session activity -> loud warning
const log = (...m) => { const l = `${new Date().toISOString()} ${m.join(" ")}`; appendFileSync(logFile, l + "\n"); console.log(l); };

function license() {
  // Env override, then macOS Keychain (agents-holding-license, then agents-holding-test-license). Never plaintext files.
  if (process.env.AGENTS_HOLDING_KEY) return process.env.AGENTS_HOLDING_KEY.trim();
  for (const svc of ["agents-holding-license", "agents-holding-test-license"]) {
    try { const v = execFileSync("security", ["find-generic-password", "-s", svc, "-a", process.env.USER ?? "", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); if (v) return v; } catch {}
  }
  throw new Error('no license: set AGENTS_HOLDING_KEY or: security add-generic-password -U -s agents-holding-license -a "$USER" -w');
}
const key = license();
// 1 key = 1 machine: per-machine id generated once by connect.sh/install.sh into the Keychain (agents-holding-device).
const device = (() => { if (process.env.AGENTS_HOLDING_DEVICE) return process.env.AGENTS_HOLDING_DEVICE.trim();
  try { return execFileSync("security", ["find-generic-password", "-s", "agents-holding-device", "-a", process.env.USER ?? "", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } })();
const deviceHeaders = device ? { "X-AH-Device": device, "X-AH-Device-Name": (process.env.AGENTS_HOLDING_DEVICE_NAME || hostname()).slice(0, 80) } : {};
// ---- project registry (many-to-many Jira boards <-> repos); old single-repo setup is migrated once ----
const jiraSite = (() => { try { return JSON.parse(readFileSync(join(homedir(), ".config/agents-holding/jira.json"), "utf8")).site ?? null; } catch { return null; } })();
let registry = R.load(homedir());
// The server owns Jira/company mapping. Refresh the local materialized view
// before routing, so a fresh machine can start from repo + company metadata.
if (registry) {
  try {
    const remote = await Promise.all(R.companies(registry).map((company) => projectConfig(company)));
    const synced = R.syncServerCompanies(registry, remote, { site: jiraSite });
    if (synced.changed.length) { R.save(homedir(), registry); log(`registry: synced ${synced.changed.length} Jira mapping(s) from server`); }
    for (const warning of synced.warnings) log(`registry: ${warning}`);
  } catch (e) { log(`registry: server mapping sync skipped: ${e.message}`); }
}
if (!registry) {
  registry = R.migrate(homedir(), onlyRepo ?? process.env.AH_REPO_DIR ?? process.cwd(), { site: jiraSite });
  if (!registry) throw new Error("no projects: run `holding project add --jira-project KEY` inside a repo");
  R.save(homedir(), registry); log(`registry: migrated ${registry.projects[0].path} into ${R.registryPath(homedir())}`);
}
const registration = R.reconcile(registry);
if (registration.repaired.length) { R.save(homedir(), registry); log(`registry: auto-repaired ${registration.repaired.length} canonical mapping issue(s)`); }
for (const issue of registration.issues) log(`registry: ${issue.code}: ${issue.message}`);
if (onlyRepo) {
  registry = { ...registry, projects: registry.projects.filter((p) => p.path === onlyRepo) };
  if (!registry.projects.length) { const m = R.migrate(homedir(), onlyRepo, { site: jiraSite }); if (!m) throw new Error(`${onlyRepo}: no .agents/company.json and not in projects.json`); registry = m; }
}
const companyList = R.companies(registry);
let company = companyList[0];
const envStatusSyncSec = process.env.AH_JIRA_RECONCILE_SEC === undefined ? null : Math.min(86400, Math.max(60, Number(process.env.AH_JIRA_RECONCILE_SEC) || 60));
const statusSyncSec = Object.fromEntries(companyList.map((c) => [c, 60]));
const statusSyncAt = Object.fromEntries(companyList.map((c) => [c, 0]));
for (const p of registry.projects) log(`project ${p.name} ${p.path} boards ${p.boards.map((b) => `${b.project_key}@${b.company}`).join(",")} settings ${JSON.stringify(p.settings ?? {})}`);

// Server health: down / 5xx / timeout / quota -> red warning + one notification; recovery -> reconcile missed Jira changes.
const server = { down: null };
function serverDown(c) {
  const first = !server.down || server.down.cause !== c.cause;
  server.down = { cause: c.cause, msg: c.msg, since: server.down?.since ?? new Date().toISOString(), until: c.cause === "quota" ? Date.now() + 60000 : 0 };
  if (!first && c.cause === "quota") return;
  log(`\x1b[31mSERVER ${c.cause.toUpperCase()}: ${c.msg}\x1b[0m`);
  L.writeStatus(homedir(), { server: { state: c.cause, msg: c.msg, since: server.down.since } });
  if (first || c.cause === "quota") L.desktopNotify(homedir(), "agents-holding", c.cause === "quota" ? X.QUOTA_MSG : `Server problem: ${c.msg}. Work pauses; missed Jira changes are replayed on recovery.`);
}
function serverUp() {
  if (!server.down) return; const was = server.down; server.down = null;
  log(`server back after ${was.cause} since ${was.since}; reconciling missed Jira changes`);
  L.writeStatus(homedir(), { server: { state: "ok", msg: "", since: null, recovered_at: new Date().toISOString() } });
  L.desktopNotify(homedir(), "agents-holding", "Server is back; replaying missed Jira changes");
  for (const c of companyList) reconcile(c, was.since).catch((e) => log("reconcile failed:", e.message));
}
// Credits: key inactive or out of credits -> the Jira Listener stops working (no agent runs) until the owner adds credits/renews;
// it keeps the heartbeat so it resumes by itself. Message from the server (language of the input).
const credit = { blocked: null };
function creditBlock(msg) {
  const m = String(msg ?? "").replace(/\s*\[AH_NO_CREDIT\]/, "").trim();
  if (credit.blocked) return; credit.blocked = { msg: m, since: new Date().toISOString() };
  log(`\x1b[31mJIRA LISTENER STOPPED: ${m}\x1b[0m`);
  L.writeStatus(homedir(), { credit: { blocked: true, msg: m, since: credit.blocked.since } });
  L.desktopNotify(homedir(), "agents-holding", `Jira Listener stopped: ${m}`);
}
function creditOk() {
  if (!credit.blocked) return; credit.blocked = null; log("credits available again: Jira Listener resumes");
  L.writeStatus(homedir(), { credit: { blocked: false, msg: "", since: null } });
  for (const c of companyList) reconcile(c, undefined, true).catch((e) => log("reconcile failed:", e.message));
}
async function mcp(name, a) {
  if (server.down?.cause === "quota" && Date.now() < (server.down.until ?? 0)) throw new X.ServerError(server.down);
  if (O.governed(name)) a = O.outbound(name, a); // single outbound allowlist (telemetry / crawl / billing)
  let r, body;
  try { r = await fetch(`${base}/functions/v1/mcp`, { method: "POST", signal: AbortSignal.timeout(Number(process.env.AH_MCP_TIMEOUT_MS ?? 60000)), headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-AH-Version": AH_CLIENT_VERSION, Authorization: `Bearer ${key}`, ...deviceHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: a } }) }); body = await r.text(); }
  catch (e) { const c = X.classifyServer({ err: e }); serverDown(c); throw new X.ServerError(c); }
  const c = X.classifyServer({ status: r.status, body });
  if (c.cause !== "ok" && c.cause !== "auth") { serverDown(c); throw new X.ServerError(c); }
  let j; try { j = JSON.parse(body); } catch { throw new Error(`${name} failed: HTTP ${r.status}`); } const t = j.result?.content?.[0]?.text;
  if (j.result?.isError && /quota|limit (reached|exceeded)/i.test(t ?? "")) { const q = { cause: "quota", msg: X.QUOTA_MSG }; serverDown(q); throw new X.ServerError(q); }
  if (j.result?.isError && /AH_NO_CREDIT/.test(t ?? "")) { creditBlock(t); throw new Error(`${name} stopped: ${t}`); }
  if (!t || j.result.isError) throw new Error(`${name} failed: ${t ?? JSON.stringify(j.error)}`);
  if (r.ok) serverUp();
  const v = JSON.parse(t);
  if (name === "listener_heartbeat") { if (v?.credit_blocked) creditBlock(v.credit_message); else creditOk(); }
  return v;
}

// ---- server-side last-seen heartbeat (for /listener and /doctor); best effort ----
const autostartPlist = join(homedir(), "Library/LaunchAgents/com.agentsholding.jira-listener.plist");
// Every 60s (server marks the Jira Listener offline after ~2.5 min without one). Back after an outage: post the offline
// comment once on every card that changed meanwhile (text from the server, task language), then reconcile replays the change.
const myJira = {}; // enterprise: this key's Jira account; work starts only on cards assigned to it
// Must be initialized before heartbeat/readiness can run. LaunchAgent recovery may
// invoke heartbeat during startup, before the Jira route configuration is loaded.
let lastBeat = 0;
const joined = new Set();
let listenerJira = false;
const readiness = () => joined.size === companyList.length && companyList.length > 0 && listenerJira;
const heartbeatIfStale = () => { if (Date.now() - lastBeat > 300000) heartbeat(); };
const heartbeat = (requested = "online") => { const state = requested === "stopped" ? "stopped" : (readiness() ? "online" : "starting"); if (state === "online") log("readiness online", companyList.join(",")); return (lastBeat = Date.now(), Promise.all(companyList.map((company) => mcp("listener_heartbeat", { company, host: hostname(), pid: process.pid, autostart: existsSync(autostartPlist), version: AH_CLIENT_VERSION, state, meta: { ...localMeta(), jira_ready: listenerJira, process_ready: true, realtime_ready: readiness() } })
  .then(async (r) => { if (r?.communication) commMode[company] = r.communication; if (r?.enterprise) myJira[company] = r.jira_account ?? null; if (envStatusSyncSec === null && Number.isInteger(r?.jira_status_sync_sec)) statusSyncSec[company] = Math.min(86400, Math.max(60, r.jira_status_sync_sec)); L.writeStatus(homedir(), { companies: { [company]: { heartbeat_at: new Date().toISOString(), heartbeat_ok: true, jira_status_sync_sec: envStatusSyncSec ?? statusSyncSec[company] } } });
    if (state !== "online" || !(r?.was_offline || r?.missed?.length)) return;
    log(`Jira Listener back online for ${company} (server saw it offline since ${r.offline_since ?? "?"}); ${r.missed?.length ?? 0} card(s) changed meanwhile`);
    for (const m of r.missed ?? []) if (m.issue && m.comment) await comms(m.issue, m.comment);
    reconcile(company, r.offline_since ?? undefined).catch((e) => log("reconcile failed:", e.message)); return true; })
  .catch((e) => { log("heartbeat failed:", e.message); L.writeStatus(homedir(), { companies: { [company]: { heartbeat_at: new Date().toISOString(), heartbeat_ok: false } } }); return false; })))).then((results) => {
    const ok = results.every(Boolean);
    L.writeStatus(homedir(), { listener_state: state, ...(ok && state === "online" ? { heartbeat_ok_at: new Date().toISOString() } : {}) });
    return ok;
  }); };
L.writeStatus(homedir(), { pid: process.pid, started_at: new Date().toISOString(), notify: L.notifyOn(homedir()), running: null, listener_state: "starting", companies: {} });
// Keep the server heartbeat comfortably below the watchdog's 150s stale window.
// This is also the Rust listener contract: heartbeat is liveness, not event polling.
setInterval(heartbeat, Number(process.env.AH_HEARTBEAT_SEC ?? 60) * 1000);

// Auto-Done / Verified on Develop: poll gh for real merged PRs linked to issue keys (never forge Jira events).
const mergedPrSeen = new Set();
async function pollMergedForProjects() {
  for (const prj of registry.projects) {
    let list = [];
    try { list = L.pollMergedPrs(prj.path, { sinceHours: Number(process.env.AH_PR_POLL_HOURS ?? 72) }); }
    catch (e) { log(`pr-poll ${prj.name}: ${e.message}`); continue; }
    for (const pr of list) {
      const id = `${prj.path}:${pr.number || pr.url}`;
      if (mergedPrSeen.has(id)) continue;
      const company = (prj.boards.find((b) => pr.key.startsWith(b.project_key + "-")) ?? prj.boards[0])?.company;
      if (!company) continue;
      try {
        const r = await mcp("pr_merged", { company, task: pr.key, base: pr.base, branch: pr.branch, pr_url: pr.url, title: pr.title });
        mergedPrSeen.add(id);
        log(`pr-merged ${pr.key}: ${pr.branch} -> ${pr.base} => stage ${r?.stage ?? "?"} (${pr.url ?? ""})`);
        if (r?.move_to && listenerJira) {
          try {
            const cfgPath = join(homedir(), ".config/agents-holding/jira.json");
            if (!existsSync(cfgPath)) { log(`pr-merged: no jira.json; server stage ${r.stage}, card not moved`); continue; }
            const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
            const site = String(cfg.site || "").replace(/\/$/, "");
            const tok = L.jiraToken(cfg); const a = tok ? "Basic " + Buffer.from(`${cfg.email}:${tok}`).toString("base64") : null;
            if (!a) { log("pr-merged: no Jira token in Keychain"); continue; }
            if (dryJira) { log(`JIRA (dry): transition ${pr.key} -> ${r.move_to}`); continue; }
            const tr = await fetch(`${site}/rest/api/3/issue/${encodeURIComponent(pr.key)}/transitions`, { headers: { Authorization: a, Accept: "application/json" } }).then((x) => x.json());
            const hit = (tr.transitions ?? []).find((x) => String(x.to?.name || "").toLowerCase() === String(r.move_to).toLowerCase());
            if (hit) {
              await fetch(`${site}/rest/api/3/issue/${encodeURIComponent(pr.key)}/transitions`, { method: "POST", headers: { Authorization: a, "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ transition: { id: hit.id } }) });
              log(`JIRA: moved ${pr.key} -> ${hit.to.name} (PR merged)`);
            } else log(`pr-merged: no Jira transition to "${r.move_to}" for ${pr.key}`);
          } catch (e) { log(`pr-merged jira move failed: ${e.message}`); }
        }
      } catch (e) {
        if (/no such task|not found|unknown|REJECTED/i.test(String(e.message))) mergedPrSeen.add(id);
        log(`pr-merged ${pr.key}: ${e.message}`);
      }
    }
  }
}
setInterval(() => { pollMergedForProjects().catch((e) => log("pr-poll failed:", e.message)); }, Number(process.env.AH_PR_POLL_SEC ?? 120) * 1000);
setTimeout(() => { pollMergedForProjects().catch((e) => log("pr-poll failed:", e.message)); }, 15_000);
// Periodic public-skill crawl (same privacy rules as `holding skill sync`; never runs scripts).
async function crawlSkillsForCompanies() {
  for (const company of companyList) {
    try {
      const results = await crawlPublic(homedir(), { company });
      for (const r of results) {
        if (r.status === "uploaded") log(`skill-crawl ${company}/${r.name}: uploaded ${r.files} file(s)`);
        else if (r.status === "error") log(`skill-crawl ${company}/${r.name}: ${r.error}`);
        else if (r.status === "held_back" || r.status === "blocked") log(`skill-crawl ${company}/${r.name}: ${r.status}`);
      }
    } catch (e) { log(`skill-crawl ${company}: ${e.message}`); }
  }
}
setInterval(() => { crawlSkillsForCompanies().catch((e) => log("skill-crawl failed:", e.message)); }, Number(process.env.AH_SKILL_CRAWL_SEC ?? 3600) * 1000);
setTimeout(() => { crawlSkillsForCompanies().catch((e) => log("skill-crawl failed:", e.message)); }, 45_000);


// Clean shutdown (launchctl bootout/unload, holding listener stop, Ctrl-C, logout): tell the server right away.
const activeWorkers = new Set();
// Track which issue owns a live provider worker. The durable issue lock is
// owned by the listener process, so checking only that PID cannot distinguish
// a live worker from a dead worker after a worker crash.
const activeWorkerIssues = new Set();
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { if (stopping) return; stopping = true;
  log(`\x1b[31m${sig}: Jira Listener stopping; telling the MCP server it is offline\x1b[0m`);
  L.writeStatus(homedir(), { stopped_at: new Date().toISOString(), stop_signal: sig });
  // A listener restart must not kill an active coding/QC worker.  Stop intake,
  // keep the child alive, and exit only after the current action has flushed its
  // checkpoint.  Startup recovery will pick it up if the host still kills us.
  log(activeWorkers.size ? `shutdown deferred: ${activeWorkers.size} active worker(s) still running` : "shutdown: no active workers");
  Promise.race([heartbeat("stopped"), new Promise((r) => setTimeout(r, 4000))]).then(() => { if (!activeWorkers.size) process.exit(0); }); });
process.on("SIGUSR1", () => heartbeat()); // `holding listener autostart on|off` pokes us to report the new state

// ---- one-at-a-time runner (token saving) ----
// One grok run at a time, per-issue queue (latest wins). Token saving:
//  * chained stages: the server's next_action returns the run of agent stages up to the next gate; the agent does them in ONE run,
//    and agent_move notices for the issue being run are ignored (a post-run check re-runs only if work is left);
//  * one grok session per task: resumed (--resume) after gates, fresh session + compact server context as fallback;
//  * per-stage model hint from the company flow (--model), overridable with AH_MODEL;
//  * deterministic Jira moves: the listener moves the card after the run (Jira REST with ~/.config/agents-holding/jira.json),
//    no AI tokens; --dry-jira prints every Jira action instead and denies the Jira MCP to the agent;
//  * tokens per run from the grok session usage.json -> jira-listener.log + report_usage (/billing usage per task/stage).
const dryJira = args.includes("--dry-jira");
let sessFile, sessions;
const loadSessions = () => { sessFile = join(homedir(), ".config/agents-holding", `sessions-${company}.json`); try { sessions = JSON.parse(readFileSync(sessFile, "utf8")); } catch { sessions = {}; } };
loadSessions();
const saveSessions = () => { try { writeFileSync(sessFile, JSON.stringify(sessions, null, 1), { mode: 0o600 }); } catch (e) { log("session store failed:", e.message); } };
// ~/.config/agents-holding/jira.json (chmod 600): {"site","email","keychain_service"} -- NO token. The API token lives in the macOS
// Keychain (security add-generic-password -s <keychain_service> -a <email> -w) and is read per request, kept in memory only.
const jiraCfg = await (async () => { try {
  const connected = await atlassianToken(homedir());
  if (connected) return connected;
  const p = join(homedir(), ".config/agents-holding/jira.json"); const j = JSON.parse(readFileSync(p, "utf8"));
  if (j.token) log("WARNING: jira.json contains a token; it is ignored. Move it to the Keychain and delete the field.");
  if (j.site && j.email && j.keychain_service) return { site: j.site, email: j.email, keychain_service: j.keychain_service, oauth: !!j.oauth };
  if (j.site && j.oauth) return { site: j.site, email: j.email || "", keychain_service: j.keychain_service || "", oauth: true };
  return null; } catch { return null; } })();
const lean = process.env.AH_LEAN !== "0";
// Prefer legacy API-token client; OAuth handled in jiraOps via attach.atlassianToken (no browser in launchd).
const jira = jiraCfg ? L.jiraClient(jiraCfg, { dry: dryJira, log }) : null;
if (!jira) log("Jira client: not ready (holding jira connect or Atlassian OAuth required); listener will remain offline until credentials are available.");
// Communication (per company, from the heartbeat; `holding company set communication jira+chat|chat`): everything the user must act on
// (question, 1/2/3, hire, blocked, gate, QC stop, failed, which repo) ALWAYS goes to the CEO inbox + an 'Agents Holding'
// notification; Jira comments only in jira+chat mode. Labels/status/assignee update in both modes. Runs never wait for input:
// they post the item and exit; the answer (Jira comment, /ceo or holding inbox reply) re-triggers the task from its checkpoint.
const commMode = {};
const WORKFLOW_FAILURE_LABEL = "ah-workflow-failed";
const TRANSIENT_LABELS = new Set(["agent-working", "ah-awaiting-user", "ah-assignment-required", WORKFLOW_FAILURE_LABEL, "ah-blocked", "ah-registration-required"]);
async function normalizeTaskLabels(issue, { keepWaiting = false, keepBlocked = false } = {}) {
  if (!jira || dryJira) return;
  try {
    const current = await jira.meta(issue);
    const remove = (current.labels ?? []).filter((label) =>
      TRANSIENT_LABELS.has(label) || /^terminal-/.test(label)
    ).filter((label) => !(keepWaiting && label === WAITING_LABEL) && !(keepBlocked && label === X.BLOCKED_LABEL));
    if (remove.length) {
      await jira.labels(issue, [], [...new Set(remove)]);
      log(`JIRA: cleaned transient labels ${issue}: ${remove.join(", ")}`);
    }
  } catch (e) { log(`Jira label cleanup failed for ${issue}: ${e.message}`); }
}
const mirrorCache = new Map();
const mirrorSeen = new Set();
const mirrorClients = new Map();
async function mirrorClient(source) {
  if (!source?.site || !jira) return jira;
  if (String(source.site).toLowerCase() === String(jiraCfg?.site ?? "").toLowerCase()) return jira;
  if (mirrorClients.has(source.site)) return mirrorClients.get(source.site);
  const cfg = await atlassianToken(homedir(), { site: source.site });
  if (!cfg) return null;
  const c = L.jiraClient(cfg, { dry: dryJira, log }); mirrorClients.set(source.site, c); return c;
}
async function mirrorSync(company, project, issue, status, updated) {
  if (!jira) return;
  let cfg = mirrorCache.get(company);
  if (!cfg || Date.now() - cfg.at > 30000) {
    try {
      const listed = await mcp("list_jira_mirrors", { company });
      const mirrors = listed.data ?? [];
      const mapped = await Promise.all(mirrors.map(async (m) => {
        try { return { ...m, tasks: (await mcp("list_jira_mirror_tasks", { company, mirror_id: m.id })).data ?? [] }; }
        catch { return { ...m, tasks: [] }; }
      }));
      cfg = { at: Date.now(), mirrors: mapped };
      mirrorCache.set(company, cfg);
    } catch (e) { log(`mirror config unavailable for ${company}: ${e.message}`); return; }
  }
  for (const m of cfg.mirrors) {
    const src = m.mirroring; const ctl = m.mirrorer;
    if (!src || !ctl || src.project_key !== project && ctl.project_key !== project) continue;
    const task = (m.tasks ?? []).find((t) => (t.source_issue === issue || t.control_issue === issue));
    if (!task) continue;
    const side = task.source_issue === issue && src.project_key === project ? "source" : task.control_issue === issue && ctl.project_key === project ? "mirror" : null;
    if (!side) continue;
    const executor = ME.createMirrorExecutor({ jira: { transition: async (targetIssue, targetStatus, meta) => {
      const target = meta?.side === "source" ? src : ctl;
      const client = await mirrorClient(target);
      if (!client) throw new Error(`no Jira credentials for mirror site ${target?.site ?? "unknown"}`);
      return client.transition(targetIssue, targetStatus, meta);
    }}, seen: mirrorSeen, log, notify: async (a) => {
      log(`mirror notification ${a.issue} -> ${a.status}`);
      try { await mcp("inbox_post", { company, issue: a.issue, kind: "other", need: "Mirror status update", body: `Mirror ${m.id}: ${a.status}` }); } catch (e) { log(`mirror notification failed: ${e.message}`); }
    }});
    await executor(m, { side, issue, status, updated, source_issue: task.source_issue, control_issue: task.control_issue });
  }
}
const ALLOW_JIRA_COMMENTS = process.env.AH_JIRA_COMMENTS === "1";
function appendTicketCache(issue, text, tag = "listener") {
  try {
    const key = String(issue ?? "").trim();
    if (!key) return;
    const dir = join(repo, ".agents", "cache", "tickets", key);
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString();
    appendFileSync(join(dir, "updates.md"), `\n### ${stamp} [${tag}]\n${String(text ?? "").trim()}\n`, "utf8");
  } catch (e) { log(`ticket cache write failed for ${issue}: ${e.message}`); }
}
async function comms(issue, text, kind = null) {
  appendTicketCache(issue, text, kind ?? "update");
  if (kind) {
    try { const it = await mcp("inbox_post", { company, issue, kind, need: L.INBOX_NEED[kind] ?? "needs you", body: String(text).slice(0, 8000) });
      log(`inbox: ${issue} ${kind} -> ${it.short_id}${it.new ? "" : " (updated)"}`);
      // User interaction is MCP/CEO inbox only. Never open a native dialog or
      // local action prompt for workflow questions, gates, or registration.
    } catch (e) { log(`inbox_post failed: ${e.message}`); }
  }
  if (!ALLOW_JIRA_COMMENTS || commMode[company] === "chat") return log(`local-first: logged ${issue} to .agents/cache/tickets/${issue}/updates.md (Jira comment skipped)`);
  if (!jira) return log(`JIRA (no client): ${String(text).slice(0, 160).replace(/\n/g, " ")}`);
  await jira.comment(issue, text).catch((e) => log("Jira comment failed:", e.message));
}
const WAITING_LABEL = "ah-awaiting-user";
const USER_RECOVERY_EVENTS = new Set(["user_move", "user_comment", "review_feedback", "work_started", "user_approved", "staff_chosen", "staffing_choice", "staffing_retry", "manual"]);
// A Jira status snapshot is itself a recovery signal.  The listener must not
// require a second manual transition after a QC/reopened failure: the current
// Jira card status is authoritative and reconcile/startup scans are designed
// precisely to recover missed events.
const STATUS_RECOVERY_EVENTS = new Set(["jira_startup_scan", "reconcile", "jira_reconcile", "status_sync", "jira_status_sync"]);
async function clearWaitingSignal(issue, event) {
  if (!jira || !USER_RECOVERY_EVENTS.has(event)) return;
  const coState = L.stateDir(homedir(), company);
  const prior = L.loadPlan(coState, issue);
  if (prior.workflow_blocked) L.savePlan(coState, issue, { workflow_blocked: null });
  try {
    const meta = await jira.meta(issue);
    if (!(meta.labels ?? []).includes(WAITING_LABEL)) return;
    await jira.labels(issue, [], [WAITING_LABEL]);
    const clearedMsg = `${L.staffTag("ceo")} WAITING CLEARED\nUser action received (${event}); resuming from the saved workflow checkpoint.`;
    appendTicketCache(issue, clearedMsg, "waiting-cleared");
    if (ALLOW_JIRA_COMMENTS) await jira.comment(issue, clearedMsg);
    log(`JIRA: cleared ${WAITING_LABEL} on ${issue} after ${event}`);
  } catch (e) { log(`Jira waiting flag clear failed for ${issue}:`, e.message); }
}
const ASSIGNMENT_LABEL = "ah-assignment-required", AGENT_OWNED_LABEL = "ah-agent-owned";
const claimInFlight = new Set();
async function ensureAgentOwnedAssignment(issue, na) {
  const qp = na?.queue_policy;
  if (!jira || qp?.enabled === false || qp?.assignment !== "connected_account" || !Array.isArray(qp.claim_stages) || !qp.claim_stages.includes(na.stage) || na.stage_definition?.gate || na.waiting) return true;
  if (claimInFlight.has(issue)) return false;
  claimInFlight.add(issue);
  const meta = await jira.meta(issue), current = meta.assignee?.accountId ?? null;
  if (current) { claimInFlight.delete(issue); return true; } // explicit assignment wins; never reassign a user-owned card.
  try {
    const account = await jira.assignSelf(issue);
    if (!account) throw new Error("connected Jira account could not be resolved");
    const after = await jira.meta(issue); if (after.assignee?.accountId && after.assignee.accountId !== account) { claimInFlight.delete(issue); log(`claim: ${issue} lost race to another assignee`); return false; }
    await jira.labels(issue, [AGENT_OWNED_LABEL], [ASSIGNMENT_LABEL]);
    if (!(meta.labels ?? []).includes(AGENT_OWNED_LABEL)) {
      const claimMsg = `[agent-holding] [Jira Listener] Task picked up from ${na.stage_definition.name}; assigned to the connected listener account and resuming from the current Jira checkpoint.`;
      appendTicketCache(issue, claimMsg, "claim");
      if (ALLOW_JIRA_COMMENTS) await jira.comment(issue, claimMsg);
    }
    await mcp("set_task_assignee", { company, task: issue, account });
    log(`claim: ${issue} -> connected Jira account at ${na.stage_definition?.name ?? na.stage}`); claimInFlight.delete(issue); return true;
  } catch (e) {
    if (!(meta.labels ?? []).includes(ASSIGNMENT_LABEL)) await jira.labels(issue, [ASSIGNMENT_LABEL]);
    await comms(issue, `[agent-holding] [Jira Listener] ASSIGNMENT REQUIRED\n${issue} is in agent-owned stage "${na.stage_definition.name}" but has no assignee. Automatic assignment to the connected listener account failed: ${e.message}. Reconnect Jira or grant Assign Issues permission, then reply in CEO/chat inbox; the listener will resume from this checkpoint.`, "assignment");
    log(`claim: ${issue} failed: ${e.message}`); claimInFlight.delete(issue); return false;
  }
}
async function announceWaiting(issue, na, p) {
  if (!jira || dryJira) return log(`JIRA (dry): waiting signal ${issue} (${na?.stage ?? "?"})`);
  try {
    const meta = await jira.meta(issue);
    if ((meta.labels ?? []).includes(WAITING_LABEL)) return;
    const reason = p.workflow_error ?? (na?.steps ?? []).filter(Boolean).join("\n") ?? `Waiting at ${na?.stage ?? "the current checkpoint"}.`;
    const text = `${L.staffTag("ceo")} WORKFLOW WAITING\n${reason}\n\nHow to continue:\n1. Complete the requested user action (for example: register/reconnect the terminal in this repo, run the exact command, or grant the required local permission).\n2. Comment on this ticket: HOLDING RESUME\n\nThe listener will clear the waiting checkpoint and resume automatically from ${na?.stage ?? "the current stage"}. Do not move the ticket manually unless the note explicitly asks for a status change.`;
    await jira.labels(issue, [WAITING_LABEL]);
    appendTicketCache(issue, text, "waiting");
    if (ALLOW_JIRA_COMMENTS) await jira.comment(issue, text);
    try { await mcp("inbox_post", { company, issue, kind: p.workflow_error ? "blocked" : "gate", need: "Jira workflow action required", body: text }); } catch (e) { log(`waiting inbox failed for ${issue}:`, e.message); }
    log(`JIRA: waiting signal ${issue} (${na?.stage ?? "?"})`);
  } catch (e) { log(`Jira waiting signal failed for ${issue}:`, e.message); }
}
const leanHome = lean ? L.leanGrokHome(homedir()) : null;
listenerJira = dryJira || !!jiraCfg; // prefer local deterministic Jira; the agent MCP is an optional fallback
// Contract marker: let listenerJira = dryJira || !!jiraCfg
let jiraRouteCheckedAt = 0;
async function refreshJiraRoute() {
  if (dryJira || !jiraCfg) { listenerJira = false; return false; }
  if (Date.now() - jiraRouteCheckedAt < 30_000) return listenerJira;
  jiraRouteCheckedAt = Date.now();
  try {
    const A = await atlassianToken();
    const auth = A?.jira ? A.auth() : (() => { const tok = L.jiraToken(jiraCfg); return tok ? "Basic " + Buffer.from(`${jiraCfg.email}:${tok}`).toString("base64") : null; })();
    const site = A?.jira ?? String(jiraCfg.site || "").replace(/\/$/, "");
    if (!auth || !site) throw new Error("no local Jira credential");
    const r = await fetch(`${site}/rest/api/3/myself`, { headers: { Authorization: auth, Accept: "application/json" } });
    if (r.status === 401 || r.status === 403) {
      // Refresh a revoked/rotated OAuth access token once before declaring the
      // listener disconnected. Expiry timestamps are not authoritative for
      // Atlassian tokens, which may be invalidated early.
      const fresh = await atlassianToken(homedir(), { force_refresh: true });
      if (fresh?.jira) {
        const retry = await fetch(`${fresh.jira}/myself`, { headers: { Authorization: fresh.auth(), Accept: "application/json" } });
        if (retry.ok) { listenerJira = true; log("local Jira OAuth token refreshed after authorization rejection"); return listenerJira; }
      }
      listenerJira = false;
      log(`local Jira API credential rejected (HTTP ${r.status}); Atlassian MCP fallback is disabled`);
    } else if (r.ok) listenerJira = true;
    else log(`local Jira credential probe returned HTTP ${r.status}; keeping current Jira route`);
  } catch (e) {
    listenerJira = false;
    log(`local Jira API credential unavailable; Atlassian MCP fallback is disabled (${e.message})`);
  }
  return listenerJira;
}
const sessDir = (sid, home = join(homedir(), ".grok")) => join(home, "sessions", encodeURIComponent(repo), sid);

// User events on the same card within AH_DEBOUNCE_SEC (default 15s) are coalesced into ONE run (latest notice wins):
// e.g. the user drags In Review -> Working AND comments the feedback = 2 webhooks, but one coding run.
const DEBOUNCED = new Set(["user_move", "user_comment", "review_feedback"]);
const debounceMs = Number(process.env.AH_DEBOUNCE_SEC ?? 15) * 1000, timers = new Map();
function debounce(p) {
  const k = `${p.company ?? company}/${p.issue ?? p.task_id ?? "?"}`;
  if (timers.has(k)) { clearTimeout(timers.get(k)); log(`debounce: ${k} ${p.event} replaces the queued notice`); }
  timers.set(k, setTimeout(() => { timers.delete(k); wake(p); }, debounceMs));
}
let running = false, runningIssue = null;
const pending = new Map(); // issue -> latest notice; unassigned start-stage cards remain queued here
const issueLockDir = join(homedir(), ".config/agents-holding/active-runs");
mkdirSync(issueLockDir, { recursive: true, mode: 0o700 });
const issueLockKey = (k) => Buffer.from(String(k)).toString("hex").slice(0, 180);
function acquireIssueLock(k) {
  const path = join(issueLockDir, `${issueLockKey(k)}.lock`);
  try { const fd = openSync(path, "wx", 0o600); writeFileSync(fd, JSON.stringify({ pid: process.pid, key: k, at: new Date().toISOString() })); closeSync(fd); return path; }
  catch {
    try {
      const old = JSON.parse(readFileSync(path, "utf8"));
      if (old.pid) {
        process.kill(old.pid, 0);
        // Locks are created by the listener before it spawns the provider
        // worker. A surviving old listener PID is therefore not proof that
        // the task worker is alive; after a listener restart it is a stale
        // lock and must be reclaimed.
        let cmd = "";
        try { cmd = execFileSync("ps", ["-p", String(old.pid), "-o", "command="], { encoding: "utf8" }); } catch {}
        if (!/Jira Listener|holding-listen/i.test(cmd)) return null;
      }
    } catch {}
    try { unlinkSync(path); const fd = openSync(path, "wx", 0o600); writeFileSync(fd, JSON.stringify({ pid: process.pid, key: k, at: new Date().toISOString() })); closeSync(fd); return path; } catch { return null; }
  }
}
function releaseIssueLock(path) { try { if (path) unlinkSync(path); } catch {} }
function clearStaleIssueRun(companyName, issue) {
  const st = L.stateDir(homedir(), companyName), ck = X.ckptLoad(st, issue);
  if (!ck?.running) return false;
  if (activeWorkerIssues.has(`${companyName}/${issue}`)) return false;
  const path = join(issueLockDir, `${issueLockKey(`${companyName}/${issue}`)}.lock`);
  let live = false;
  try {
    const owner = JSON.parse(readFileSync(path, "utf8"));
    if (owner.pid) { try { process.kill(owner.pid, 0); live = true; } catch {} }
  } catch {}
  if (live) return false;
  try { unlinkSync(path); } catch {}
  X.ckptSave(st, issue, { running: false, stale_recovered_at: new Date().toISOString() });
  log(`recovery: cleared stale running checkpoint ${companyName}/${issue}`);
  return true;
}
const queueKey = (p) => `${p.company ?? company}/${p.issue ?? p.task_id ?? "?"}`;
const queueOrder = (p) => [Number.isFinite(Number(p.priority)) ? Number(p.priority) : 100000, Date.parse(p.created ?? p.updated ?? "") || Number.MAX_SAFE_INTEGER, queueKey(p)];
function publishQueue() {
  const items = [...pending.values()].sort((a, b) => { const aa = queueOrder(a), bb = queueOrder(b); return aa[0] - bb[0] || aa[1] - bb[1] || aa[2].localeCompare(bb[2]); });
  L.writeStatus(homedir(), { queue: items.map((p) => ({ issue: p.issue ?? p.task_id, company: p.company ?? company, priority: p.priority ?? null, created: p.created ?? p.updated ?? null })) });
  return items;
}
function wake(p) {
  if (credit.blocked) { log(`stopped (${credit.blocked.msg}); ignoring ${p.event} ${p.issue ?? p.task_id ?? "?"}`); return; }
  const k = queueKey(p);
  // Consuming a recovery notice clears its persistent dedupe marker. If the
  // worker exits without advancing or blocking the task, the next reconcile
  // must see running=false and retry the same stage instead of going silent.
  if (p.event === "jira_startup_scan" || p.event === "reconcile") {
    const issue = p.issue ?? p.task_id;
    if (issue) X.ckptSave(L.stateDir(homedir(), p.company ?? company), issue, { recovery_dispatch_status: null, recovery_dispatch_at: null });
  }
  if (running) {
    if (p.event === "agent_move" && k === runningIssue) { log(`chain: ignoring agent_move ${k} -> ${p.stage} (the active run continues it)`); return; }
    const had = pending.has(k); pending.delete(k); pending.set(k, p); publishQueue();
    log(`busy (run active for ${runningIssue}); ${had ? "replaced queued" : "queued"} ${p.event} ${k} stage ${p.stage}; pending: ${[...pending.keys()].join(",")}`);
    return;
  }
  running = true; runningIssue = k;
  const lock = acquireIssueLock(k);
  if (!lock) { running = false; runningIssue = null; log(`skip duplicate active run for ${k}`); return; }
  run(p).catch((e) => log("run error", e.message)).finally(() => {
    releaseIssueLock(lock);
    running = false; runningIssue = null;
    if (pending.size) { const n = publishQueue()[0]; const k0 = queueKey(n); pending.delete(k0); publishQueue(); log("running queued notice", n.event, k0, "stage", n.stage); wake(n); }
    else if (once || opt("--run")) process.exit(0);
  });
}

// Route one notice to its repo(s): sets company/repo/runRepos for this run. Several candidate repos and no
// repo:<name> label / component -> one Jira comment asking which, nothing runs (never guess).
async function useCtx(p) {
  const issue = p.issue ?? p.task_id ?? "";
  company = p.company ?? company; loadSessions();
  // A foreground replay scoped to --repo may start from a parent/child repo while
  // the active company points at the other subscription. Resolve the board on that repo.
  let meta = { labels: [], components: [] };
  // --repo is an explicit manual replay scope; the default company supplied by
  // --run must not bypass repo-scoped routing for parent/child boards.
  const scopedRoute = onlyRepo ? R.routeForRepo(registry, { repo: onlyRepo, issue, site: jiraSite }) : null;
  if (scopedRoute?.company) company = scopedRoute.company;
  const cands = R.candidates(registry, { company, issue, site: jiraSite });
  if (cands.length > 1 && jira) { try { meta = await jira.meta(issue); } catch (e) { log(`route: Jira labels for ${issue} failed (${e.message})`); } }
  let r = scopedRoute ? R.routeForRepo(registry, { repo: onlyRepo, company, issue, site: jiraSite, ...meta }) : R.route(registry, { company, issue, site: jiraSite, ...meta });
  // OAuth may report an API cloud endpoint while the persisted board has its
  // human site hostname. If canonical company+project mapping is unique and
  // the repo/config are valid, repair the site mismatch silently; never do
  // this for missing or ambiguous registrations.
  if (r.none && !registration.issues.some((x) => x.path && registry.projects.some((p) => p.path === x.path && p.boards?.some((b) => b.project_key === String(issue).split("-")[0])))) {
    const canonical = R.candidates(registry, { company, issue, site: null });
    if (canonical.length === 1) r = R.route(registry, { company, issue, site: null, ...meta });
  }
  if (r.none) {
    const relevant = registration.issues.filter((x) => x.path && registry.projects.some((p) => p.path === x.path && p.boards?.some((b) => b.project_key === String(issue).split("-")[0])));
    const why = relevant.length ? relevant : [{ message: `no valid registered repo for Jira project ${String(issue).split("-")[0]}` }];
    const st = L.stateDir(homedir(), company), plan = L.loadPlan(st, issue);
    if (!plan.registration_asked) {
      if (jira) await jira.labels(issue, ["ah-registration-required"]).catch((e) => log(`route: ${issue} registration label failed: ${e.message}`));
      try { await comms(issue, R.registrationComment(issue, why), "registration"); } catch (e) { log(`route: ${issue} registration comment failed: ${e.message}`); }
      L.savePlan(st, issue, { registration_asked: true });
    }
    log(`route: ${issue} registration invalid; actionable Jira flag/comment emitted`); return false;
  }
  if (r.ask) {
    const st = L.stateDir(homedir(), company);
    if (!L.loadPlan(st, issue).repo_asked) { const t = R.askComment(issue, r.ask); await comms(issue, t, "repo"); L.savePlan(st, issue, { repo_asked: r.ask }); }
    log(`route: ${issue} feeds ${r.ask.join(",")}; no repo:<name> label/component -> asked on Jira, waiting`); return false;
  }
  runRepos = r.repos.map((x) => x.path); repo = runRepos[0]; runSettings = r.repos[0].settings ?? {};
  // Project-local overrides are intentionally not part of the shared flow
  // template. NAIL can opt into squash-at-develop in .agents/project.json.
  try {
    const localProject = JSON.parse(readFileSync(join(repo, ".agents", "project.json"), "utf8"));
    runSettings = { ...runSettings, ...localProject, ...(localProject.git ? { squash_merge: localProject.git.squash_merge, squash_target: localProject.git.squash_target } : {}) };
  } catch {}
  try {
    const localCompany = JSON.parse(readFileSync(join(repo, ".agents", "company.json"), "utf8"));
    if (localCompany.git?.branch_prefix) runSettings = { ...runSettings, branch_prefix: localCompany.git.branch_prefix };
    if (localCompany.staff_access) runSettings = { ...runSettings, staff_access: localCompany.staff_access };
    if (localCompany.providers) runSettings = { ...runSettings, providers: localCompany.providers };
    if (localCompany.language) runSettings = { ...runSettings, language: localCompany.language };
    if (localCompany.artifact_policy) runSettings = { ...runSettings, artifact_policy: localCompany.artifact_policy };
    // Staff launch commands are local-only. Never copy or trust a server roster
    // here: a company may contain private/personal roles that must not leak into
    // another checkout. Spawn resolution reads repo .agents/company.json below.
    // Project-local QC rules are an intentional override for the listener
    // bound to this repo. Keep them with the company config so every machine
    // gets the same terminal gate after checkout/update.
    if (localCompany.qc_policy) runSettings = { ...runSettings, qc_policy: localCompany.qc_policy };
    else if (localCompany.flow?.qc) runSettings = { ...runSettings, qc_policy: localCompany.flow.qc };
  } catch {}
  if (jira) {
    try {
      const fixed = await jira.meta(issue);
      if ((fixed.labels ?? []).includes("ah-registration-required")) await jira.labels(issue, [], ["ah-registration-required"]);
      const st = L.stateDir(homedir(), company); if (L.loadPlan(st, issue).registration_asked) L.savePlan(st, issue, { registration_asked: null });
    } catch (e) { log(`route: ${issue} registration recovery check failed: ${e.message}`); }
  }
  log(`route: ${issue} (${company}) -> ${r.repos.map((x) => x.name).join(", ")}`); return true;
}
let runSettings = {};

async function run(p, depth = 0) {
  const issue = p.issue ?? p.task_id ?? "";
  if (depth === 0 && !(await useCtx(p))) return;
  await refreshJiraRoute();
  await clearWaitingSignal(issue, p.event);
  let na = null;
  try {
    na = await mcp("next_action", { company, task: issue, listener_jira: listenerJira });
  } catch (e) {
    // Jira can transition before its webhook creates the server task. Bootstrap
    // from the card and retry; never launch an agent without a next_action.
    const msg = String(e?.message ?? e);
    if (/quota|limit (reached|exceeded)/i.test(msg) || server.down?.cause === "quota") {
      log(`paused ${issue}: MCP quota active; no agent dispatch`);
      return;
    }
    if (/task not found/i.test(msg) && jira && issue) {
      try {
        const card = await jira.issue(issue);
        const title = String(card?.fields?.summary ?? card?.summary ?? issue).slice(0, 300);
        const body = String(card?.fields?.description ?? card?.description ?? "").slice(0, 4000);
        await mcp("start_task", { company, title, body, issue_key: issue });
        na = await mcp("next_action", { company, task: issue, listener_jira: listenerJira });
        log(`next_action: bootstrapped missing task ${issue} for company ${company}`);
      } catch (boot) {
        log(`next_action failed for ${issue}: ${msg}; bootstrap failed: ${boot.message}`);
        return;
      }
    } else {
      log("next_action failed:", msg);
      return;
    }
  }
  if (na && runSettings.qc_policy) {
    na = { ...na, qc_policy: { ...(na.qc_policy ?? {}), ...runSettings.qc_policy,
      checks: runSettings.qc_policy.checks ?? na.qc_policy?.checks } };
  }
  if (na && !(await ensureAgentOwnedAssignment(issue, na))) return;
  // Reconcile is not a passive notification: it is the recovery path after a
  // missed Jira event.  Let the local runner continue from the reconciled
  // checkpoint even when the previous next_action response carried waiting.
  if ((na?.waiting || p.workflow_error) && p.event !== "manual" && !STATUS_RECOVERY_EVENTS.has(p.event)) { await announceWaiting(issue, na, p); log(`waiting ${issue}: ${na?.stage ?? "workflow-invalid"}`); return; }
  if (lean && na) {
    const correlationId = p.correlation_id ?? randomUUID();
    p = { ...p, correlation_id: correlationId };
    const startedAt = new Date().toISOString();
    const dispatch = { correlation_id: correlationId, status: "running", company, repo, issue, source_status: p.source_status ?? p.status ?? null,
      stage: na.stage, owner_role: na.staff?.[na.stage]?.role ?? na.owner_role ?? null, terminal_session_id: null, terminal_job_id: null, started_at: startedAt };
    const dispatchDir = L.stateDir(homedir(), company);
    X.ckptSave(dispatchDir, issue, { dispatch });
    log(`dispatch ${correlationId}: company=${company} repo=${repo} issue=${issue} stage=${na.stage} owner=${dispatch.owner_role ?? "unknown"} state=running`);
    try {
      await mcp("record_artifact", { company, task: issue, kind: "dispatch", body: JSON.stringify(dispatch), correlation_id: correlationId, role: dispatch.owner_role ?? "listener" });
    } catch (e) {
      const blocked = { ...dispatch, status: "blocked", error: `could not persist dispatch before staff start: ${e.message}`, finished_at: new Date().toISOString() };
      X.ckptSave(dispatchDir, issue, { dispatch: blocked, running: false });
      log(`dispatch ${correlationId} blocked before staff start: ${e.message}`);
      return;
    }
    await leanRun(p, na, depth);
    const ck = X.ckptLoad(dispatchDir, issue) ?? {}, current = ck.dispatch ?? dispatch;
    const status = na.waiting || ck.qc_remediation_blocked || ck.workflow_blocked ? "blocked" : ck.failed ? "failed" : "passed";
    const finished = { ...current, status, finished_at: new Date().toISOString(), error: ck.last_error ?? ck.failed ?? null };
    X.ckptSave(dispatchDir, issue, { dispatch: finished });
    await mcp("record_artifact", { company, task: issue, kind: "dispatch", body: JSON.stringify(finished), correlation_id: correlationId, role: dispatch.owner_role ?? "listener" })
      .catch((e) => log(`dispatch ${correlationId} final state could not be persisted: ${e.message}`));
    log(`dispatch ${correlationId}: state=${status}`);
    return;
  }
  const model = process.env.AH_MODEL || na?.model || null;
  const chainTxt = na?.chain?.length ? ` Chain these stages in this run: ${na.chain.map((c) => c.name).join(" -> ")}.` : "";
  const jiraTxt = dryJira
    ? ` DRY JIRA: never call any Jira/Atlassian tool. Print every Jira action you would take (comments, transitions, links) under "JIRA ACTIONS (dry)" instead.`
    : listenerJira ? ` Do NOT transition Jira cards (pass listener_jira=true to next_action/advance; the listener moves cards). Report Jira updates through Agents Holding workflow actions; never use an Atlassian MCP tool.`
    : ` Jira REST API access is unavailable and Atlassian MCP fallback is disabled. Do not mutate Jira; report the exact REST re-authentication needed.`;
  const prev = process.env.AH_RESUME === "0" ? null : sessions[issue];
  const resume = prev && existsSync(sessDir(prev));
  const prompt = resume
    ? `Continue task ${issue} (event ${p.event}, stage ${na?.stage ?? p.stage}). Call next_action (company ${company}, listener_jira=${listenerJira}) and do the current step(s).${chainTxt}${jiraTxt} Never set Done; stop at a user gate.`
    : `/ceo A next_action notice arrived for task ${issue} (event ${p.event}, stage ${na?.stage ?? p.stage}). Using the agents-holding MCP tools, call next_action for it (company ${company}, with_context=true, listener_jira=${listenerJira}); the returned context is the project brief, so do not re-read project docs unless needed. Do exactly the current step(s) locally with my own accounts and tools.${chainTxt}${jiraTxt} Advance only as the instructions allow; never set Done; stop at a user gate.`;
  const sid = resume ? prev : randomUUID();
  if (!resume) { sessions[issue] = sid; saveSessions(); }
  const out = join(logDir, `run-${Date.now()}.log`);
  const before = usageOf(sid);
  const gargs = grokArgs(prompt, sid, { resume, model });
  log("launch grok for", issue, resume ? "RESUME session" : "session", sid, model ? `model ${model}` : "", dryJira ? "(dry-jira)" : "", "->", out);
  const t0 = Date.now();
  const code = await spawnGrok(gargs, out, issue, sid);
  const wall = Date.now() - t0;
  log("grok exited", code, "for", issue, `after ${Math.round(wall / 1000)}s`);
  if (resume && code !== 0 && Date.now() - t0 < 20000 && depth === 0) { // resume failed: fresh session with the compact server context
    log("resume failed; retrying with a new session"); delete sessions[issue]; saveSessions(); return run(p, depth + 1);
  }
  // tokens for this run (delta of the session totals)
  const after = usageOf(sid);
  const d = after && { input: after.inputTokens - (before?.inputTokens ?? 0), output: after.outputTokens - (before?.outputTokens ?? 0), cached: after.cachedReadTokens - (before?.cachedReadTokens ?? 0),
    reasoning: (after.reasoningTokens ?? 0) - (before?.reasoningTokens ?? 0), calls: after.modelCalls - (before?.modelCalls ?? 0), model: after.primaryModelId };
  let na2 = null; try { na2 = await mcp("next_action", { company, task: issue, listener_jira: listenerJira }); } catch {}
  const stages = [na?.stage, na2?.stage].filter((x, i, a) => x && a.indexOf(x) === i).join(">");
  if (d) {
    log(`TOKENS ${issue} ${stages}: input ${d.input} output ${d.output} cached ${d.cached} reasoning ${d.reasoning} calls ${d.calls} model ${d.model} wall ${Math.round(wall / 1000)}s session ${sid}`);
    mcp("report_usage", { company, issue, stage: stages, session_id: sid, model: d.model, input_tokens: d.input, output_tokens: d.output, cached_tokens: d.cached, reasoning_tokens: d.reasoning, model_calls: d.calls, wall_ms: wall, dry: dryJira })
      .catch((e) => log("report_usage failed:", e.message));
  } else log(`TOKENS ${issue}: no usage.json for session ${sid}`);
  await jiraOps(issue);
  // chain safety net: work left (not waiting, stage moved) -> one more resumed run
  if (code === 0 && na2 && !na2.waiting && na2.stage !== na?.stage && depth < 3) { log(`post-run: ${issue} now ${na2.stage}, not waiting; continuing`); return run({ ...p, event: "chain", stage: na2.stage }, depth + 1); }
}

function usageOf(sid, home) { try { return JSON.parse(readFileSync(join(sessDir(sid, home), "usage.json"), "utf8")).session; } catch { return null; } }

function spawnGrok(gargs, out, issue, sid, o = {}) {
  return new Promise((res) => {
    const env = o.env ?? (o.home ? { ...process.env, GROK_HOME: o.home } : { ...process.env, AGENTS_HOLDING_KEY: key });
    if (o.home) delete env.AGENTS_HOLDING_KEY; // lean runs need no server access
    const launchCwd = o.cwd ?? repo;
    // Codex already enforces the local Holding policy through its generated
    // rules/hook.  The extra macOS seatbelt is unusable for repos under
    // protected folders on some managed Macs and makes the worker report a
    // false "no implementation" result before it can run build/test. Keep
    // native deny rules, but disable only that outer wrapper for Codex.
    const launchEnv = basename(o.bin ?? grokBin).replace(/\.exe$/, "") === "codex"
      ? { ...env, AH_SANDBOX: "off" }
      : env;
    const w = POL.wrapLaunch({ co: company, role: o.role ?? "staff", bin: o.bin ?? grokBin, args: gargs, env: launchEnv, cwd: launchCwd }); // unified staff policy + OS sandbox
    const spawnOne = (wrapped) => spawn("nice", ["-n", "10", wrapped.bin, ...wrapped.args], { cwd: launchCwd, env: wrapped.env, stdio: ["ignore", "pipe", "pipe"] });
    const ch = spawnOne(w);
    activeWorkers.add(ch.pid);
    activeWorkerIssues.add(`${company}/${issue}`);
    let lastOut = Date.now(); // claude/codex have no grok events file: stdout activity counts as progress
    let stderr = "", stdout = "";
    ch.stdout.on("data", (d) => { lastOut = Date.now(); stdout += d.toString(); appendFileSync(out, d); if (o.collect) o.collect.push(d); });
    ch.stderr.on("data", (d) => { lastOut = Date.now(); stderr += d.toString(); appendFileSync(out, d); });
    const t0 = Date.now(); let warned = "";
    const events = join(sessDir(sid, o.home), "events.jsonl");
    const watch = setInterval(() => {
      let lines = []; let mtime = o.env ? lastOut : t0;
      try { lines = readFileSync(events, "utf8").trim().split("\n"); mtime = Math.max(t0, statSync(events).mtimeMs); } catch {}
      const last = (() => { try { return JSON.parse(lines.at(-1)); } catch { return {}; } })();
      const idle = Date.now() - mtime;
      let why = "";
      if (last.type === "permission_requested" || last.phase === "permission_prompt") why = `WAITING FOR PERMISSION/INPUT (${last.tool_name ?? "?"})`;
      else if (/ask_?user|AskUserQuestion/i.test(lines.at(-1) ?? "")) why = "WAITING FOR USER ANSWER";
      else if (idle > stallMs) why = `STALLED ${Math.round(idle / 1000)}s, last event ${last.type ?? "?"} ${last.server_name ?? ""}${last.tool_name ? "/" + last.tool_name : ""}`;
      if (why && why.split(" ")[0] !== warned) { warned = why.split(" ")[0]; log(`!!! grok run for ${issue} (pid ${ch.pid}, session ${sid}) ${why}; see ${out}`); }
      if (Date.now() - t0 > runTimeoutMs) {
        log(`!!! grok run for ${issue} exceeded ${runTimeoutMs / 60000} min; killing pid ${ch.pid} (last: ${why || last.type || "?"})`);
        ch.kill("SIGTERM"); setTimeout(() => { try { ch.kill("SIGKILL"); } catch {} }, 10000);
        clearInterval(watch);
      }
    }, 15000);
    ch.on("close", (code, sig) => {
      activeWorkers.delete(ch.pid);
      activeWorkerIssues.delete(`${company}/${issue}`);
      clearInterval(watch);
      // macOS sandbox-exec can be present but unusable in managed/hosted terminals.
      // Retry once without the outer OS sandbox; the provider-native policy remains active
      // and this prevents a false "no commit" failure before the worker can read the repo.
      if (code !== 0 && w.sandbox === "sandbox-exec" && Date.now() - t0 < 15000 &&
          /(?:Operation not permitted|sandbox_apply|sandbox-exec)/i.test(`${stderr}\n${stdout}`) && !o._sandboxRetried) {
        log(`worker ${issue}: OS sandbox rejected process; retrying once with provider policy`);
        const env2 = { ...w.env, AH_SANDBOX: "off" };
        spawnGrok(gargs, out, issue, sid, { ...o, env: env2, _sandboxRetried: true, collect: o.collect }).then(res);
        return;
      }
      res(code ?? sig);
      if (stopping && !activeWorkers.size) process.exit(0);
    });
  });
}

// ---- lean run: scripts drive the stages, the model only writes text/code (see lean.mjs) ----
let stageModels = {}; // flow per-stage models of the current run (next_action model/chain[].model), honored by leanModel
async function leanModel(kind, issue, stage, prompt, role = null, context = null, options = {}) {
  const sid = randomUUID(), out = join(logDir, `run-${Date.now()}.log`), buf = [];
  const text = kind !== "code", schema = kind === "tech" ? L.TECH_SCHEMA : kind === "diagnosis" ? L.QC_DIAGNOSIS_SCHEMA : kind === "qc_review" ? L.QC_REVIEW_SCHEMA : kind === "habits" ? L.HABITS_SCHEMA : text ? L.TEXT_SCHEMA : L.CODE_SCHEMA, system = kind === "tech" ? L.TECH_SYSTEM : kind === "diagnosis" ? L.QC_DIAGNOSIS_SYSTEM : kind === "qc_review" ? L.QC_REVIEW_SYSTEM : kind === "habits" ? L.HABITS_SYSTEM : text ? L.TEXT_SYSTEM : null;
  const localCfg = L.loadAgentCfg(homedir(), company);
  let repoStaff = {};
  try {
    const localCompany = JSON.parse(readFileSync(join(repo, ".agents", "company.json"), "utf8"));
    // `staffs` is the local company schema. Read legacy `staff` for migration,
    // but never merge a server roster into executable bindings.
    const tree = localCompany.staffs ?? localCompany.staff ?? {};
    repoStaff = L.flattenStaffs(tree);
  } catch {}
  const rsv = L.resolveAgent({ cfg: {
    ...localCfg,
    ...runSettings,
    // Deliberately exclude runSettings.staff: server workflow settings may
    // describe roles, but must never provide executable staff bindings. The
    // only executable binding is the local repo's staff.<role>.command.
    staff: { ...(localCfg.staff ?? {}), ...repoStaff },
    providers: { ...(localCfg.providers ?? {}), ...(runSettings.providers ?? {}) },
  }, text, role,
    // Habit distillation is a background company-level call, not the Jira
    // stage owner. A server stage model may belong to an old provider (for
    // example Grok) after this company has moved its staff to Codex.
    stageModel: kind === "habits" ? null : stageModels[stage] ?? null });
  const localStaff = rsv.binding ?? {};
  if (localStaff.skills?.length) context = [context, `LOCAL STAFF SKILLS (${role}): ${localStaff.skills.map((s) => typeof s === "string" ? s : `${s.provider ?? "local"}/${s.name ?? s.id ?? "skill"}`).join(", ")}`].filter(Boolean).join("\n\n");
  if (localStaff.skills?.length) {
    const skillText = localStaff.skills.map((s) => typeof s === "string" ? { provider: "local", name: s } : s).map((s) => {
      if (s.provider !== "local" || !s.name) return null;
      for (const visibility of ["public", "private", "dependencies"]) {
        try { const p = join(repo, ".agents", "custom", "skills", visibility, s.name, "SKILL.md"); if (existsSync(p)) return `${s.name}: ${readFileSync(p, "utf8").slice(0, 4000)}`; } catch {}
      }
      return `${s.name}: local skill file not found`;
    }).filter(Boolean);
    if (skillText.length) context = [context, `LOCAL SKILL CONTENT:\n${skillText.join("\n\n")}`].filter(Boolean).join("\n\n");
  }
  if (localStaff.description) context = [context, `LOCAL STAFF DESCRIPTION (${role}): ${typeof localStaff.description === "string" ? localStaff.description : JSON.stringify(localStaff.description)}`].filter(Boolean).join("\n\n");
  if (localStaff.responsibilities?.length) context = [context, `LOCAL STAFF RESPONSIBILITIES (${role}): ${localStaff.responsibilities.join("; ")}`].filter(Boolean).join("\n\n");
  if (runSettings.language?.rule) context = [context, `LANGUAGE AND ARTIFACT POLICY:\n${runSettings.language.rule}`].filter(Boolean).join("\n\n");
  if (runSettings.artifact_policy) context = [context, `ARTIFACT POLICY:\n${JSON.stringify(runSettings.artifact_policy)}`].filter(Boolean).join("\n\n");
  if (localStaff.parent) context = [context, `LOCAL STAFF MANAGER: ${localStaff.parent}`].filter(Boolean).join("\n\n");
  const CM = await import("./providers/command.mjs");
  const cmds = rsv.chain.map((r) => ({ label: L.candidateLabel(r), provider: r.command ? null : r.agent, auto: !!r.auto, rsv: r }));
  const cliKind = (r) => r.command ? CM.kindOf(r.command) : r.agent;
  const lang = L.getLang(), stp = L.stateDir(homedir(), company);
  try {
    const { value, used } = await X.runWithFallback(cmds, async (cm, { resume }) => {
      try { return { ok: true, value: await leanModelOnce(kind, issue, stage, resume ? `${prompt}\n\n${L.resumeHint(L.loadPlan(stp, issue), X.ckptLoad(stp, issue))}` : prompt, role, context, cm.rsv, { sid, out, buf, text, schema, system, options }) }; }
      catch (e) { if (!e.agentOut) throw e; return { ok: false, out: e.agentOut, code: e.agentCode, kind: cliKind(cm.rsv) }; }
    }, {
      onRetry: async (cm, c, ms) => { log(`lean ${kind} ${issue}: ${cm.label} ${c.cause}${ms ? `; backoff ${Math.round(ms / 1000)}s` : "; retrying fresh from the checkpoint"}`); X.ckptSave(stp, issue, { last_error: c.cause }); },
      onSwitch: async (from, to, c) => { log(`lean ${kind} ${issue}: ${from.label} ${c.cause} -> fallback ${to.label}`); await comms(issue, `[agent-holding] ${X.switchNote(lang, from.label, to.label, c)}`); },
    });
    if (used !== cmds[0]) log(`lean ${kind} ${issue}: done by fallback ${used.label}`);
    return value;
  } catch (e) { if (e.agent) e.cmd = cmds.at(-1).label; throw e; }
}
async function leanModelOnce(kind, issue, stage, prompt, role, context, rsv, { sid, out, buf, text, schema, system, options = {} }) {
  buf.length = 0;
  const { agent, model, effort, bin, command, binding } = rsv;
  const prov = command ? (await import("./providers/command.mjs")).commandProvider(binding) : await P.getProvider(agent, homedir());
  log(`lean ${kind} call for ${issue} ${stage}${role ? ` staff ${role}` : ""} agent ${agent} session ${sid} ${model ?? "default model"}${effort ? ` effort ${effort}` : ""} prompt ${prompt.length} chars -> ${out}`);
  // AgentProvider protocol (providers/): built-in CLIs spawn via ctx.spawn; HTTP providers (openai-compatible, custom) run their own loop
  const workerCwd = options.cwd ?? repo;
  const ctx = { spawn: (args, so = {}) => { if (so.env) delete so.env.AGENTS_HOLDING_KEY; return spawnGrok(args, out, issue, sid, { collect: buf, role, cwd: workerCwd, ...so }); },
    stdout: () => Buffer.concat(buf).toString("utf8"), grokUsage: (s) => usageOf(s, leanHome), leanHome, logDir, log: (m) => log(`lean ${kind} ${issue}: ${m}`) };
  const t0 = Date.now();
  if (role) context = [context, POL.rulesText(POL.loadPolicy(homedir(), company, role))].filter(Boolean).join("\n\n");
  // Manager roles coordinate; they do not become the implementation worker.
  // The selected provider owns the native child-agent/thread creation.
  if (role && /(?:^|[-_])(ceo|lead|manager|director)(?:$|[-_])/i.test(role)) {
    context = [context, `MANAGER ORCHESTRATION CONTRACT: You are ${role}, a manager/lead. Do not implement the task yourself when another staff role is appropriate. Use this provider's native sub-agent mechanism to spawn the next staff/lead, pass only the slim task brief and required paths, wait for the child result, then return a concise orchestration result. Select the child from the company roster/skills and workflow; do not hard-code a provider. If the task requires user communication, delegate to ba-user; for a new plan use po-new; for a plan correction use po-modify; for technical implementation delegate to the appropriate IC; for QC delegate to the configured QC role.`].filter(Boolean).join("\n\n");
  }
  prompt = POL.redactText(prompt); if (context) context = POL.redactText(context);
  const res = await prov.run({ prompt, system, context, schema, kind, text, cwd: workerCwd, model, effort, sid, bin, company, role }, ctx).catch((e) => ({ result: {}, usage: null, exitCode: 1, error: e.message }));
  const wall = Date.now() - t0, code = res.exitCode ?? 0;
  if (res.text) appendFileSync(out, res.text); // HTTP providers: keep the answer in the run log too
  const r = res.result, u = res.usage;
  if (res.error) log(`lean ${kind} ${agent} error for ${issue}: ${String(res.error).slice(0, 200)}`);
  if (u) {
    log(`TOKENS ${issue} ${stage}: input ${u.input} output ${u.output} cached ${u.cached} reasoning ${u.reasoning} calls ${u.calls} model ${u.model ?? agent} wall ${Math.round(wall / 1000)}s session ${sid} (lean ${kind}, ${agent})`);
    mcp("report_usage", { company, issue, stage, session_id: sid, model: u.model ?? agent, input_tokens: u.input, output_tokens: u.output, cached_tokens: u.cached,
      reasoning_tokens: u.reasoning, model_calls: u.calls, wall_ms: wall, dry: dryJira }).catch((e) => log("report_usage failed:", e.message));
  } else log(`TOKENS ${issue} ${stage}: no usage reported by ${agent}`);
  const outTxt = () => { let t = ""; try { t = readFileSync(out, "utf8").slice(-6000); } catch {} return `${t}\n${ctx.stdout().slice(-4000)}\n${res.error ?? ""}`; };
  if (code !== 0) { log(`lean ${kind} call exited ${code} for ${issue}`);
    const e = new Error(code === "SIGTERM" || code === "SIGKILL" ? `${kind} call timed out (${runTimeoutMs / 60000} min cap)` : `${kind} call exited ${code}`);
    e.agentOut = outTxt(); e.agentCode = code; e.command = `${agent}${model ? ` -m ${model}` : ""}${effort ? ` --effort ${effort}` : ""}`;
    throw e; }
  if (res.error && !Object.keys(r ?? {}).length && X.classifyAgentError(command ? "command" : agent, res.error, 1).cause === "model") {
    const e = new Error(`${kind} call refused the model`); e.agentOut = String(res.error); e.agentCode = 1; throw e; } // some CLIs report it and still exit 0
  const sig = L.compactionSignal(outTxt());
  if (sig && (!r || !Object.keys(r).length)) { const e = new Error(`${kind} call lost its context (${sig})`); e.agentOut = `compacted conversation: ${sig}`; e.agentCode = 1; throw e; }
  if (sig) log(`lean ${kind} ${issue}: compaction signal "${sig}" (answer kept; checkpoint saved)`);
  return r;
}
// Visibility wrapper: Jira "agent-working" label while the run works, "Started <stage>…" once per stage, "Failed <stage>: why" on error,
// macOS notifications (holding notify on|off), local status file for `holding status`.
async function leanRun(p, na, depth = 0) {
  const issue = na.issue ?? p.issue ?? p.task_id; const vis = { labeled: false, started: new Set(), stage: na.stage, staff: L.stageStaff(na, na.stage), worked: false };
  const initialState = L.stateDir(homedir(), company);
  const qcBlocked = !!L.loadPlan(initialState, issue).qc_remediation_blocked;
  await normalizeTaskLabels(issue, { keepWaiting: !!na.waiting, keepBlocked: qcBlocked });
  try { const r = await leanRunInner(p, na, depth, vis);
    { const stp = L.stateDir(homedir(), company), ck = X.ckptLoad(stp, issue); if (ck?.blocked || ck?.failed) { X.ckptSave(stp, issue, { blocked: null, failed: null }); if (jira) await jira.labels(issue, [], [X.BLOCKED_LABEL, WORKFLOW_FAILURE_LABEL]).catch(() => {}); }
      if (ck?.qc_remediation_blocked && depth === 0) { L.desktopNotify(homedir(), `agents-holding: ${issue} QC blocked`, "QC evidence needs a user decision; automatic remediation paused."); L.writeStatus(homedir(), { last_run: { issue, result: "BLOCKED QC: no actionable progress or check execution evidence; waiting for user action", at: new Date().toISOString() } }); } }
    const finalCk = X.ckptLoad(L.stateDir(homedir(), company), issue);
    if (vis.worked && depth === 0 && !finalCk?.qc_remediation_blocked) { L.desktopNotify(homedir(), `agents-holding: ${issue}`, `Finished ${L.stageTitle(vis.stage)}`); L.writeStatus(homedir(), { last_run: { issue, result: `ok (${vis.stage})`, at: new Date().toISOString() } }); }
    return r; }
  catch (e) {
    log(`lean run ${issue} FAILED in ${vis.stage}: ${e.message}`);
    const stp = L.stateDir(homedir(), company);
    const detail = [e.message, e.agentCode !== undefined && `exit_code=${e.agentCode}`, e.command && `command=${e.command}`, e.agentOut && `stderr/progress:\n${String(e.agentOut).slice(-5000)}`].filter(Boolean).join("\n");
    X.ckptSave(stp, issue, { stage: X.ckptLoad(stp, issue)?.stage ?? vis.stage, failed: e.message.slice(0, 200), failure: { message: e.message, command: e.command ?? null, exit_code: e.agentCode ?? null, stderr_progress: String(e.agentOut ?? "").slice(-5000), at: new Date().toISOString() }, blocked: e.agent?.cause ?? null });
    if (e.server) {
      // Infrastructure/auth failures must not leave a durable run stuck at
      // running=true forever. Keep the current stage and evidence, close the
      // run lock, and let the next Jira reconcile/startup recovery replay it.
      X.ckptSave(stp, issue, { running: false, last_error: e.message.slice(0, 500) });
      L.writeStatus(homedir(), { last_run: { issue, result: `PAUSED ${vis.stage}: ${e.message.slice(0, 120)}`, at: new Date().toISOString() } });
      return;
    } // server problem: already warned; resumes from the checkpoint on the replay
    if (e.agent) {
      if (jira) { await jira.labels(issue, [X.BLOCKED_LABEL]).catch((x) => log("Jira label failed:", x.message));
        await comms(issue, `${L.staffTag(vis.staff)} ${X.blockedComment(L.getLang(), e.agent, { cmd: e.cmd, stage: L.stageTitle(vis.stage), tried: e.tried ?? [] })}`, "blocked"); }
      L.desktopNotify(homedir(), `agents-holding: ${issue} agent blocked`, `${e.agent.kind} ${e.agent.cause}${e.agent.fix ? ` - fix: ${e.agent.fix}` : ""}`);
      L.writeStatus(homedir(), { last_run: { issue, result: `BLOCKED ${vis.stage}: ${e.agent.kind} ${e.agent.cause}`, at: new Date().toISOString() } });
      return;
    }
    if (jira && /git staging|commit failed|\.agents\//i.test(String(e.message))) await jira.labels(issue, [WORKFLOW_FAILURE_LABEL]).catch((x) => log("workflow failure label failed:", x.message));
    await comms(issue, `${L.failedComment(vis.staff, vis.stage, e.message)}\n\nFailure evidence:\n${detail}\n\nNext action: remain in ${L.stageTitle(vis.stage)}; fix the failed command/evidence and rerun from this checkpoint.`, "failed");
    L.desktopNotify(homedir(), `agents-holding: ${issue} FAILED`, `${L.stageTitle(vis.stage)}: ${e.message}`);
    L.writeStatus(homedir(), { last_run: { issue, result: `FAILED ${vis.stage}: ${String(e.message).slice(0, 120)}`, at: new Date().toISOString() } });
  } finally {
    if (vis.labeled && jira) await jira.label(issue, "remove").catch((x) => log("Jira label remove failed:", x.message));
    if (depth === 0) L.writeStatus(homedir(), { running: null });
  }
}
async function leanRunInner(p, na, depth, vis) {
  const issue = na.issue ?? p.issue ?? p.task_id; const st = L.stateDir(homedir(), company); let saved = L.loadPlan(st, issue);
  if (saved.qc_remediation_blocked) {
    if (!USER_RECOVERY_EVENTS.has(p.event)) {
      log(`lean: ${issue} waiting for user action after QC remediation stopped: ${saved.qc_remediation_blocked.reason ?? "previous retry policy paused this task"}`);
      return;
    }
    L.savePlan(st, issue, { qc_remediation_blocked: null, qc_remediation_attempts: 0, qc_failure_signature: null, qc_failure_history: [] });
    X.ckptSave(st, issue, { qc_remediation_blocked: null });
    if (jira) await jira.labels(issue, [], [X.BLOCKED_LABEL]).catch((e) => log(`Jira blocked label cleanup failed: ${e.message}`));
    saved = { ...saved, qc_remediation_blocked: null, qc_remediation_attempts: 0, qc_failure_signature: null, qc_failure_history: [] };
    log(`lean: ${issue} explicit user action cleared QC remediation block`);
  }
  const recoveredByReconcile = saved.workflow_blocked && STATUS_RECOVERY_EVENTS.has(p.event) && na.stage;
  if (saved.workflow_blocked && !USER_RECOVERY_EVENTS.has(p.event) && !recoveredByReconcile) {
    log(`lean: ${issue} waiting for user workflow action (${saved.workflow_blocked.from} -> ${saved.workflow_blocked.to})`);
    return;
  }
  if (recoveredByReconcile) {
    L.savePlan(st, issue, { workflow_blocked: null });
    log(`lean: ${issue} reconcile detected recovery (${saved.workflow_blocked.from} -> ${na.stage}); cleared workflow block`);
  }
  let iss = { key: issue, summary: na.title ?? "", description: String(na.request ?? "").slice(0, 1500), comments: [] };
  const readKey = opt("--jira-read-as") || process.env.AH_JIRA_READ_AS || issue; // dry replays may read the real issue (GET only)
  if (jira) { try { iss = { key: issue, ...L.compactIssue(await jira.issue(readKey)) }; } catch (e) { log(`lean: Jira read ${readKey} failed (${e.message}); using server title/request`); } }
  const fb = L.feedbackOf(na);
  { const userC = [...(iss.comments ?? [])].reverse().find((c) => !/^\[agent-holding\]/.test(String(c.t ?? ""))); // reply language: latest user comment, else the card
    const lang = L.setLang(L.pickLang(L.loadAgentCfg(homedir(), company).lang, userC?.t, `${iss.summary}\n${iss.description ?? ""}`)); if (lang !== "en") log(`lean ${issue}: output language ${lang}`); }
  L.cacheStageOwners(homedir(), na.stage_owners);
  stageModels = { ...stageModels, ...Object.fromEntries([[na.stage, na.model ?? null], ...(na.chain ?? []).map((c) => [c.stage, c.model ?? null])].filter(([, m]) => m)) }; // single source = server STAGE_OWNERS; cached for runs without it
  const habits = L.loadHabits(homedir(), company);
  vis.briefs ??= {};
  const brief = async (role) => { // persona + 2 relevant own skills, summaries only (~1.5k tokens max), once per role per run
    if (!role || process.env.AH_BRIEF === "0") return null;
    if (!(role in vis.briefs)) { try { vis.briefs[role] = await mcp("staff_brief", { company, role, text: `${iss.summary}\n${iss.description}`.slice(0, 2000), max_skills: 2 }); } catch (e) { log(`staff_brief ${role} failed: ${e.message}`); vis.briefs[role] = null; } }
    return enrichBriefWithLocalSkills(company, role, enrichBriefWithPackSkills(company, role, vis.briefs[role]));
  };
  const say = async (staff, t0, kind = null) => { const t = staff === false ? t0 : `${L.staffTag(staff)} ${t0}`; // every comment: [agent-holding] [<staff name>] ...
    if (dryJira && !jira) return log(`JIRA (dry): comment ${issue} "${t.slice(0, 160).replace(/\n/g, " ")}"`);
    await comms(issue, t, kind);
  };
  if (na.waiting) return log(`lean: ${issue} waiting (${na.stage})`);
  const record = (kind, body) => mcp("record_artifact", { company, task: issue, kind, body: body || kind, correlation_id: p.correlation_id, role: "agent" }).catch((e) => log(`record ${kind} failed:`, e.message));
  const advance = async (from, to, art) => {
    for (let i = 0; i < 2; i++) {
      try { const r = await mcp("advance", { company, task: issue, to_stage: to, listener_jira: true });
        const synced = await jiraOps(issue);
        if (listenerJira && !dryJira && (!synced || !(await jiraAtStage(issue, to)))) {
          try { await mcp("hold_transition", { company, task: issue, stage: to, reason: "Jira transition did not read back at target status" }); }
          catch (e) { log(`lean: ${issue} transition retry state failed: ${e.message}`); }
          throw new Error(`JIRA_TRANSITION_UNVERIFIED: ${issue} did not read back in ${to}; stage is held for retry`);
        }
        log(`lean: ${issue} ${from} -> ${r.stage}`);
        if (jira && r.stage !== "done") { const role = L.stageRole(na, r.stage, { developer: L.loadPlan(st, issue).developer }); if (role && vis.staffRole !== role) { vis.staffRole = role; await jira.staffLabel(issue, role, L.loadAgentCfg(homedir(), company).staff?.[role]?.jira_user || null).then(async (acct) => { if (!acct) return null; const cur = await jira.meta(issue).catch(() => null); if (cur?.assignee?.accountId === acct) return null; return mcp("set_task_assignee", { company, task: issue, account: acct }).catch((e) => log("persist assignee failed:", e.message)); }).catch((e) => log("Jira staff label failed:", e.message)); } } // staff:<id> = owner of the stage just entered
        X.ckptSave(st, issue, { stage: r.stage, done: [] });
        vis.gates ??= new Set();
        if (r.stage === to && L.GATE_HINTS[to] && !vis.gates.has(to)) { vis.gates.add(to); await say(false, L.gateComment(L.stageStaff(na, to), to), "gate"); } // explicit gate: how to approve / revise
        return true; }
      catch (e) {
        const m = e.message.match(/kind=(\w+)/);
        if (i || !m) {
          log(`lean: advance ${from} -> ${to} failed: ${e.message}`);
          // A Jira workflow may reject an automated recovery transition (most
          // commonly QC -> Reopened). Mark the issue as waiting instead of
          // allowing reconcile/comments to start another Working/QC loop.
          if (/Reopened can only be entered by the user|workflow.*reject|transition.*not allowed/i.test(String(e.message))) {
            if (to === "coding" && jira) {
              try {
                await jira.transition(issue, "Working");
                X.ckptSave(st, issue, { stage: "coding", done: [], workflow_blocked: null, failed: null, running: true });
                log(`lean: ${issue} ${from} -> coding restored Jira status directly after workflow rejection`);
                return true;
              } catch (jiraError) { log(`lean: ${issue} direct Jira Working recovery failed: ${jiraError.message}`); }
            }
            // Reopened is a user-only Jira status in some company workflows.
            // It is not a reason to freeze the local workflow: QC failure is
            // already recorded, so continue from Working (or the configured
            // earlier technical stage) and let the next Jira reconciliation
            // mirror the actual card status. Reopened remains available for
            // an explicit user action later in the flow.
            const fallback = to === "reopened"
              ? ((na.flow_stages ?? []).includes("coding") ? "coding" : ((na.flow_stages ?? []).includes("pre_coding") ? "pre_coding" : null))
              : null;
            if (fallback) {
              try {
                const r = await mcp("advance", { company, task: issue, to_stage: fallback, listener_jira: true });
                await jiraOps(issue);
                X.ckptSave(st, issue, { stage: r.stage ?? fallback, done: [], workflow_blocked: null, failed: null, running: true });
                log(`lean: ${issue} ${from} -> ${to} rejected by Jira; continuing at ${r.stage ?? fallback}`);
                return true;
              } catch (fallbackError) {
                // Reconcile may already have moved the durable task back to
                // Working before this local retry arrives. Treat coding->coding
                // as idempotent success instead of turning it into another
                // workflow block.
                if (fallback === "coding" && /cannot move coding -> coding/i.test(String(fallbackError.message))) {
                  X.ckptSave(st, issue, { stage: "coding", done: [], workflow_blocked: null, failed: null, running: true });
                  log(`lean: ${issue} ${from} -> ${to} already reconciled to coding; continuing`);
                  return true;
                }
                log(`lean: ${issue} fallback ${from} -> ${fallback} failed: ${fallbackError.message}`);
              }
            }
            // Only persist a real block if there is no safe technical
            // fallback. Never loop on a user-only Reopened transition.
            try { await jiraOps(issue); } catch (mirrorError) { log(`JIRA mirror after blocked transition failed for ${issue}:`, mirrorError.message); }
            if (to !== "reopened") L.savePlan(st, issue, { workflow_blocked: { from, to, reason: String(e.message), at: new Date().toISOString() } });
          }
          return false;
        }
        await record(m[1], art?.(m[1]));
      }
    }
  };
  log(`lean run ${issue} (${p.event}) segments ${L.segments(na).map((s) => `${s.kind}:${s.stages.join(">")}`).join(" | ") || "none"}`);
  let plan = saved.plan ?? null;
  const ck0 = X.ckptLoad(st, issue), resumable = (s0, step) => !fb && X.ckptDone(ck0, s0, step) && (ck0.running || ck0.failed); // died / failed mid-stage -> resume
  const stepDone = (s0, step) => { const ck = X.ckptLoad(st, issue) ?? {}; X.ckptSave(st, issue, { stage: s0, done: [...new Set([...(ck.stage === s0 ? ck.done ?? [] : []), step])] }); };
  const startStage = async (s0, kind) => { // one "Started" comment per stage per run; label on first real work
    const dev0 = L.loadPlan(st, issue).developer;
    vis.stage = s0; vis.staff = L.stageStaff(na, s0, { kind, developer: dev0 }); vis.worked = true;
    const role = L.stageRole(na, s0, { kind, developer: dev0 });
    L.writeStatus(homedir(), { running: { issue, stage: s0, at: new Date().toISOString(), pid: process.pid } });
    { const ck = X.ckptLoad(st, issue); if (ck?.stage !== s0) X.ckptSave(st, issue, { stage: s0, done: [], code_done: [], running: true }); else X.ckptSave(st, issue, { running: true }); }
    if (vis.started.has(s0)) return; vis.started.add(s0);
    if (jira && !vis.labeled) { vis.labeled = true; await jira.label(issue, "add").catch((e) => log("Jira label add failed:", e.message)); }
    if (jira && kind !== "script" && vis.staffRole !== role) { vis.staffRole = role; await jira.staffLabel(issue, role, L.loadAgentCfg(homedir(), company).staff?.[role]?.jira_user || null).then(async (acct) => { if (!acct) return null; const cur = await jira.meta(issue).catch(() => null); if (cur?.assignee?.accountId === acct) return null; return mcp("set_task_assignee", { company, task: issue, account: acct }).catch((e) => log("persist assignee failed:", e.message)); }).catch((e) => log("Jira staff label failed:", e.message)); }
    if (kind !== "script" && !(kind === "code" && na.review_feedback)) await say(false, L.startedComment(vis.staff, s0, L.staffWhy(na, s0, { kind, developer: dev0 }))); // review: the "back to Working" comment says it
    const ck = L.loadPlan(st, issue);
    if (!ck[`work_checklist_${s0}`]) {
      const checklist = L.workChecklist(na, { issue, stage: s0, plan: ck.plan ?? ck.tech_plan ?? null });
      if (commMode[company] === "chat") await comms(issue, checklist, "gate");
      else if (jira) await jira.comment(issue, `[agent-holding] [${L.stageTitle(s0)}]\n${checklist}`).catch((e) => log(`work checklist comment failed: ${e.message}`));
      L.savePlan(st, issue, { [`work_checklist_${s0}`]: { marker: `<!-- agents-holding:work-checklist:${issue}:${s0} -->`, status: "started", at: new Date().toISOString(), fallback: commMode[company] === "chat" ? "CEO/chat inbox" : "Jira comment" } });
    }
    L.desktopNotify(homedir(), `agents-holding: ${issue}`, `Started ${L.stageTitle(s0)}`);
  };
  for (const seg of L.segments(na)) {
    const s0 = seg.stages[0];
    if (seg.kind !== "move" && !(seg.kind === "script" && s0 === "done")) await startStage(s0, seg.kind);
    if (seg.kind === "move") { if (!(await advance(s0, seg.moves[0]))) return; continue; }
    if (seg.kind === "text") {
      if (resumable(s0, "plan") && saved.plan) { plan = saved.plan; log(`lean: ${issue} ${s0}: resume from checkpoint (plan already done, no model call)`); if (seg.moves[0] && !(await advance(s0, seg.moves[0]))) return; continue; }
      const r = await leanModel("text", issue, s0, L.textPrompt(iss, {  prevPlan: s0 === "planned" ? plan : null, feedback: fb, allowQuestion: s0 !== "planned" && (na.flow_stages ?? []).includes("ba_question") }), L.stageRole(na, s0), L.contextOf({ brief: await brief(L.stageRole(na, s0)), habits }));
      if (r.question && s0 !== "planned") { await record("question", r.question); await say(L.stageStaff(na, s0), `QUESTION\n${r.question}`, "question"); await advance(s0, "ba_question"); break; }
      plan = r.plan || r.summary || ""; if (!plan) { throw new Error("the model returned an empty plan"); }
      await record("plan", plan); await say(L.stageStaff(na, s0), `PLAN\n${plan}`); L.savePlan(st, issue, { plan }); stepDone(s0, "plan");
      if (seg.moves[0] && !(await advance(s0, seg.moves[0]))) return;
      continue;
    }
    const branch = `${runSettings.branch_prefix ?? "feature/"}${issue}`;
    const host = (r) => { const steps = L.prSteps(na, seg);
      const squashTargets = Array.isArray(runSettings.squash_targets) ? runSettings.squash_targets : [runSettings.squash_target ?? "develop"];
      const squashTarget = squashTargets.some((x) => String(x).toLowerCase() === String(steps.mergeBase ?? "").toLowerCase());
      const squashExclude = Array.isArray(runSettings.squash_only_not_in) ? runSettings.squash_only_not_in : (runSettings.squash_only_not_in ? [runSettings.squash_only_not_in] : []);
      const h = L.gitHost(repo, { ...steps, squash: steps.merge || steps.squash || (runSettings.squash_merge === true && squashTarget), squashOnlyNotIn: squashExclude, excludeMergeCommits: runSettings.squash_exclude_merge_commits === true, autoPr: !!na.auto_pr && runSettings.auto_pr !== false && !dryJira, branch, title: `${issue}: ${iss.summary}`.slice(0, 120), body: `${r?.summary ?? ""}

Jira: ${issue}` });
      if (steps.open || steps.merge) log(`lean git host (${na.auto_pr ? "auto_pr ON" : "auto_pr OFF"}${dryJira ? ", dry: no push" : ""}): ${h.msg.join("; ")}`); return h; };
    if (seg.kind === "script") { // done / todo / review / merge / PR / comment-only stages: no model call
      const steps = L.prSteps(na, seg), saved2 = L.loadPlan(st, issue);
      if (s0 === "done") { // template comment + local state cleanup; merge only if the flow says so (per auto_pr rules)
        const h = steps.merge ? host(saved2) : { msg: [] };
        await say(false, [L.doneComment(issue, saved2, L.stageStaff(na, "done")), ...h.msg].join("\n"));
        if (jira) await jira.staffLabel(issue, null).catch((e) => log("Jira staff label remove failed:", e.message));
        await learnHabits(issue, readKey, L.stageStaff(na, "done"));
        X.ckptClear(st, issue); log(`lean: ${issue} done (script); state ${L.clearState(st, issue) ? "cleared" : "none"}`);
        continue;
      }
      if (!steps.open && !steps.merge && !(na.on_enter?.[s0] ?? []).some((a) => a.action === "comment") && !seg.moves[0]) { log(`lean: ${issue} ${s0}: nothing to do (script)`); continue; }
      const h = (steps.open || steps.merge) ? host(saved2) : { msg: [] }; const note = h.msg.join("\n") || "moved on";
      await say(L.stageStaff(na, s0), `${seg.stages.join(">")}\n${note}`);
      if (h.msg.some((m) => /NOT done|failed/.test(m))) return; // never force: stop for the user
      for (let i = 0; i < seg.stages.length; i++) { const to = seg.moves[i]; if (!to) break; await record("note", note); if (!(await advance(seg.stages[i], to))) return; }
      continue;
    }
    const devRoles = na.dev_roles ?? [], rname = (rp) => rp.split("/").pop();
    const filesOf = (rp) => { try { return L.git(rp, "ls-files").split("\n").filter(Boolean); } catch { return []; } };
    const approval = plan || p.event === "user_approved" ? "Plan approved; go ahead." : null;
    if (seg.kind === "techplan") { // PreWork: tech plan + pick the developer. NO code changes here.
      const who = L.stageStaff(na, s0, { kind: "techplan" });
      if (resumable(s0, "tech_plan") && saved.tech_plan) { log(`lean: ${issue} ${s0}: resume from checkpoint (tech plan already done)`); if (seg.moves[0] && !(await advance(s0, seg.moves[0], () => saved.tech_plan))) return; continue; }
      const files = filesOf(repo), hints = L.fileHints(files, `${iss.summary} ${iss.description} ${plan ?? ""}`);
      const listed = files.length <= 40 ? files : hints;
      const r = await leanModel("tech", issue, s0, L.techPlanPrompt(iss, {  plan, feedback: fb, files: listed, snippets: L.fileSnippets(repo, hints.slice(0, 5)), devRoles }), L.stageRole(na, s0, { kind: "techplan" }), L.contextOf({ brief: await brief(L.stageRole(na, s0, { kind: "techplan" })), habits }));
      if (r.question && !r.tech_plan) { await record("question", r.question); await say(who, `QUESTION\n${r.question}`, "question"); return; }
      const bugLike = /bug|defect/i.test(String(iss.issueType ?? "")) || /\b(bug|defect|regression|crash|broken|not working)\b/i.test(`${iss.summary} ${iss.description}`);
      if (r.outcome === "unable_to_reproduce") {
        if (!bugLike) throw new Error("Only a reported Bug can be closed as unable_to_reproduce; use no_work_needed for a completed Task/Story");
        const repro = r.reproduction ?? {}, attempts = repro.attempts;
        if (!Array.isArray(attempts) || !attempts.length || attempts.some((x) => !String(x.steps ?? "").trim() || !String(x.result ?? "").trim()) || !String(repro.setup ?? "").trim() || !String(repro.expected ?? "").trim() || !String(repro.actual ?? "").trim()) throw new Error("PreWork cannot close this Bug without setup, expected/actual results, and detailed attempts");
        const body = JSON.stringify({ issue_type: "Bug", outcome: "unable_to_reproduce", setup: repro.setup, expected: repro.expected, actual: repro.actual, attempts });
        await record("bug_unreproducible", body); await say(who, `BUG UNABLE TO REPRODUCE\n${body}\nClosing from PreWork; it will not enter Working.`);
        if (!(await advance(s0, "done"))) return; return;
      }
      if (r.outcome === "no_work_needed") {
        if (bugLike) throw new Error("A reported Bug cannot use no_work_needed; reproduce it or record unable_to_reproduce attempts");
        if (!String(r.evidence ?? "").trim()) throw new Error("PreWork cannot close without evidence that no work remains");
        const body = JSON.stringify({ reason: r.tech_plan || "No remaining deliverable identified.", evidence: r.evidence });
        await record("no_work_needed", body); await say(who, `NO WORK REMAINS\n${body}\nClosing from PreWork.`);
        if (!(await advance(s0, "done"))) return; return;
      }
      if (bugLike && r.outcome === "proceed") {
        const repro = r.reproduction ?? {};
        if (repro.status !== "reproduced" || !String(repro.setup ?? "").trim() || !Array.isArray(repro.steps) || !repro.steps.length || repro.steps.some((x) => !String(x ?? "").trim()) || !String(repro.expected ?? "").trim() || !String(repro.actual ?? "").trim() || !String(repro.evidence ?? "").trim()) throw new Error("PreWork cannot route a Bug to Working without setup, steps, expected/actual results and reproduction evidence");
        await record("bug_reproduced", JSON.stringify({ issue_type: "Bug", outcome: "reproduced", setup: repro.setup, steps: repro.steps, expected: repro.expected, actual: repro.actual, evidence: repro.evidence }));
      }
      const techPlan = r.tech_plan || r.summary || ""; if (!techPlan) { throw new Error("the model returned an empty tech plan"); }
      const dev = L.pickDeveloper(devRoles, r.developer, na.assigned_role, `${iss.summary} ${iss.description} ${techPlan}`);
      if (dev !== "tech-lead" && dev !== na.assigned_role) await mcp("assign", { company, task: issue, role: dev }).catch((e) => log(`assign ${dev} failed:`, e.message));
      L.savePlan(st, issue, { tech_plan: techPlan, developer: dev, qc_baseline: null });
      await record("tech_plan", techPlan);
      await say(who, `TECH PLAN\n${techPlan}\nDeveloper: ${L.staffName(dev)} (${dev})`); stepDone(s0, "tech_plan");
      log(`lean: ${issue} ${s0}: tech plan recorded, developer ${dev} (no code in this stage)`);
      if (seg.moves[0] && !(await advance(s0, seg.moves[0], (k) => k === "tech_plan" ? techPlan : techPlan))) return;
      continue;
    }
    const segs = L.segments(na), qcAhead = segs.some((x) => x.kind === "qc");
    const codeOnce = async (stage, o) => { // one coding call per repo (multi-repo task = feature/<KEY> in each), commit by script
      let r = null; const wheres = [], changedPaths = [], noWorkReports = []; let expectedNoWork = 0;
      for (const rp of runRepos) {
        repo = rp;
        log(`lean: ${rp} branch ${branch}: ${L.ensureBranch(rp, branch)}`);
        const files = filesOf(rp);
        let artifactBaseline = [];
        try {
          const tracked = L.git(rp, "ls-files").split("\n").filter(Boolean);
          const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: rp, encoding: "utf8" }).split("\0").filter(Boolean);
          artifactBaseline = [...new Set([...tracked, ...untracked])];
        } catch {}
        const multi = runRepos.length > 1 ? `\nThis task spans repos ${runRepos.map(rname).join(", ")}; you are in ${rname(rp)}: change only what belongs here.` : "";
        const workers = L.staffingWorkers(runSettings, o.workerRoles ?? [], o.dev);
        const results = [];
        for (const worker of workers) {
          const scope = L.validateStaffScope(worker.scope, rp);
          const scopeNote = scope === "." ? "You may work across the whole company repository." : `You may work only under ${scope}; do not modify files outside that scope.`;
          const workerRole = worker.role || o.dev;
          log(`lean: ${issue} ${stage} worker=${workerRole} scope=${scope}`);
          const workerCwd = scope === "." ? rp : join(rp, scope);
          const r1 = await leanModel("code", issue, stage, L.codePrompt(iss, { plan: (plan ?? "") + multi + `\n\nStaff worker scope: ${scopeNote}${worker.prompt ? `\nWorker assignment: ${worker.prompt}` : ""}`, techPlan: o.techPlan, approval, feedback: o.feedback, qcRemediation: o.qcRemediation, hints: L.fileHints(files, `${iss.summary} ${iss.description} ${plan ?? ""}`), qc: !!o.selfCheck?.[rp], preexisting: L.preexistingFails(L.loadPlan(st, issue).qc_baseline?.[rp] ?? o.baselines?.[rp]), review: !!o.review, branch }), workerRole, L.contextOf({ brief: await brief(workerRole), habits }), { cwd: workerCwd });
          if (r1.question && !r1.summary) { await record("question", r1.question); await say(o.who, `QUESTION (${workerRole}/${rname(rp)})\n${r1.question}`, "question"); repo = runRepos[0]; return null; }
          results.push({ ...r1, worker: workerRole, scope });
        }
        expectedNoWork += results.length;
        for (const x of results) { if (x.no_work_needed && x.repo_changes === false && !(x.changed_files ?? []).length && String(x.no_work_needed.reason ?? "").trim() && String(x.no_work_needed.evidence ?? "").trim()) noWorkReports.push({ repo: rname(rp), role: x.worker, ...x.no_work_needed }); if (Array.isArray(x.changed_files)) changedPaths.push(...x.changed_files.map((f) => `${runRepos.length > 1 ? `${rname(rp)}::` : ""}${f}`)); }
        const r1 = results.reduce((a, x) => ({ ...a, ...x, summary: [a.summary, x.summary].filter(Boolean).join("\n"), tests: [a.tests, x.tests].filter(Boolean).join("\n"), changed_files: [...new Set([...(a.changed_files ?? []), ...(x.changed_files ?? [])])], repo_changes: a.repo_changes === true || x.repo_changes === true }), {});
        // Remove newly-created unrequested artifacts before the implementation
        // commit. Explicit cleanup_paths are committed separately below so
        // the branch history clearly records the workflow cleanup.
        const documentationRequested = /\b(documentation|docs?|readme|markdown|\.md|release notes|migration guide)\b|tài liệu|hướng dẫn/i.test(`${iss.summary}\n${iss.description}\n${plan ?? ""}\n${o.techPlan ?? ""}`);
        const cleanupPolicy = {
          ...(runSettings.artifact_policy ?? {}),
          cleanup_unrequested_files: runSettings.artifact_policy?.cleanup_unrequested_files ?? !documentationRequested,
          cleanup_paths: []
        };
        const cleanup = L.cleanupUnrequestedArtifacts(rp, { baseline: artifactBaseline, policy: cleanupPolicy });
        if (cleanup.removed.length) {
          log(`lean: ${issue} artifact cleanup removed ${cleanup.removed.join(", ")}`);
          r1.summary = [r1.summary, `Workflow artifact cleanup removed: ${cleanup.removed.join(", ")}`].filter(Boolean).join("\n");
        }
        const sha = r1.repo_changes === false ? null : L.commitPaths(rp, `${o.wip ? `WIP(${issue}) ${o.wip}: ` : `${issue}: `}${r1.commit_message || iss.summary || "agent change"}`, r1.changed_files);
        if (typeof sha === "string" && sha.startsWith("failed:")) { const e = new Error(`git staging/commit failed: ${sha}`); e.command = "git add -u --; git ls-files --others --exclude-standard; git add -- <eligible paths>; git commit"; e.agentOut = sha; e.agentCode = 1; throw e; }
        const explicitCleanup = L.cleanupUnrequestedArtifacts(rp, { baseline: artifactBaseline, policy: runSettings.artifact_policy });
        if (explicitCleanup.removed.length) {
          const cleanupSha = L.commitAll(rp, `chore(${issue}): remove workflow artifacts`);
          if (typeof cleanupSha === "string" && cleanupSha.startsWith("failed:")) { const e = new Error(`artifact cleanup commit failed: ${cleanupSha}`); e.command = "git add -u --; git commit"; throw e; }
          r1.summary = [r1.summary, `Workflow cleanup commit ${cleanupSha || "(no changes)"}: ${explicitCleanup.removed.join(", ")}`].filter(Boolean).join("\n");
        }
        const h = o.host ? host(r1) : { msg: [] };
        wheres.push(`${runRepos.length > 1 ? rname(rp) + ": " : ""}Branch ${branch}${sha ? ` @ ${sha}` : " (no changes)"}${h.url ? ` PR ${h.url}${h.merged ? " (merged)" : ""}` : " (local, not pushed)"}${h.msg.length && !h.url ? ` - ${h.msg.join("; ")}` : ""}`);
        if (!r) r = { ...r1, commit: sha, workers: results }; else r = { ...r, summary: `${r.summary ?? ""}\n${r1.summary ?? ""}`, tests: [r.tests, r1.tests].filter(Boolean).join("\n"), tech_plan: [r.tech_plan, r1.tech_plan].filter(Boolean).join("\n"), workers: [...(r.workers ?? []), ...results] };
      }
      repo = runRepos[0]; return { ...r, no_work_needed: expectedNoWork > 0 && noWorkReports.length === expectedNoWork ? { reason: noWorkReports.map((x) => `${x.repo}/${x.role}: ${x.reason}`).join("; "), evidence: noWorkReports.map((x) => `${x.repo}/${x.role}: ${x.evidence}`).join("; ") } : null, changed_files: [...new Set(changedPaths)], where: wheres.join("\n") };
    };
    if (seg.kind === "code") { // Working: the card is already in Working (moved by advance), now the developer codes
      const sv = L.loadPlan(st, issue);
      // review feedback (In Review -> Working): the SAME developer who coded it fixes it on the existing feature/<KEY> branch
      const review = !!na.review_feedback;
      const dev = sv.developer || (review && L.codingDeveloper(sv, na.assigned_role, devRoles)) || L.pickDeveloper(devRoles, null, na.assigned_role, `${iss.summary} ${iss.description}`);
      const who = L.stageStaff(na, s0, { kind: "code", developer: dev });
      if (review) { await jiraOps(issue); await say(false, L.reviewBackComment(dev)); log(`lean: ${issue} review feedback -> back to Working, developer ${dev}`); }
      // QC baseline (script, no tokens): run the repo's checks on the untouched tree so QC only blames new failures
      const baselines = { ...(sv.qc_baseline ?? {}) }, selfCheck = {};
      for (const rp of runRepos) {
        L.ensureBranch(rp, branch);
        // Never create a local baseline for QC terminal checks. A pre-existing
        // failure is still a failed quality gate: In Review must only receive
        // a fresh successful terminal transcript.
        selfCheck[rp] = ["code", "deletion"].includes(sv.work_kind ?? "code") && L.needsSelfCheck(baselines[rp]); // only implementation/deletion work gets a code self-check
      }
      const steps = review ? [sv.tech_plan ?? ""] : X.splitSteps(sv.tech_plan, Number(process.env.AH_CODE_STEPS ?? 3)), host1 = L.prSteps(na, seg).open || L.prSteps(na, seg).merge;
      let r = null;
      const workerRoles = sv.worker_roles ?? na.assigned_roles ?? [];
      if (steps.length === 1) r = await codeOnce(s0, { techPlan: sv.tech_plan, feedback: review ? na.review_feedback : fb, review, baselines, selfCheck, who, dev, workerRoles, host: host1 });
      else { // sub-steps: one WIP commit each on feature/<KEY>, checkpoint + progress note after each; a rerun skips finished steps
        const ck = X.ckptLoad(st, issue) ?? {};
        let done = ck.stage === s0 && (ck.running || ck.failed) ? [...(ck.code_done ?? [])] : [];
        // A stale checkpoint can claim every sub-step is done without a
        // durable implementation commit (for example after a worker crash).
        // Never enter the evidence gate in that state: restart Working at step 1.
        if (done.length >= steps.length && !sv.commit && !ck.last_commit) {
          log(`lean: ${issue} coding checkpoint ${done.length}/${steps.length} has no commit; resetting to sub-step 1/${steps.length}`);
          done = [];
          X.ckptSave(st, issue, { stage: s0, code_done: [], last_commit: null, failed: null, running: true });
        }
        if (done.length) log(`lean: ${issue} coding: resume at sub-step ${done.length + 1}/${steps.length}`);
        const parts = [];
        for (let i = 0; i < steps.length; i++) {
          if (done.includes(i)) continue;
          const last = i === steps.length - 1;
          const ri = await codeOnce(s0, { techPlan: `${sv.tech_plan}\n\nDo ONLY sub-step ${i + 1}/${steps.length} now${done.length ? ` (steps ${done.map((d) => d + 1).join(", ")} are already committed)` : ""}:\n${steps[i]}`, feedback: fb, baselines, selfCheck: last ? selfCheck : {}, who, dev, workerRoles, host: last && host1, wip: last ? null : `${i + 1}/${steps.length}` });
          if (!ri) return;
          parts.push(ri); done.push(i); X.ckptSave(st, issue, { stage: s0, code_done: done, last_commit: ri.commit ?? null });
          if (!last) await say(who, X.progressNote(L.getLang(), L.stageTitle(s0), steps, done));
        }
        r = parts.length
          ? { ...parts.at(-1), summary: parts.map((x) => x.summary).filter(Boolean).join("\n"), tests: parts.map((x) => x.tests).filter(Boolean).join("\n") }
          : { summary: sv.summary ?? "resumed: all sub-steps were already committed", tests: sv.tests ?? "", commit: sv.commit ?? ck.last_commit ?? null, where: sv.where ?? `Branch ${branch}` };
      }
      if (!r) return;
      if (r.no_work_needed) { const body = JSON.stringify(r.no_work_needed); await record("no_work_needed", body); await say(who, `NO WORK REMAINS\n${body}\nClosing from Working without inventing edits or a PR.`); L.savePlan(st, issue, { summary: r.no_work_needed.reason, work_kind: "no_change", repo_changed: false, where: r.where }); if (!(await advance(s0, "done"))) return; continue; }
      const completionWorkKind = r.work_kind ?? sv.work_kind ?? (r.commit ? "code" : "no_change");
      const evidencePolicy = { ...(na.implementation_policy ?? na.workflow_policy?.implementation ?? {}), allow_missing_tests: qcAhead, allow_no_commit: !(runSettings.evidence_actions ?? []).includes("history_commit") };
      const evidence = L.implementationEvidence(r, r.commit, r.where, evidencePolicy);
      if (!evidence.ok) { const e = new Error(`implementation evidence gate failed: ${evidence.reasons.join("; ")}`); e.command = "coding worker + local commit + required build/test"; e.agentCode = 1; e.agentOut = JSON.stringify({ summary: r.summary ?? "", tests: r.tests ?? "", commit: r.commit ?? null, where: r.where ?? "", reasons: evidence.reasons }); throw e; }
      L.savePlan(st, issue, { tech_plan: sv.tech_plan ?? r.tech_plan, summary: r.summary, tests: r.tests, commit: r.commit, repo_changed: !!r.commit, changed_files: r.changed_files ?? [], work_kind: completionWorkKind, branch, repos: runRepos, developer: dev, qc_baseline: baselines, where: r.where, implementation_evidence: evidence });
      await say(who, [review ? "CODE (review feedback)" : "CODE", !sv.tech_plan && r.tech_plan && `Tech plan:\n${r.tech_plan}`, `Summary: ${r.summary ?? ""}`, r.tests && `Checks: ${r.tests}`, r.where].filter(Boolean).join("\n"));
      const art = (k) => ({ tech_plan: r.tech_plan, pr: `${r.summary}\n${r.where}`, qc_pass: r.tests || r.summary, note: `Work kind: ${completionWorkKind}\nRepository changes: ${r.commit ? "yes" : "no"}\n${r.summary}\n${r.tests ?? ""}\nAcceptance criteria and deliverable evidence: ${r.implementation_evidence?.summary ?? r.implementation_evidence?.where ?? "see task summary"}\n${r.where}` }[k] ?? r.summary);
      const to = seg.moves[0];
      if (to) { const need = L.neededArtifact(s0, to); if (need) await record(need, art(need)); if (!(await advance(s0, to, art))) return; }
      continue;
    }
    if (seg.kind === "qc") { // QC by work kind: test code changes; review non-code deliverables directly
      const who = L.stageStaff(na, s0, { kind: "qc" });
      const workState = L.loadPlan(st, issue), effectiveWorkKind = workState.work_kind ?? (workState.repo_changed === false ? "no_change" : "code");
      const configuredQc = na.qc_policy?.checks ?? [];
      const requiredQc = configuredQc.filter((x) => x.required !== false);
      const nonCodeReview = ["configuration", "documentation", "design", "content", "external", "analysis", "research", "no_change"].includes(effectiveWorkKind) && !requiredQc.length;
      if (nonCodeReview) {
        const reviews = [];
        for (const rp of runRepos) {
          const files = filesOf(rp), scope = `${iss.summary} ${iss.description} ${workState.tech_plan ?? ""} ${workState.summary ?? ""}`;
          const hints = L.fileHints(files, scope), changed = (workState.changed_files ?? []).filter((f) => !runRepos.length || runRepos.length === 1 || f.startsWith(`${rname(rp)}::`)).map((f) => f.includes("::") ? f.slice(f.indexOf("::") + 2) : f);
          const relevant = [...new Set([...changed, ...hints])].slice(0, 10);
          const review = await leanModel("qc_review", issue, s0, L.qcReviewPrompt(iss, { plan: workState.tech_plan, summary: workState.summary, files: relevant, snippets: L.fileSnippets(rp, relevant.slice(0, 6)) }), na.qc_policy?.owner ?? "qc-lead", L.contextOf({ brief: await brief(na.qc_policy?.owner ?? "qc-lead"), habits }));
          const item = { repo: rname(rp), summary: review.summary ?? (review.pass ? "Review passed" : "Review failed"), acceptance_criteria: Array.isArray(review.acceptance_criteria) ? review.acceptance_criteria.filter((x) => String(x ?? "").trim()) : [], evidence: String(review.evidence ?? "").trim() };
          if (review.pass === true && (!item.acceptance_criteria.length || !item.evidence)) throw new Error("Non-code QC pass needs acceptance criteria and review evidence");
          if (review.pass !== true) {
            const rows = Array.isArray(review.findings) && review.findings.length ? review.findings.map((f, i) => ({ id: f.id || `deliverable-${i + 1}`, reproduction: `Review ${f.file || relevant.join(", ") || "task deliverable"}`, expected: f.expected || "The deliverable meets the acceptance criteria", actual: f.actual || review.summary || "The reviewer could not confirm the criteria", evidence: f.evidence || review.summary || "Review did not pass" })) : [{ id: "deliverable-review", reproduction: `Review ${relevant.join(", ") || "task deliverable"}`, expected: "The deliverable meets the acceptance criteria", actual: review.summary || "The reviewer could not confirm the criteria", evidence: "QC review did not pass" }];
            const txt = JSON.stringify({ findings: rows }); await record("qc_fail", txt); await say(who, `QC FAIL\n${txt}`);
            const back = (na.flow_stages ?? []).includes("reopened") ? "reopened" : "coding"; if ((na.flow_stages ?? []).includes(back) && !(await advance(s0, back))) return; return;
          }
          reviews.push(item);
        }
        const report = { outcome: "pass", work_kind: effectiveWorkKind, deliverable: reviews.map((x) => `${x.repo}: ${x.summary}`).join("; "), acceptance_criteria: reviews.flatMap((x) => x.acceptance_criteria), evidence: reviews.map((x) => `${x.repo}: ${x.evidence}`).join("; ") };
        const txt = JSON.stringify(report); await record("qc_pass", txt); await say(who, `QC PASS (DELIVERABLE REVIEW)\n${txt}`);
        const to = seg.moves[0]; if (to && !(await advance(s0, to, () => txt))) return; continue;
      }
      const checklistState = L.loadPlan(st, issue);
      if (!checklistState.qc_checklist_posted) {
        const checklist = L.qcChecklist(na.qc_policy ?? {}, { issue });
        if (jira) { await jira.comment(issue, `[agent-holding] [QC]\n${checklist}`).catch((e) => log(`QC checklist comment failed: ${e.message}`)); }
        L.savePlan(st, issue, { qc_checklist_posted: true, qc_checklist_marker: `<!-- agents-holding:qc-checklist:${issue} -->`, qc_checklist_fallback: "Jira comment edit API unavailable; marker is stable and checklist state is persisted in checkpoint." });
      }
      const codingKey = (na.flow_stages ?? []).includes("coding") ? "coding" : null;
      // Jira labels cannot contain spaces, quotes, slashes, or shell syntax.
      // Keep the label short and searchable; the exact command is preserved
      // in the QC evidence/comment.
      const terminalLabel = (checks) => {
        const command = checks.map((c) => c.terminal_command ?? [c.cmd, ...(c.args ?? [])].join(" ")).join(" && ");
        return `terminal-${command.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")}`.slice(0, 255);
      };
      const runQc = async () => {
        const sv = L.loadPlan(st, issue);
        const rows = [];
        for (const rp of runRepos) {
          const configuredChecks = na.qc_policy?.checks ?? [];
          const detected = L.detectChecks(rp);
          const checks = configuredChecks.length
            ? configuredChecks.map((spec) => {
                const id = String(spec.id ?? spec.name ?? "check");
                const command = spec.command ?? (spec.commands ?? []).join(" && ");
                return command ? { name: id, cmd: "bash", args: ["-lc", command], terminal_command: command, runner: spec.runner ?? "registered_terminal" } : detected.find((c) => c.name === id) ?? { name: id, cmd: "bash", args: ["-lc", id], terminal_command: id, runner: spec.runner ?? "registered_terminal" };
              })
            : detected.map((c) => ({ ...c, runner: "registered_terminal" }));
          const label = terminalLabel(checks);
          if (jira && label !== "terminal-") await jira.labels(issue, [label]).catch((e) => log(`Jira terminal label failed: ${e.message}`));
          try {
            const results = [];
            for (const c of checks) {
              // Registered terminals receive the original shell command. Do
              // not flatten `bash -lc <command>` into an unquoted string:
              // `cd X && tool` must remain one shell expression.
              const command = c.terminal_command ?? [c.cmd, ...(c.args ?? [])].join(" ");
              const spec = configuredChecks.find((x) => String(x.id ?? x.name ?? "") === String(c.name)) ?? {};
              const attempts = Math.max(1, Math.min(10, Number(spec.retry?.max_attempts ?? spec.max_attempts ?? 1) || 1));
              let result = null;
              for (let attempt = 1; attempt <= attempts; attempt++) {
                if (c.runner !== "local") {
                  const timeoutSeconds = Number(spec.timeout_seconds ?? spec.timeout ?? 0);
                  const ev = await dispatchAvailableTerminal({ company, repo: rp }, command, timeoutSeconds > 0 ? timeoutSeconds * 1000 : 0);
                  const terminal = ev.terminal ?? {};
                  if (p.correlation_id) {
                    const ck = X.ckptLoad(st, issue) ?? {}, previous = ck.dispatch ?? {};
                    const dispatch = { ...previous, correlation_id: p.correlation_id, status: ev.status === "completed" ? "completed" : "blocked", terminal_session_id: terminal.session_id ?? ev.session_id ?? null,
                      terminal_job_id: ev.job_id ?? null, terminal_status: ev.status ?? "unknown", terminal_command: command, terminal_exit_code: ev.exit_code ?? null,
                      terminal_completed_at: new Date().toISOString() };
                    X.ckptSave(st, issue, { dispatch });
                    await record("dispatch", JSON.stringify(dispatch));
                  }
                  log(`QC terminal ${issue}: command=${command} status=${ev.status ?? "unknown"}${ev.exit_code !== undefined ? ` exit_code=${ev.exit_code}` : ""}${ev.reason ? ` reason=${ev.reason}` : ""}`);
                  const completed = ev.status === "completed";
                  const out = completed ? `stdout:\n${ev.stdout ?? ev.transcript ?? ""}\nstderr:\n${ev.stderr ?? ""}`.slice(-6000) : ev.reason ?? "terminal did not complete";
                  const invalid = L.qaOutputFailure(out);
                  result = { name: c.name, command, runner: "registered_terminal", exit_code: ev.exit_code ?? null, failure_kind: !completed || invalid ? "execution" : ev.exit_code === 0 ? null : "check", ok: completed && ev.exit_code === 0 && !invalid, out: invalid ? `${invalid}\n${out}` : out };
                } else result = L.runChecks(rp, [c])[0];
                if (result.ok || attempt === attempts) break;
                const delay = Math.max(0, Math.min(300, Number(spec.retry?.backoff_seconds ?? 0) || 0));
                if (delay) await new Promise((resolve) => setTimeout(resolve, delay * 1000));
              }
              results.push(result);
            }
            rows.push({ rp, v: L.qcVerdict(null, results) });
          }
          finally { /* Keep the terminal label as durable QC evidence; remove it when the QC stage is closed. */ }
        }
        return rows;
      };
      const qcText = (res) => res.map((x) => `${runRepos.length > 1 ? rname(x.rp) + ": " : ""}${x.v.text}`).join("\n");
      for (const rp of runRepos) L.ensureBranch(rp, branch);
      let res = await runQc();
      const failureRows = (rows) => rows.flatMap(({ rp, v }) => v.failed.map((f) => ({ repo: rname(rp), name: f.name, command: f.command ?? f.name, runner: f.runner ?? "unknown", exit_code: f.exit_code ?? null, failure_kind: f.failure_kind ?? "check", evidence: String(f.out ?? "").replace(/\u001b\[[0-9;]*m/g, "").replace(/\r/g, "").trim().slice(-6000) })));
      const failureSignature = (rows) => {
        const stable = failureRows(rows).map((f) => {
          const lines = f.evidence.split("\n").map((x) => x.trim()).filter(Boolean);
          const diagnosticLines = lines.filter((x) => /fail|error|assert|expected|actual|exception|stack|not found|missing|denied|timeout|timed out/i.test(x));
          return { ...f, evidence: (diagnosticLines.length ? diagnosticLines : lines).map((x) => x.replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds?|secs?)\b/gi, "<duration>").replace(/\b\d{4}-\d\d-\d\d[T ][\d:.Z+-]+/g, "<timestamp>")).join("\n") };
        });
        return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
      };
      const remediationReport = (rows) => failureRows(rows).map((f) => [`Repo: ${f.repo}`, `Check: ${f.name}`, `Runner: ${f.runner}`, `Exact command: ${f.command}`, `Exit code: ${f.exit_code ?? "unknown"}`, `Failure class: ${f.failure_kind}`, `stdout/stderr excerpt:\n${f.evidence}`].join("\n")).join("\n\n");
      const implementationDiff = () => runRepos.map((rp) => {
        let base = null;
        for (const target of [runSettings.squash_target, "develop", "main", "origin/main"].filter(Boolean)) {
          try { base = L.git(rp, "merge-base", branch, target); if (base) break; } catch {}
        }
        if (!base) return `${rname(rp)}: base branch unavailable; recent task commits:\n${L.git(rp, "log", "-6", "--oneline", branch)}`;
        return `${rname(rp)} changes since ${base}:\n${L.git(rp, "diff", "--stat", `${base}..${branch}`)}\n${L.git(rp, "diff", "--no-ext-diff", "--unified=3", `${base}..${branch}`).slice(-10000)}`;
      }).join("\n\n").slice(-14000);
      const blockQc = async (reason, evidence, signature) => {
        const blocked = { reason, evidence: String(evidence).slice(-6000), signature, at: new Date().toISOString() };
        L.savePlan(st, issue, { qc_remediation_blocked: blocked, qc_failure_signature: signature ?? null });
        X.ckptSave(st, issue, { stage: s0, running: false, qc_remediation_blocked: true, last_error: String(reason).slice(0, 500) });
        if (jira) await jira.labels(issue, [X.BLOCKED_LABEL]).catch((e) => log(`Jira blocked label failed: ${e.message}`));
        await record("qc_fail", `${reason}\n${evidence}`);
        await say(who, `QC BLOCKED\n${reason}\n${evidence}\nReview the evidence. After fixing the environment or making a user decision, comment HOLDING RESUME to continue.`);
        log(`lean: ${issue} QC stopped for user action: ${reason}`);
      };
      let currentSignature = res.some((x) => !x.v.pass) ? failureSignature(res) : null;
      const failureHistory = new Set(saved.qc_failure_history ?? []);
      const executionFailures = failureRows(res).filter((f) => f.failure_kind === "execution");
      if (executionFailures.length) {
        await blockQc("QC could not produce a completed check result; this is an execution/terminal problem, not evidence for a code change.", remediationReport(res), currentSignature);
        return;
      }
      if (currentSignature && failureHistory.has(currentSignature)) {
        await blockQc("QC has returned the same diagnostic failure evidence already seen on this task; there is no measurable progress, so Working will not repeat the same fix.", remediationReport(res), currentSignature);
        return;
      }
      if (currentSignature && failureHistory.size) {
        const diagnosisRole = L.stageRole(na, s0);
        const diagnosis = await leanModel("diagnosis", issue, s0, L.qcDiagnosisPrompt(iss, { plan, implementation: implementationDiff(), failures: remediationReport(res) }), diagnosisRole, L.contextOf({ brief: await brief(diagnosisRole), habits }));
        const diagnosisText = [`Classification: ${diagnosis.classification ?? "uncertain"}`, `Root cause: ${diagnosis.root_cause ?? "not established"}`, `Evidence: ${diagnosis.evidence ?? "not supplied"}`, diagnosis.fix_direction && `Focused fix: ${diagnosis.fix_direction}`, diagnosis.question && `Question: ${diagnosis.question}`].filter(Boolean).join("\n");
        if (diagnosis.classification !== "task_regression" || !diagnosis.root_cause || !diagnosis.evidence || !diagnosis.fix_direction) {
          await blockQc(`QC recovery found no evidence-backed task regression after prior remediation; refusing speculative Working.`, `${diagnosisText}\n\n${remediationReport(res)}`, currentSignature);
          return;
        }
      }
      while (res.some((x) => !x.v.pass) && codingKey) {
        const txt = qcText(res);
        await record("qc_fail", txt);
        const report = remediationReport(res);
        const qcRole = L.stageRole(na, s0);
        const diagnosis = await leanModel("diagnosis", issue, s0, L.qcDiagnosisPrompt(iss, { plan, implementation: implementationDiff(), failures: report }), qcRole, L.contextOf({ brief: await brief(qcRole), habits }));
        const diagnosisText = [`Classification: ${diagnosis.classification ?? "uncertain"}`, `Root cause: ${diagnosis.root_cause ?? "not established"}`, `Evidence: ${diagnosis.evidence ?? "not supplied"}`, diagnosis.fix_direction && `Focused fix: ${diagnosis.fix_direction}`, diagnosis.question && `Question: ${diagnosis.question}`].filter(Boolean).join("\n");
        if (diagnosis.classification !== "task_regression" || !diagnosis.root_cause || !diagnosis.evidence || !diagnosis.fix_direction) {
          await blockQc(`QC diagnosis is ${diagnosis.classification ?? "uncertain"}; Working will not make a speculative change.`, `${diagnosisText}\n\n${report}`, currentSignature);
          return;
        }
        await say(who, `QC FAIL — evidence-based remediation\n${diagnosisText}\n\n${report}`);
        failureHistory.add(currentSignature);
        L.savePlan(st, issue, { qc_failure_signature: currentSignature, qc_failure_history: [...failureHistory] });
        // QC remediation is an engineering loop; Reopened is a user-facing
        // post-Done state and may be user-only in Jira workflows.
        const recoveryKey = codingKey;
        // Some Jira workflows intentionally disallow QC -> Working (and make
        // Reopened user-only). Keep the Jira card in its current QC status,
        // persist the Working checkpoint, and run the remediation worker
        // directly. The next successful QC can transition normally.
        if (!(await advance(s0, recoveryKey))) {
          log(`lean: ${issue} Jira did not allow ${s0} -> ${recoveryKey}; running Working remediation from checkpoint`);
          X.ckptSave(st, issue, { stage: codingKey, running: true, workflow_blocked: false, last_error: null });
        }
        const sv = L.loadPlan(st, issue), dev = sv.developer ?? "tech-lead", dwho = L.stageStaff(na, codingKey, { kind: "code", developer: dev });
        const r = await codeOnce(codingKey, { techPlan: sv.tech_plan, dev, qcRemediation: JSON.stringify(diagnosis), feedback: report, who: dwho });
        if (!r) return;
        if (!r.qc_root_cause || !r.qc_fix_for) {
          await blockQc("Working did not confirm the diagnosed root cause and target check in its implementation evidence; no further remediation will run.", `${diagnosisText}\n${report}`, currentSignature);
          return;
        }
        L.savePlan(st, issue, { summary: `${sv.summary ?? ""}\nFix: ${r.summary ?? ""}`, commit: r.commit, where: r.where });
        await say(dwho, `FIX\n${r.summary ?? ""}\n${r.where}`);
        if (!(await advance(codingKey, s0))) return;
        res = await runQc();
        if (res.some((x) => !x.v.pass)) {
          const nextSignature = failureSignature(res);
          if (failureHistory.has(nextSignature)) {
            await blockQc("The focused Working change did not resolve the failure, and QC has returned to diagnostic evidence already seen on this task; stopping the repeated remediation cycle.", remediationReport(res), nextSignature);
            return;
          }
          const diagnosisRole = L.stageRole(na, s0);
          const nextDiagnosis = await leanModel("diagnosis", issue, s0, L.qcDiagnosisPrompt(iss, { plan, implementation: implementationDiff(), failures: remediationReport(res) }), diagnosisRole, L.contextOf({ brief: await brief(diagnosisRole), habits }));
          const nextDiagnosisText = [`Classification: ${nextDiagnosis.classification ?? "uncertain"}`, `Root cause: ${nextDiagnosis.root_cause ?? "not established"}`, `Evidence: ${nextDiagnosis.evidence ?? "not supplied"}`, nextDiagnosis.fix_direction && `Focused fix: ${nextDiagnosis.fix_direction}`, nextDiagnosis.question && `Question: ${nextDiagnosis.question}`].filter(Boolean).join("\n");
          if (nextDiagnosis.classification !== "task_regression" || !nextDiagnosis.root_cause || !nextDiagnosis.evidence || !nextDiagnosis.fix_direction) {
            await blockQc("The focused change did not pass QC, and the new failure has no verified task-root cause; stopping before another speculative edit.", `${nextDiagnosisText}\n\n${remediationReport(res)}`, nextSignature);
            return;
          }
          diagnosis.classification = nextDiagnosis.classification;
          diagnosis.root_cause = nextDiagnosis.root_cause;
          diagnosis.evidence = nextDiagnosis.evidence;
          diagnosis.fix_direction = nextDiagnosis.fix_direction;
          diagnosis.question = nextDiagnosis.question;
          currentSignature = nextSignature;
        }
      }
      const sv = L.loadPlan(st, issue);
      const ck = X.ckptLoad(st, issue) ?? {};
      const workerEvidence = [sv.tests, sv.summary, sv.where, sv.implementation_evidence].filter(Boolean).join("\n");
      // Old Working evidence is historical context, not the QC result. Once a
      // configured terminal check has produced a result, only that fresh
      // result decides the gate; otherwise an old "not run" note can make
      // every later QC attempt fail forever.
      const executionBlocked = !res.length && /(?:sandbox_apply|sandbox-exec|operation not permitted|permission denied|chưa chạy được|not run|không chạy)/i.test(workerEvidence);
      // Reopened retries may legitimately have no new commit. Preserve the
      // implementation evidence from the task branch history instead of
      // checking only the current Working worker result.
      const historyCommitRequired = (runSettings.evidence_actions ?? []).includes("history_commit");
      const historyCommit = historyCommitRequired && (sv.commit || ck.last_commit || runRepos.map((rp) => {
        try { return L.git(rp, "rev-list", "--max-count=1", "--no-merges", branch, "--not", "develop", "main"); }
        catch { return ""; }
      }).find(Boolean) || "");
      if (res.some((x) => !x.v.pass) || executionBlocked) {
        const txt = [qcText(res), executionBlocked && "QC execution evidence invalid: worker was blocked before running the requested checks."] .filter(Boolean).join("\n");
        await record("qc_fail", txt);
        if (codingKey) {
          await blockQc("QC is still failing after remediation; no actionable Working role is available for this checkpoint.", remediationReport(res), currentSignature);
          return;
        }
        await blockQc("QC failed and the workflow has no configured Working remediation stage.", txt, currentSignature);
        return;
      }
      L.savePlan(st, issue, { qc_remediation_blocked: null, qc_failure_signature: null, qc_failure_history: [] });
      const txt = [qcText(res), res.every((x) => !x.v.passed.length) && sv.tests && `Developer check: ${sv.tests}`].filter(Boolean).join("\n");
      const steps = L.prSteps(na, seg), h = steps.open || steps.merge ? host(sv) : { msg: [] };
      const where = [sv.where, ...h.msg].filter(Boolean).join("\n");
      await say(who, `QC PASS\n${txt}${where ? `\n${where}` : ""}`);
      if (h.msg.some((m) => /NOT done|failed/.test(m))) return;
      const digest = (s) => `sha256:${createHash("sha256").update(String(s ?? "")).digest("hex")}`;
      const configured = na.qc_policy?.checks ?? ["implementation_command", "build_install", "tests", "working_tree_artifact_policy", ...(historyCommitRequired ? ["local_commit"] : [])].map((id) => ({ id, required: true }));
      const checksOut = res.flatMap((x) => [...x.v.passed, ...x.v.failed]);
      const checkRows = configured.map((spec) => { const id = String(spec.id), match = checksOut.find((x) => (id.includes("static") && /lint|typecheck|analy/i.test(x.name)) || (id === "build" && /build|install/i.test(x.name)) || (id.includes("unit") && /test|unit/i.test(x.name)) || (id.includes("integration") && /integration|smoke/i.test(x.name))); const x = id === "implementation_command" ? { command: "coding worker result + implementation evidence", ok: !!(sv.implementation_evidence || historyCommit), out: sv.implementation_evidence?.summary ?? (historyCommit ? `branch history commit ${historyCommit}` : "missing") } : id === "artifact-check" || id === "working_tree_artifact_policy" ? { command: "git status / artifact policy", ok: !!sv.where, out: sv.where ?? "missing" } : id === "local_commit" ? { command: "git history (local, no push)", ok: !!historyCommit, out: historyCommit || "no implementation commit found on task branch" } : match ? { command: match.name, ok: !!match.ok, out: match.out, failure_kind: match.failure_kind ?? null } : { command: spec.commands?.join(" && ") || spec.tool || id, ok: false, out: "missing configured evidence" }; return { id, ...x, exit_code: x.ok ? 0 : 1, stdout_digest: digest(x.out), stderr_digest: digest(x.ok ? "" : x.out), commit: historyCommit || sv.commit || "", tree: digest(sv.where ?? ""), artifacts: [sv.where, historyCommit || sv.commit].filter(Boolean), timestamp: new Date().toISOString(), actor: "agents-holding-qc", model: "script", ok: !!x.ok }; });
      const qcReport = { timestamp: new Date().toISOString(), actor: "agents-holding-qc", developer: sv.developer ?? null, model: "script", pass: checkRows.every((x) => x.ok), checks: checkRows };
      if (!qcReport.pass) {
        const failed = checkRows.filter((x) => !x.ok).map((x) => x.id).join(", ");
        const failureText = `QC evidence gate failed: ${failed}`;
        await record("qc_fail", failureText);
        await blockQc(`QC evidence gate failed (${failed}); this is an evidence/configuration mismatch, not a Working instruction.`, failureText, currentSignature);
        return;
      }
      await record("qc_report", JSON.stringify(qcReport));
      const art = (k) => ({ pr: `${sv.summary ?? ""}\n${where}`, qc_pass: txt, note: `${txt}\n${where}` }[k] ?? txt);
      const to = seg.moves[0];
      if (to) { const need = L.neededArtifact(s0, to); if (need) await record(need, art(need)); else await record("qc_pass", txt); if (!(await advance(s0, to, art))) return; }
      else await record("qc_pass", txt);
      continue;
    }
  }
  await jiraOps(issue);
  X.ckptSave(st, issue, { running: false });
  let na2 = null; try { na2 = await mcp("next_action", { company, task: issue, listener_jira: true }); } catch {}
  if (na2 && !na2.waiting && na2.stage !== na.stage && depth < 2) { log(`lean post-run: ${issue} now ${na2.stage}, not waiting; continuing`); return leanRunInner({ ...p, event: "chain" }, na2, depth + 1, vis); }
}

// Done: distill the user's own comments on the task into general habits (one cheap call, only if there are user comments).
async function learnHabits(issue, readKey, staff) {
  if (!jira) return log(`habits: ${issue}: no Jira client, skipped`);
  let j; try { j = await jira.issue(readKey); } catch (e) { return log(`habits: Jira read ${readKey} failed (${e.message})`); }
  const cm = L.userComments(j); if (!cm.length) return log(`habits: ${issue}: no user comments, no model call`);
  const old = L.loadHabits(homedir(), company), iss = { key: issue, ...L.compactIssue(j) };
  const r = await leanModel("habits", issue, "done", L.habitsPrompt(iss, cm, old));
  const { all, added } = L.mergeHabits(old, Array.isArray(r?.habits) ? r.habits : []);
  if (!added.length) return log(`habits: ${issue}: nothing new (${old.length} kept)`);
  L.saveHabits(homedir(), company, all); log(`habits: ${issue}: +${added.length} (${all.length} total)`);
  await comms(issue, L.learnedComment(staff, added));
}

// Deterministic Jira card moves (no AI): transition by target STATUS NAME, fallback stage comment. Dry: print only.
async function jiraOps(issue) {
  // Jira mirroring must still be attempted when the legacy/local credential is
  // unavailable: atlassianToken() may have a separate OAuth account.  The old
  // early return made the internal flow advance while Jira stayed stale.
  if (!listenerJira) { log(`JIRA: mirror skipped for ${issue}; Jira REST API unavailable`); return false; }
  let ops = []; try { ops = (await mcp("jira_ops", { company, issue })).ops; } catch (e) { log("jira_ops failed:", e.message); return false; }
  let ok = true;
  for (const o of ops) {
    if (dryJira) { log(`JIRA (dry): ${o.notice ? `comment ${o.issue} "${o.notice}"; ` : ""}transition ${o.issue} -> ${o.to_names.join(" | ")} (else comment "${o.fallback_comment}")`); continue; }
    try {
      let authHdr = null, base = null;
      const { atlassianToken } = await import("./attach.mjs");
      const A = await atlassianToken();
      if (A?.jira) { authHdr = A.auth(); base = A.jira; }
      else if (jiraCfg) {
        const tok = L.jiraToken(jiraCfg); if (!tok) throw new Error("no Jira token (holding jira connect)");
        authHdr = "Basic " + Buffer.from(`${jiraCfg.email}:${tok}`).toString("base64");
        base = `${jiraCfg.site.replace(/\/$/, "")}/rest/api/3`;
      } else { log(`JIRA: not connected; cannot move ${o.issue} (holding jira connect)`); ok = false; continue; }
      const api = async (m, path, body) => { const url = `${base}/issue/${encodeURIComponent(o.issue)}${path}`;
        let r = await fetch(url, { method: m, headers: { Authorization: authHdr, "Content-Type": "application/json", Accept: "application/json" }, body: body && JSON.stringify(body) });
        if ((r.status === 401 || r.status === 403) && typeof A?.refreshAuth === "function") {
          await A.refreshAuth(); authHdr = A.auth();
          r = await fetch(url, { method: m, headers: { Authorization: authHdr, "Content-Type": "application/json", Accept: "application/json" }, body: body && JSON.stringify(body) });
          if (r.ok) log(`Jira OAuth refreshed and retried ${m} ${path.split("?")[0]}`);
        }
        if (r.status === 401 || r.status === 403) throw new Error(`JIRA_AUTH_EXPIRED (${r.status})`);
        if (!r.ok) { let detail = ""; try { detail = JSON.stringify(await r.json()); } catch {} throw new Error(`JIRA_API_${r.status}${detail ? `: ${detail}` : ""}`); }
        return r;
      };
      const adf = (t) => ({ body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] } });
      const current = await api("GET", "?fields=status");
      const cur = (await current.json())?.fields?.status?.name ?? "";
      if (o.to_names.some((n) => n.toLowerCase() === cur.toLowerCase())) { log(`JIRA: ${o.issue} already in ${cur}`); continue; }
      if (o.notice) {
        appendTicketCache(o.issue, o.notice, "transition");
        if (ALLOW_JIRA_COMMENTS) await api("POST", "/comment", adf(o.notice));
      }
      const tr = (await (await api("GET", "/transitions")).json()).transitions ?? [];
      const hit = o.to_names.map((n) => tr.find((t) => t.to?.name?.toLowerCase() === n.toLowerCase())).find(Boolean);
      if (hit) {
        await api("POST", "/transitions", { transition: { id: hit.id } });
        const verify = await api("GET", "?fields=status");
        const actual = (await verify.json())?.fields?.status?.name ?? "";
        if (!o.to_names.some((name) => name.toLowerCase() === actual.toLowerCase())) throw new Error(`JIRA_TRANSITION_UNVERIFIED (requested ${hit.to.name}; read back ${actual || "unknown"})`);
        log(`JIRA: moved ${o.issue} -> ${actual} (verified by read-back)`);
      }
      else {
        appendTicketCache(o.issue, o.fallback_comment || `No Jira transition to ${o.to_names.join("|")}`, "transition-missing");
        if (ALLOW_JIRA_COMMENTS) await api("POST", "/comment", adf(o.fallback_comment));
        log(`JIRA: no transition to ${o.to_names.join("|")} for ${o.issue}; recorded in .agents/cache/tickets/${o.issue}/updates.md. Manual move needed.`);
        ok = false;
      }
    } catch (e) {
      ok = false;
      log(`JIRA op failed for ${o.issue}:`, e.message);
      try { await mcp("inbox_post", { company, issue: o.issue, kind: "blocked", need: "retry Jira workflow transition", body: `Jira did not confirm the workflow status. ${e.message}. The transition remains pending and will be retried.` }); }
      catch (notify) { log("Jira transition retry inbox failed:", notify.message); }
      if (/JIRA_AUTH_EXPIRED/.test(String(e?.message))) {
        const guidance = `Jira authorization expired or was rejected. Run \`holding jira connect --switch\` to refresh OAuth, then \`holding listener restart\`. The task is paused safely until Jira access is restored.`;
        try { await mcp("inbox_post", { company, issue: o.issue, kind: "blocked", need: "refresh Jira authorization", body: guidance }); } catch (notify) { log("JIRA auth guidance inbox failed:", notify.message); }
        L.writeStatus(homedir(), { jira_auth: { state: "expired", issue: o.issue, guidance, at: new Date().toISOString() } });
      }
    }
  }
  return ok;
}

async function jiraAtStage(issue, stage) {
  try {
    const { atlassianToken } = await import("./attach.mjs"); const A = await atlassianToken();
    let auth = null, base = null;
    if (A?.jira) { auth = A.auth(); base = A.jira; }
    else if (jiraCfg) { const token = L.jiraToken(jiraCfg); if (!token) return false; auth = "Basic " + Buffer.from(`${jiraCfg.email}:${token}`).toString("base64"); base = `${jiraCfg.site.replace(/\/$/, "")}/rest/api/3`; }
    else return false;
    const url = `${base}/issue/${encodeURIComponent(issue)}?fields=status`;
    let response = await fetch(url, { headers: { Authorization: auth, Accept: "application/json" } });
    if ((response.status === 401 || response.status === 403) && typeof A?.refreshAuth === "function") { await A.refreshAuth(); response = await fetch(url, { headers: { Authorization: A.auth(), Accept: "application/json" } }); }
    if (!response.ok) return false;
    const actual = String((await response.json())?.fields?.status?.name ?? "").trim().toLowerCase();
    const ops = (await mcp("jira_ops", { company, issue })).ops ?? [];
    const pending = ops.find((op) => op.stage === stage);
    return actual === L.stageTitle(stage).toLowerCase() || actual === String(stage).replaceAll("_", " ").toLowerCase() || pending?.to_names?.some((name) => String(name).trim().toLowerCase() === actual);
  } catch (e) { log(`JIRA stage read-back failed for ${issue}:`, e.message); return false; }
}

// Headless grok must never block on an approval prompt: auto-approve, and also explicitly allow every
// configured MCP server (global ~/.grok/config.toml + repo .grok/config.toml), e.g. agents-holding and the
// Atlassian one whatever it's named. Override with AH_GROK_ARGS (space-separated) if needed. --dry-jira denies Jira MCP servers.
function mcpServers() {
  const names = new Set(["agents-holding"]);
  for (const f of [join(homedir(), ".grok/config.toml"), join(repo, ".grok/config.toml")]) {
    if (!existsSync(f)) continue;
    for (const m of readFileSync(f, "utf8").matchAll(/^\[mcp_servers\.("?)([^\]".]+)\1\]/gm)) names.add(m[2]);
  }
  return [...names];
}
const isJiraServer = (n) => /jira|atlassian|confluence/i.test(n);
function grokArgs(prompt, sid, o = {}) {
  const sess = o.resume ? ["--resume", sid] : ["--session-id", sid];
  const mdl = o.model ? ["--model", o.model] : [];
  if (process.env.AH_GROK_ARGS) return [...process.env.AH_GROK_ARGS.split(" ").filter(Boolean), ...sess, ...mdl, "--single", prompt];
  const servers = mcpServers();
  const allows = servers.filter((n) => !(dryJira && isJiraServer(n))).flatMap((n) => ["--allow", `mcp__${n}`]);
  const denies = dryJira ? servers.filter(isJiraServer).flatMap((n) => ["--deny", `mcp__${n}`]) : [];
  return ["--trust", "--always-approve", ...allows, ...denies, ...sess, ...mdl, "--single", prompt];
}

// ---- Supabase Realtime (Phoenix v1 protocol over native WebSocket) ----
let ref = 0;
// Watchdog (every 30s): a socket with nothing received for > AH_STALE_SEC (default 120s; Phoenix heartbeats are answered every 25s)
// is closed -> the normal reconnect path; the user gets one notification per outage.
const sockets = {}, lastRx = {}, downNotified = {}, staleMs = Number(process.env.AH_STALE_SEC ?? 300) * 1000;
setInterval(() => {
  for (const c of companyList) {
    if (!L.socketStale(lastRx[c], Date.now(), staleMs)) continue;
    log(`watchdog: ${c} realtime silent > ${staleMs / 1000}s; reconnecting`);
    if (!downNotified[c]) { downNotified[c] = true; L.desktopNotify(homedir(), "agents-holding", `Listener lost the server connection (${c}); reconnecting`); }
    lastRx[c] = Date.now(); try { sockets[c]?.close(); } catch {}
  }
}, 30000).unref?.();
// Replay real Jira changes missed during an outage (listener or server down): issues updated since the last seen event,
// one reconcile_issue per (issue, status, updated), deduped locally and on the server. Reads Jira only; never writes Jira events.
const reconciling = {};
const recoveryWakeStatus = new Map();
const RECOVERABLE_JIRA_STATUSES = new Set(["in progress", "product work", "ba question", "planned", "pre coding", "reopened", "coding", "qc", "in review"]);
async function reconcile(company, sinceIso, forceActive = false) {
  if (!jira || reconciling[company]) return; reconciling[company] = true;
  try {
    const stc = L.readStatus(homedir())?.companies?.[company] ?? {};
    const since = [sinceIso, stc.last_event_at].filter(Boolean).sort()[0] ?? new Date(Date.now() - 3600e3).toISOString();
    const st = L.stateDir(homedir(), company), seen = X.replaySeen(st), boards = registry.projects.flatMap((p) => p.boards).filter((b) => b.company === company);
    let n = 0;
    for (const b of boards) {
      const jql = forceActive
        ? `project = "${b.project_key}" ORDER BY updated DESC`
        : X.jqlSince(b.project_key, since);
      const raw = await jira.search(jql, ["status", "updated", "summary", "description", "labels", "assignee", "comment"]);
      const res = forceActive ? raw.filter((i) => {
        const s = String(i.fields?.status?.name ?? "").toLowerCase();
        const ck = X.ckptLoad(st, i.key);
        return (i.fields?.labels ?? []).includes("ah-agent-owned") || RECOVERABLE_JIRA_STATUSES.has(s) || !!(ck?.running || ck?.failed);
      }) : raw;
      const replay = (forceActive
        ? res.map((i) => ({ key: i.key, status: i.fields?.status?.name ?? "", updated: i.fields?.updated ?? "" }))
        : X.replayTodo(res, seen)).sort((a, z) => {
        const af = res.find((i) => i.key === a.key)?.fields ?? {}, zf = res.find((i) => i.key === z.key)?.fields ?? {};
        const priority = (f) => (f.labels ?? []).includes("agent-working") ? 0 : 1;
        return priority(af) - priority(zf);
      });
      for (const x of replay) {
        const f = res.find((i) => i.key === x.key)?.fields ?? {};
        const staleRun = clearStaleIssueRun(company, x.key);
        await mirrorSync(company, b.project_key, x.key, x.status, x.updated);
        const latestComment = [...(f.comment?.comments ?? [])].sort((a, z) => String(z.created ?? "").localeCompare(String(a.created ?? ""))).at(-1);
        const r = await mcp("reconcile_issue", { company, issue: x.key, status: x.status, updated: x.updated, project_key: b.project_key, summary: f.summary ?? "", description: f.description ?? "", labels: f.labels ?? [], assignee_account: f.assignee?.accountId ?? null,
          comment: latestComment ? { id: latestComment.id, body: latestComment.body, author: latestComment.author } : null });
        X.replayMark(st, [X.replayKey(x.key, x.status, x.updated)]); n++;
        log(`reconcile ${x.key} "${x.status}": ${r.duplicate ? "already applied" : r.replayed ? `replayed (${r.event ?? "?"}, ${r.stage_before ?? "new"} -> ${r.stage_after ?? "?"})` : `skipped (${r.reason ?? "?"})`}`);
        if (isAutomationEcho(r.event)) {
          log(`reconcile ${x.key}: ignored listener-authored Jira comment; no rules or workflow wake`);
          continue;
        }
        await applyJiraRules({ company, issue: x.key, event: x.status?.toLowerCase() === "done" ? "issue_transitioned" : "label_added" });
        // The server checkpoint, not a Jira-status-to-stage guess, is the
        // source of truth. This resumes Product Work/BA/Planning/PreWork,
        // Working, QC, Reopened and custom active stages at their exact stage.
        let ck = X.ckptLoad(st, x.key);
        // v2026111304 used a fixed retry count. That policy is superseded by
        // evidence-based diagnosis; release only those legacy cap blocks so an
        // active task can resume from its existing server/local stage. Other
        // QC blocks (which have a diagnostic reason, not `limit`) stay blocked.
        const taskCheckpoint = L.loadPlan(st, x.key);
        if (taskCheckpoint.qc_remediation_blocked && Object.hasOwn(taskCheckpoint.qc_remediation_blocked, "limit")) {
          L.savePlan(st, x.key, { qc_remediation_blocked: null, qc_remediation_attempts: 0, qc_failure_signature: null, qc_failure_history: [] });
          X.ckptSave(st, x.key, { qc_remediation_blocked: null, running: false, last_error: null });
          if (jira) await jira.labels(x.key, [], [X.BLOCKED_LABEL]).catch((e) => log(`legacy QC block label cleanup failed for ${x.key}: ${e.message}`));
          ck = X.ckptLoad(st, x.key);
          log(`recovery ${x.key}: cleared superseded fixed-count QC block; retaining current stage ${ck?.stage ?? r.stage_after ?? "?"}`);
        }
        const idleStatus = String(x.status ?? "");
        const activeStatus = RECOVERABLE_JIRA_STATUSES.has(idleStatus.toLowerCase()) || (f.labels ?? []).includes("ah-agent-owned");
        const recoveredUserMove = !r.duplicate && r.replayed && /^(reopened|coding)$/i.test(idleStatus);
        const mayInspect = activeStatus || staleRun || forceActive || recoveredUserMove;
        let resumeAction = null;
        if (mayInspect && !ck?.running) {
          try { resumeAction = await mcp("next_action", { company, task: x.key, listener_jira: true }); }
          catch (e) { log(`reconcile ${x.key}: next_action recovery lookup failed: ${e.message}`); }
        }
        // Server next_action describes the workflow's next legal action, but
        // during restart it may be ahead of a local QC checkpoint (for example
        // the server was advanced to Working while QC was mid-run). Never let
        // that stale/advanced server stage bypass locally persisted QC work.
        const planCheckpoint = L.loadPlan(st, x.key);
        const localStage = String(ck?.stage ?? "").toLowerCase();
        const hasQcEvidence = !!(planCheckpoint.qc_checklist_posted || planCheckpoint.qc_failure_signature || planCheckpoint.qc_failure_history?.length || planCheckpoint.qc_remediation_blocked);
        const checkpointStage = localStage === "qc" && hasQcEvidence ? "qc" : null;
        const recoveryAction = checkpointStage ? { ...(resumeAction ?? {}), stage: "qc", waiting: false } : resumeAction;
        const runnableStage = recoveryAction?.stage && !recoveryAction.waiting;
        if (checkpointStage && ck?.qc_remediation_blocked && (/^(reopened|coding)$/i.test(idleStatus) || recoveredUserMove)) {
          L.savePlan(st, x.key, { qc_remediation_blocked: null, qc_failure_signature: null, qc_failure_history: [] });
          X.ckptSave(st, x.key, { qc_remediation_blocked: null, running: false, failed: null, last_error: null });
          if (jira) await jira.labels(x.key, [], [X.BLOCKED_LABEL]).catch((e) => log(`stale QC block label cleanup failed for ${x.key}: ${e.message}`));
          ck = X.ckptLoad(st, x.key);
          log(`recovery ${x.key}: cleared QC stop after explicit user Jira move to ${idleStatus}; keeping stage QC`);
        }
        const recoveryKey = `${company}/${x.key}`;
        const dispatchKey = `${idleStatus}|${resumeAction?.stage ?? ""}|${x.updated ?? ""}`;
        const mapKey = `${recoveryKey}:resume`;
        const alreadyDispatched = recoveryWakeStatus.get(mapKey) === dispatchKey;
        const userResumed = (recoveredUserMove || (!!ck?.qc_remediation_blocked && /^(reopened|coding)$/i.test(idleStatus))) && runnableStage;
        const idleRecovery = mayInspect && !ck?.running && !ck?.workflow_blocked && !ck?.qc_remediation_blocked && runnableStage;
        const shouldWake = userResumed || (idleRecovery && (forceActive || staleRun || !alreadyDispatched));
        if (shouldWake) {
          recoveryWakeStatus.set(mapKey, dispatchKey);
          const event = userResumed ? "user_move" : staleRun ? "reconcile" : "jira_startup_scan";
          const recoveryStage = recoveryAction.stage;
          log(`reconcile ${x.key}: resuming ${checkpointStage ? "local QC evidence checkpoint" : "server checkpoint"} at ${recoveryStage} (Jira status ${idleStatus || "?"}${forceActive ? ", startup recovery" : ""})`);
          wake({ company, issue: x.key, event, stage: recoveryStage, updated: x.updated });
        } else if (mayInspect && !ck?.qc_remediation_blocked && resumeAction?.waiting) {
          log(`reconcile ${x.key}: preserving waiting checkpoint at ${resumeAction.stage ?? "current stage"}; no agent restart`);
        }
      }
    }
    log(`reconcile ${company}: ${n} change(s) ${forceActive ? "from active recovery scan" : `since ${since}`}`);
    L.writeStatus(homedir(), { companies: { [company]: { reconciled_at: new Date().toISOString(), reconciled: n } } });
  } finally { reconciling[company] = false; }
}
// Webhooks require Jira site-admin permission. Keep a bounded, read-only
// reconcile fallback active even when realtime is healthy.
// Company setting: Jira status sync interval. AH_JIRA_RECONCILE_SEC remains a
// local diagnostic override; never poll faster than once per minute.
setInterval(() => {
  const now = Date.now();
  for (const c of companyList) if (now - statusSyncAt[c] >= (envStatusSyncSec ?? statusSyncSec[c]) * 1000) {
    statusSyncAt[c] = now;
    reconcile(c).catch((e) => log(`scheduled reconcile ${c} failed:`, e.message));
  }
}, 10000).unref?.();
// Company-defined Jira Listener rules: real events only; deterministic planning and Jira actions use zero model tokens.
const RULE_EVENTS = { user_move: "issue_transitioned", agent_move: "issue_transitioned", issue_transitioned: "issue_transitioned", user_comment: "comment_created", comment_created: "comment_created", task_done: "issue_transitioned", subtask_done: "all_subtasks_done", assignee_changed: "assignee_changed", label_added: "label_added" };
async function applyJiraRules(p) {
  if (!p.issue || !jiraCfg) return;
  const board = registry.projects.flatMap((pr) => pr.boards ?? []).find((b) => b.project_key === p.issue.split("-")[0] && b.company === (p.company ?? company));
  const project = registry.projects.find((pr) => pr.path && (pr.boards ?? []).includes(board));
  if (!project) return;
  const co = p.company ?? company;
  const { rules } = JR.loadRules(project.path, co, { project: board?.project_key, defaultProcess: await JR.defaultProcess(co, mcp) }); if (!rules.some((r) => r.enabled)) return;
  const stateDir = join(homedir(), ".config/agents-holding/state", p.company ?? company), auditFile = join(stateDir, "jira-rule-actions.json");
  let audit = {}; try { audit = JSON.parse(readFileSync(auditFile, "utf8")); } catch {}
  const updated = issueUpdated(p.issue);
  try {
    const A = await (await import("./attach.mjs")).atlassianToken(homedir(), { site: board?.site }); if (!A?.auth) return log("rules: Jira not connected");
    const req = jiraRaw(A), issue = await req("GET", `/issue/${encodeURIComponent(p.issue)}?fields=summary,status,issuetype,parent,labels,assignee,updated`);
    const status = issue.fields?.status?.name, isDone = issue.fields?.status?.statusCategory?.key === "done" || status?.toLowerCase() === "done";
    const event = RULE_EVENTS[p.event] ?? p.event, events = [...new Set([event, event === "issue_transitioned" && isDone && issue.fields?.parent ? "all_subtasks_done" : null].filter(Boolean))];
    const actions = [];
    for (const ev of events) { const ctx = await JR.contextFor(req, issue); for (const r of rules) for (const a of JR.planRule(r, issue, ev, ctx)) { const id = `${r.id}:${ev}:${a.index}:${a.key}:${issue.fields?.updated ?? updated}`; if (!audit[id]) actions.push({ ...a, audit_id: id }); } }
    const result = await JR.executeActions(req, actions, { dry: dryJira,
      runStaff: async (a) => { const cp = await import("node:child_process"); cp.execFileSync(process.execPath, [join(homedir(), ".agents-holding/scripts/run-cli.mjs"), a.staff, a.request ?? interpolateRule(a.text, issue), "--company", p.company ?? company], { cwd: project.path, stdio: "inherit" }); },
      notify: async (a) => { appendFileSync(join(homedir(), ".config/agents-holding/state", p.company ?? company, "ceo-notices.log"), `${new Date().toISOString()} [${a.rule}] ${a.text ?? a.to}\n`); } });
    for (const a of result) { if (a.ok && !dryJira) audit[a.audit_id] = new Date().toISOString(); log(`rule ${a.rule}: ${a.type} ${a.key} ${dryJira ? "(dry-run)" : a.ok ? "ok" : `failed: ${a.error}`}`); }
    if (!dryJira && result.length) { mkdirSync(stateDir, { recursive: true }); writeFileSync(auditFile, JSON.stringify(Object.fromEntries(Object.entries(audit).slice(-5000)), null, 2), { mode: 0o600 }); }
  } catch (e) { log(`rules ${p.issue}: ${e.message}`); }
}
const issueUpdated = () => new Date().toISOString();
const interpolateRule = (text, issue) => String(text ?? "").replaceAll("{issue}", issue.key).replaceAll("{status}", issue.fields?.status?.name ?? "");
const backoffs = {}, joinedOnce = {};
async function connect(company) {
  backoffs[company] ??= 1000;
  const sub = await mcp("realtime_subscription", { company });
  const ws = new WebSocket(`${sub.url.replace(/^http/, "ws")}/realtime/v1/websocket?apikey=${sub.publishable_key}&vsn=1.0.0`);
  const topic = `realtime:${sub.topic}`;
  const send = (t, event, payload) => ws.send(JSON.stringify({ topic: t, event, payload, ref: String(++ref) }));
  let hb;
  sockets[company] = ws; lastRx[company] = Date.now();
  const rt = (state) => L.writeStatus(homedir(), { companies: { [company]: { realtime: state, realtime_at: new Date().toISOString() } } });
  rt("connecting");
  ws.onopen = () => {
    send(topic, "phx_join", { config: { broadcast: { self: false, ack: false }, presence: { key: "" }, postgres_changes: [], private: true }, access_token: sub.publishable_key });
    hb = setInterval(() => send("phoenix", "heartbeat", {}), 25000);
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data); lastRx[company] = Date.now();
    if (msg.event === "phx_reply" && msg.topic === topic) { log("join", msg.payload.status, "company", company); if (msg.payload.status === "ok") { joined.add(company); backoffs[company] = 1000; heartbeat(); rt("joined"); if (!joinedOnce[company]) { joinedOnce[company] = true; reconcile(company, undefined, true).catch((e) => log("reconcile failed:", e.message)); } if (downNotified[company]) { downNotified[company] = false; L.desktopNotify(homedir(), "agents-holding", `Listener reconnected (${company})`); reconcile(company, undefined, true).catch((e) => log("reconcile failed:", e.message)); } } else { joined.delete(company); heartbeat("starting"); rt(`join ${msg.payload.status}`); } }
    if (msg.event === "broadcast" && msg.payload?.event === "next_action") {
      const raw = msg.payload.payload ?? {};
      // Realtime topics are company-scoped, but a stale/misrouted server
      // broadcast must never make a listener run another company's issue.
      // Trust the local repo registry as the final routing boundary.
      if (raw.company && raw.company !== company) { log("skip", raw.issue ?? raw.task_id ?? "", `(event company ${raw.company} != ${company})`); return; }
      const issueKey = raw.issue ?? raw.task_id ?? "";
      const projectKey = String(issueKey).split("-")[0].toUpperCase();
      const ownsProject = registry.projects.some((pr) => (pr.boards ?? []).some((b) => b.company === company && String(b.project_key).toUpperCase() === projectKey));
      if (issueKey && !ownsProject) { log("skip", issueKey, `(project ${projectKey} is not registered for ${company}/${onlyRepo ?? repo})`); return; }
      const p = { ...raw, company };
      if (p.enterprise && company in myJira && p.assignee_account !== myJira[company]) { log("skip", p.issue ?? "", "(assigned to someone else)"); return; }
      if (isAutomationEcho(p.event)) { log("skip agent-authored comment event", p.issue ?? p.task_id ?? ""); return; }
      if (p.rules_only) { applyJiraRules(p).catch((e) => log("rules failed:", e.message)); return; }
      L.writeStatus(homedir(), { companies: { [company]: { last_event_at: new Date().toISOString(), last_event: `${p.event} ${p.issue ?? ""}`.trim() } } });
      log("next_action", company, p.event, p.issue ?? p.task_id ?? "", "stage", p.stage, p.waiting ? "(waiting on user)" : "");
      const sf = p.staffing; // staffing gate (needs-hire / needs-decision): post ONE rich comment + label, no run; cleared -> remove labels
      if (sf && (p.issue ?? p.task_id)) {
        const k = p.issue ?? p.task_id, other = ["needs-hire", "needs-decision"].filter((l) => l !== sf.label);
        const nd = { ...(L.readStatus(homedir())?.companies?.[company]?.needs ?? {}) }; if (sf.kind === "ok") delete nd[k]; else nd[k] = sf.label;
        L.writeStatus(homedir(), { companies: { [company]: { needs: nd } } });
        if (sf.kind !== "ok") {
          log(`staffing ${k}: ${sf.kind} ${[...(sf.missing_roles ?? []), ...(sf.missing_skills ?? [])].join(",")}${sf.post ? "" : " (already asked)"}`);
          if (jira) jira.labels(k, [sf.label], other).catch((e) => log("Jira label failed:", e.message))
            .then(() => (p.say ? comms(k, p.say) : null)).then(() => (sf.post && sf.text ? comms(k, sf.text, sf.kind === "needs_hire" ? "hire" : "decision") : null)).catch((e) => log("Jira comment failed:", e.message));
          if (sf.post) L.notify?.(`Jira Listener: ${k} ${sf.kind === "needs_hire" ? "needs a hire" : "needs your decision"}`);
          return;
        }
        if (sf.clear && jira) jira.labels(k, [], ["needs-hire", "needs-decision"]).catch((e) => log("Jira label failed:", e.message));
      }
      if (p.say && (p.issue ?? p.task_id)) { // server-decided one-off reply (To Do comment / "who should take this?"): post as is, no run
        const k = p.issue ?? p.task_id;
        comms(k, p.say);
        if (!(p.event === "staffing_choice" && !p.waiting)) return; // "3 proceed": confirm, then run
      }
      applyJiraRules(p).catch((e) => log("rules failed:", e.message));
      if (p.waiting) return; // user gate
      if (DEBOUNCED.has(p.event)) return debounce(p); // a drag + comment arrive as 2 webhooks: one run, after both landed
      // agent_move: the agent's own advance. If a run for that issue is still active it is queued and handled
      // after exit (the run may stop right after advancing, e.g. pre_coding -> coding, leaving the new stage undone).
      wake(p);
      return;
    }
  };
  ws.onclose = () => { clearInterval(hb); joined.delete(company); heartbeat("starting"); if (sockets[company] === ws) delete sockets[company]; rt("disconnected"); log(`\x1b[31mrealtime disconnected (${company})\x1b[0m`);
    if (!downNotified[company]) { downNotified[company] = true; L.desktopNotify(homedir(), "agents-holding", `Jira Listener lost the server connection (${company}); reconnecting`); } const b = backoffs[company]; log("socket closed", company, "; reconnect in", b, "ms"); setTimeout(() => connect(company).catch(fail(company)), b); backoffs[company] = Math.min(b * 2, 60000); };
  ws.onerror = () => {};
}
const fail = (company) => (e) => { const b = backoffs[company] ?? 1000; log("error", company, e.message); setTimeout(() => connect(company).catch(fail(company)), b); backoffs[company] = Math.min(b * 2, 60000); };
// Manual one-shot replay of a missed/killed run: holding listener run --run KAN-1 --event user_comment --stage todo
if (opt("--run")) { log("manual run", opt("--run")); wake({ company: opt("--company", company), issue: opt("--run"), event: opt("--event", "manual"), stage: opt("--stage", "?") }); }
else {
log("holding listener run:", registry.projects.length, "project(s),", companyList.length, "company subscription(s)", lean ? "LEAN" : "legacy", dryJira ? "DRY-JIRA" : listenerJira ? "jira-by-listener" : "jira-by-agent", "mcp", mcpServers().join(","), "timeout", runTimeoutMs / 60000, "min");
for (const c of companyList) connect(c).catch(fail(c));
}

// Cross-team linked propagation (generic; rules: holding company link add <SRC> --to P1,P2). Real Jira links only; per-target isolation.
async function crossTeamSweep() {
  if (!listenerJira || !jiraCfg || dryJira) return;
  let layer = null; try { const d = await mcp("staff_policy_get", { company, staff: "*" }); layer = (d?.data ?? d)?.company; } catch (e) { return log("cross-team: policy read failed:", e.message); }
  if (!layer?.cross_team?.length && !layer?.processes?.length) return;
  const boardCo = (pk) => registry.projects.flatMap((p) => p.boards ?? []).find((b) => b.project_key === pk)?.company;
  const allowed = (pk) => { const co = boardCo(pk); if (!co) return process.env.AH_CROSS_STRICT === "0";
    try { const p = POL.loadPolicy(homedir(), co, "jira-listener"); return p?.permissions?.jira_transition !== false; } catch { return process.env.AH_CROSS_STRICT === "0"; } };
  const res = await XT.sweep(jiraRaw(jiraCfg), layer, { stateDir: join(homedir(), ".config/agents-holding/state", company), allowed, log,
    notify: async (a) => { appendFileSync(join(homedir(), ".config/agents-holding/state", company, "ceo-notices.log"), `${new Date().toISOString()} [${a.process}] ${a.text}\n`); log(`CEO notice: ${a.text}`); } });
  const bad = res.filter((r) => !r.ok); if (bad.length) log(`cross-team: ${bad.length} target(s) failed; will retry next sweep`);
}
setInterval(() => { crossTeamSweep().catch((e) => log("cross-team sweep failed:", e.message)); }, Number(process.env.AH_CROSS_SEC ?? 120) * 1000);
