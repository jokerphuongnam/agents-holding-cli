#!/usr/bin/env node
// holding project add | remove | list  -- manage ~/.config/agents-holding/projects.json (no secrets).
//   holding project add [--repo DIR] --jira-project KEY [--jira-project KEY2 ...] [--company ID] [--name NAME] [--site URL]
//                       [--auto-pr on|off|server] [--agent grok|claude|codex] [--workflow NAME] [--no-validate]
//   holding project remove [--repo DIR|NAME] [--jira-project KEY]     (no key = remove the repo)
//   holding project list [--json]
// Validation uses Jira lazily (OAuth Keychain or API token). Install / company create never call this.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as R from "./registry.mjs";
import * as L from "./lean.mjs";
import { projectConfig } from "./server-mcp.mjs";

const [cmd, ...args] = process.argv.slice(2);
const all = (n) => args.flatMap((a, i) => (a === n ? [args[i + 1]] : [])).filter(Boolean);
const opt = (n, d) => all(n)[0] ?? d;
const home = homedir();
const die = (m) => { console.error("error: " + m); process.exit(2); };
const jiraCfg = (() => { try { return JSON.parse(readFileSync(join(home, ".config/agents-holding/jira.json"), "utf8")); } catch { return null; } })();
const reg = () => R.load(home) ?? R.empty();

const normSite = (s) => {
  if (!s) return undefined;
  const trimmed = String(s).trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
};

async function validate(site, key, explicitSite = false) {
  const { atlassian } = await import("./attach.mjs");
  const trySite = async (targetSite) => {
    const A = await atlassian(home, targetSite ? { site: targetSite } : {});
    const base = A.jira || `${(targetSite || A.site || "").replace(/\/$/, "")}/rest/api/3`;
    const r = await fetch(`${base}/project/${encodeURIComponent(key)}`, {
      headers: { Authorization: A.auth(), Accept: "application/json" },
    });
    return { r, A, resolvedSite: normSite(A.site || targetSite) };
  };
  let first;
  try {
    first = await trySite(site);
  } catch (e) {
    return { label: `skipped (${e.message})`, site };
  }
  if (first.r.ok) {
    const j = await first.r.json();
    return { label: `ok (${j.name})`, site: first.resolvedSite || site };
  }
  // If --site was not explicitly forced and the default site returned 404,
  // probe other accessible sites in the same Atlassian OAuth account pool.
  if (!explicitSite && first.r.status === 404) {
    let resources = Array.isArray(jiraCfg?.resources) ? jiraCfg.resources : [];
    if (!resources.length) {
      try {
        const freshCfg = JSON.parse(readFileSync(join(home, ".config/agents-holding/jira.json"), "utf8"));
        resources = Array.isArray(freshCfg?.resources) ? freshCfg.resources : [];
      } catch {}
    }
    const tried = new Set([normSite(first.resolvedSite || site)]);
    for (const res of resources) {
      const candidate = normSite(res?.url);
      if (!candidate || tried.has(candidate)) continue;
      tried.add(candidate);
      try {
        const probe = await trySite(candidate);
        if (probe.r.ok) {
          const j = await probe.r.json();
          return { label: `ok (${j.name}) [auto-selected ${candidate}]`, site: probe.resolvedSite || candidate };
        }
      } catch {}
    }
  }
  die(`Jira project ${key} not found on ${first.resolvedSite || site} (HTTP ${first.r.status}). Pass --site https://<your-site>.atlassian.net if the project lives on another site.`);
}

async function main() {
if (cmd === "sync") {
  const r = R.load(home) ?? R.empty();
  try {
    const companies = R.companies(r), payload = await Promise.all(companies.map((company) => projectConfig(company)));
    const out = R.syncServerCompanies(r, payload, { site: jiraCfg?.site });
    R.save(home, r); for (const x of out.changed) console.log(`synced ${x}`); for (const x of out.warnings) console.error(`warning: ${x}`);
    console.log(`project mappings synced from server: ${out.changed.length} changed`);
  } catch (e) { die(`could not sync project mappings from server: ${e.message}`); }
} else if (cmd === "add") {
  const repo = resolve(opt("--repo", process.cwd()));
  if (!existsSync(join(repo, ".git"))) die(`${repo} is not a git repo (run inside the repo or pass --repo)`);
  let company = opt("--company"); if (!company) { try { company = JSON.parse(readFileSync(join(repo, ".agents/company.json"), "utf8")).company; } catch {} }
  if (!company) die("which company? pass --company ID (or run /ceo in the repo to create .agents/company.json)");
  let keys = all("--jira-project");
  if (!keys.length) {
    try {
      const row = await projectConfig(company);
      const raw = row?.boards ?? row?.jira_projects ?? row?.jira ?? row?.projects ?? row?.jira_project_key ?? [];
      const boards = (Array.isArray(raw) ? raw : [raw]).map((x) => typeof x === "string" ? x : (x?.project_key ?? x?.key ?? x?.projectKey ?? x?.jira_project ?? x?.jira_project_key ?? row?.jira_project ?? row?.jira_project_key)).filter(Boolean);
      keys = [...new Set(boards)];
    } catch (e) { die(`could not resolve Jira project from server: ${e.message}`); }
  }
  if (!keys.length) die("server has no Jira project mapping for this company (or pass --jira-project KEY)");
  const explicitSite = Boolean(opt("--site"));
  let site = normSite(opt("--site")) || normSite(jiraCfg?.site);
  if (!site) {
    try { const A = await (await import("./attach.mjs")).atlassianToken(home); site = normSite(A?.site); } catch {}
  }
  if (!site) die("pass --site https://<you>.atlassian.net (or: holding jira connect)");
  const ap = opt("--auto-pr"); const settings = { ...(ap && { auto_pr: ap === "on" ? true : ap === "off" ? false : null }), ...(opt("--agent") && { agent: opt("--agent") }), ...(opt("--workflow") && { workflow: opt("--workflow") }) };
  const r = reg();
  for (const k of keys) {
    const val = args.includes("--no-validate")
      ? { label: "not validated", site }
      : await validate(site, k.toUpperCase(), explicitSite);
    const boardSite = val.site || site;
    const p = R.addBoard(r, { path: repo, name: opt("--name"), site: boardSite, project_key: k, company, settings });
    const others = R.candidates(r, { company, issue: `${k.toUpperCase()}-1`, site: boardSite }).filter((x) => x !== p).map((x) => x.name);
    console.log(`added ${k.toUpperCase()} (${boardSite}, company ${company}) -> ${p.name} ${p.path}  Jira: ${val.label}${others.length ? `\n  note: ${k.toUpperCase()} also feeds ${others.join(", ")}; tasks need a label repo:<name> (or component) to pick the repo(s)` : ""}`);
  }
  R.save(home, r); console.log("restart the listener to pick it up: holding listener start");
} else if (cmd === "remove") {
  const r = R.load(home) ?? die("no registry");
  const n = R.removeBoard(r, { path: opt("--repo", process.cwd()), project_key: opt("--jira-project") });
  if (!n) die("nothing matched"); R.save(home, r); console.log(`removed ${n} entr${n === 1 ? "y" : "ies"}; restart the listener: holding listener start`);
} else if (cmd === "list") {
  const r = R.load(home) ?? R.empty();
  const check = R.reconcile(r); for (const i of check.issues) console.error(`warning: ${i.message}`);
  if (args.includes("--json")) console.log(JSON.stringify(r, null, 1));
  else if (!r.projects.length) console.log("no projects (holding project add --jira-project KEY inside a repo)");
  else for (const p of r.projects) console.log(`${p.name}  ${p.path}\n  boards: ${p.boards.map((b) => `${b.project_key}@${b.company}`).join(", ")}\n  settings: ${JSON.stringify(p.settings)}`);
} else die("usage: projects.mjs add|remove|sync|list");
}
main().catch((e) => { console.error(e.message || e); process.exit(1); });
