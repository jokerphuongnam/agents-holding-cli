#!/usr/bin/env node
// Local MCP stdio server bridging Antigravity (IDE / App / agy CLI) and Gemini CLI
// to live user-registered PTY terminals (`holding terminal register`).
// Strictly scoped by company + repo: never falls back to another company/repo,
// enforces local staff shell-deny policy, and never exposes PTY auth tokens.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import * as POL from "./policy.mjs";

const VERSION = (() => {
  try {
    return readFileSync(new URL("./VERSION", import.meta.url), "utf8").trim() || "0";
  } catch {
    return "0";
  }
})();

const millis = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  const n = Number(value);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  const d = Date.parse(String(value ?? ""));
  return Number.isFinite(d) ? d : 0;
};

function safeRealpath(p) {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
}

export function loadTerminalRecords(home = homedir()) {
  const dir = join(home, ".config/agents-holding/terminal-sessions");
  const found = {};
  try {
    Object.assign(found, JSON.parse(readFileSync(join(dir, "sessions.json"), "utf8")));
  } catch {}
  try {
    for (const f of readdirSync(dir).filter((name) => name.startsWith("pty-") && name.endsWith(".json"))) {
      try {
        const s = JSON.parse(readFileSync(join(dir, f), "utf8"));
        if (s?.session_id) found[s.session_id] = s;
      } catch {}
    }
  } catch {}
  return Object.values(found);
}

function inferCompanyFromRepo(repoReal, home = homedir()) {
  // 1. Nearest .agents/company.json walking up from repoReal
  let cur = repoReal;
  for (;;) {
    const file = join(cur, ".agents", "company.json");
    if (existsSync(file)) {
      try {
        const j = JSON.parse(readFileSync(file, "utf8"));
        const slug = j?.company ?? j?.slug ?? null;
        if (slug) return String(slug);
      } catch {}
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // 2. projects.json exact/prefix match if unambiguous
  try {
    const reg = JSON.parse(readFileSync(join(home, ".config/agents-holding/projects.json"), "utf8"));
    const matches = (reg?.projects ?? [])
      .map((p) => {
        try {
          const rp = realpathSync(resolve(p.path));
          if (repoReal === rp || repoReal.startsWith(rp + "/")) {
            const companies = [...new Set((p.boards ?? []).map((b) => b.company).filter(Boolean))];
            if (!companies.length && p.company) companies.push(p.company);
            return { len: rp.length, companies };
          }
        } catch {}
        return null;
      })
      .filter(Boolean)
      .sort((a, b) => b.len - a.len);
    if (matches.length) {
      const top = matches[0].len;
      const companies = [...new Set(matches.filter((m) => m.len === top).flatMap((m) => m.companies))];
      if (companies.length === 1) return companies[0];
    }
  } catch {}
  return null;
}

export function probePty(session, timeoutMs = 2000) {
  return new Promise((resolveProbe) => {
    if (!session?.socket || !session?.token || !existsSync(session.socket)) {
      return resolveProbe({ ok: false, reason: "missing socket or auth metadata" });
    }
    const socket = createConnection(session.socket);
    let settled = false;
    let buffer = "";
    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      resolveProbe(v);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: "status probe timed out" }), timeoutMs);
    socket.on("connect", () => socket.write(JSON.stringify({ op: "status", token: session.token }) + "\n"));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (const line of buffer.split("\n")) {
        if (!line.trim()) continue;
        try {
          const state = JSON.parse(line);
          if (state.session_id !== session.session_id) {
            return finish({ ok: false, reason: `socket belongs to ${state.session_id ?? "unknown"}` });
          }
          if (state.status !== "connected") {
            return finish({ ok: false, reason: `PTY reports ${state.status ?? "unknown"}` });
          }
          return finish({ ok: true, heartbeat_at: state.heartbeat_at, active_job: state.active_job ?? null });
        } catch {}
      }
    });
    socket.on("error", (e) => finish({ ok: false, reason: `${e.code ?? "socket error"}: ${e.message}` }));
    socket.on("close", () => {
      if (!settled) finish({ ok: false, reason: "socket closed without status" });
    });
  });
}

function dispatchToSocket(session, command, repoReal, timeoutMs, { isAsync = false, callback = null } = {}) {
  return new Promise((resolveResult) => {
    const socket = createConnection(session.socket);
    let connected = false;
    let settled = false;
    let pending = "";
    let output = "";
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      resolveResult({ ...result, session_id: session.session_id });
    };
    const timer = setTimeout(
      () => finish({ ok: false, retryable: false, reason: "registered terminal command timed out" }),
      timeoutMs
    );
    socket.on("connect", () => {
      connected = true;
      const payload = { op: "dispatch", token: session.token, command };
      if (isAsync) payload.async = true;
      if (callback && typeof callback === "object") payload.callback = callback;
      socket.write(JSON.stringify(payload) + "\n");
    });
    socket.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      pending += text;
      output += text;
      let end;
      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.event === "accepted" && isAsync) {
          return finish({
            ok: true,
            status: "running",
            async: true,
            job_id: event.job_id,
            message: "Dispatched asynchronously in registered PTY. Completion will be written to job store and delivered via wake-up callback.",
          });
        }
        if (event.event === "completion") {
          if (
            event.session_id !== session.session_id ||
            event.command !== command ||
            safeRealpath(event.repo) !== repoReal ||
            safeRealpath(event.cwd) !== repoReal
          ) {
            return finish({
              ok: false,
              retryable: false,
              reason: "terminal completion did not match the requested session, command, and repo",
              job_id: event.job_id,
            });
          }
          const cleanOut = output.slice(0, Math.max(0, output.length - line.length - 1)).slice(-24000);
          return finish({
            ok: true,
            status: "completed",
            job_id: event.job_id,
            exit_code: event.exit_code,
            transcript_sha256: event.transcript_sha256,
            output: cleanOut,
          });
        }
        if (event.ok === false) {
          const busy = /terminal (?:already running|is busy)/i.test(String(event.error ?? ""));
          return finish({
            ok: false,
            retryable: !busy,
            reason: event.error ?? "terminal rejected command",
            active_job: event.active_job,
            active_command: event.active_command,
          });
        }
      }
    });
    socket.on("error", (error) =>
      finish({
        ok: false,
        retryable: !connected,
        reason: `terminal IPC ${connected ? "failed after connect" : "connection failed"}${error.code ? ` (${error.code})` : ""}: ${error.message}`,
      })
    );
    socket.on("close", () => {
      if (!settled) finish({ ok: false, retryable: !connected, reason: "terminal socket closed without a completion event" });
    });
  });
}

function loadStaffPolicy(home, company, role) {
  if (!company) return null;
  try {
    const file = join(home, ".config/agents-holding/state", company, "policy.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    return POL.mergePolicy(role || "staff", saved.company ? { ...saved.company, __company: true } : null, saved.staff?.[role] ?? null);
  } catch {
    return role ? POL.mergePolicy(role) : null;
  }
}

function auditDispatch(home, record) {
  try {
    const dir = join(home, ".config/agents-holding/logs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, "terminal-dispatch.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n", { mode: 0o600 });
  } catch {}
}

export const TOOLS = [
  {
    name: "terminal_status",
    description:
      "List user-registered Agents Holding PTY terminals and probe whether their live IPC sockets are connected. Optionally filter by company and/or repo path.",
    inputSchema: {
      type: "object",
      properties: {
        company: { type: "string", description: "Optional company slug filter" },
        repo: { type: "string", description: "Optional repository path filter" },
        include_disconnected: { type: "boolean", description: "Include historical disconnected sessions (default false)" },
      },
    },
  },
  {
    name: "dispatch_terminal",
    description:
      "Run one exact shell command inside a live user-registered PTY terminal (`holding terminal register`) for a specific company and repository. Strictly scoped: never falls back to another company or repo. Returns session_id, job_id, exit_code, transcript_sha256, and output.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", minLength: 1, maxLength: 20000, description: "Exact shell command to run in the registered PTY" },
        repo: { type: "string", description: "Absolute repository path bound to the terminal (optional if session_id or AH_WORKSPACE_ROOT is provided)" },
        company: { type: "string", description: "Company slug (optional if resolvable from repo .agents/company.json, session_id, or AH_COMPANY)" },
        session_id: { type: "string", description: "Optional specific registered terminal session_id to target" },
        issue_key: { type: "string", maxLength: 64 },
        stage: { type: "string", maxLength: 64 },
        async: { type: "boolean", description: "If true, return immediately with job_id while command runs in PTY; completion fires wake-up callback and is stored for terminal_job_status." },
        callback: {
          type: "object",
          description: "Optional wake-up callback config for async jobs",
          properties: {
            conversation_id: { type: "string", description: "Antigravity conversation ID to resume via agy CLI on completion" },
            notify: { type: "boolean", description: "Show macOS notification on completion (default true)" },
            webhook_url: { type: "string", description: "Optional localhost webhook URL to POST completion JSON" },
          },
        },
      },
      required: ["command"],
    },
  },
  {
    name: "terminal_job_status",
    description:
      "Check status, exit_code, transcript path, and tail output of an async or completed PTY job by job_id (or list the most recent jobs).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Specific job_id returned by dispatch_terminal (omit to list recent jobs)" },
      },
    },
  },
];

export function createTerminalServer({ home = homedir(), env = process.env, write = (s) => process.stdout.write(s) } = {}) {
  const pinnedCompany = String(env.AH_COMPANY || "").trim() || null;
  const pinnedRepo = env.AH_WORKSPACE_ROOT ? safeRealpath(env.AH_WORKSPACE_ROOT) : null;
  const role = String(env.AH_STAFF || "interactive").trim();
  const timeoutMs = Number(env.AH_TERMINAL_TIMEOUT_MS) || 4 * 60 * 60 * 1000;

  async function handleTerminalStatus(args = {}) {
    const reqCompany = pinnedCompany || (args.company ? String(args.company).trim() : null);
    const reqRepo = pinnedRepo || (args.repo ? safeRealpath(String(args.repo)) : null);
    if (pinnedCompany && args.company && String(args.company).trim() !== pinnedCompany) {
      throw new Error(`terminal MCP is scoped to company ${pinnedCompany}`);
    }
    if (pinnedRepo && args.repo && safeRealpath(String(args.repo)) !== pinnedRepo) {
      throw new Error(`terminal MCP is scoped to repo ${pinnedRepo}`);
    }
    const all = loadTerminalRecords(home).filter((s) => {
      if (reqCompany && s.company !== reqCompany) return false;
      if (reqRepo && safeRealpath(s.repo) !== reqRepo) return false;
      return true;
    });
    const now = Date.now();
    const includeDisconnected = args.include_disconnected === true;
    const sorted = all.sort((a, b) => millis(b.heartbeat_at) - millis(a.heartbeat_at));
    const liveCandidates = sorted.filter((s) => s.socket && existsSync(s.socket) && millis(s.heartbeat_at) > 0 && now - millis(s.heartbeat_at) < 90_000);
    const toProbe = includeDisconnected ? sorted : (liveCandidates.length ? liveCandidates : sorted.slice(0, 5));
    const probed = await Promise.all(
      toProbe.map(async (s) => {
        const fresh = millis(s.heartbeat_at) > 0 && now - millis(s.heartbeat_at) < 90_000;
        const probe = s.socket && existsSync(s.socket) ? await probePty(s, 1500) : { ok: false, reason: "socket missing" };
        return {
          session_id: s.session_id,
          company: s.company,
          repo: s.repo,
          cwd: s.cwd,
          transport: s.transport ?? "pty",
          status: probe.ok ? "connected" : "disconnected",
          live: probe.ok && fresh,
          heartbeat_at: probe.heartbeat_at ?? s.heartbeat_at ?? null,
          active_job: probe.active_job ?? s.active_job ?? null,
          ...(probe.ok ? {} : { reason: probe.reason }),
        };
      })
    );
    const liveCount = probed.filter((s) => s.live).length;
    return {
      scoped_company: reqCompany,
      scoped_repo: reqRepo,
      live_count: liveCount,
      total_records: sorted.length,
      sessions: probed,
    };
  }

  async function handleDispatchTerminal(args = {}) {
    const command = String(args.command ?? "").trim();
    if (!command || command.length > 20_000) throw new Error("command must be 1–20000 characters");
    const issueKey = args.issue_key ? String(args.issue_key).slice(0, 64) : null;
    const stage = args.stage ? String(args.stage).slice(0, 64) : null;
    const correlationId = randomUUID();
    const records = loadTerminalRecords(home);

    const reqSessionId = args.session_id ? String(args.session_id).trim() : null;
    const hintedSession = reqSessionId ? records.find((s) => s.session_id === reqSessionId) : null;

    let repoReal = pinnedRepo;
    if (args.repo) {
      const candidate = safeRealpath(String(args.repo));
      if (pinnedRepo && candidate !== pinnedRepo) throw new Error(`terminal MCP is scoped to repo ${pinnedRepo}`);
      repoReal = candidate;
    } else if (!repoReal && hintedSession?.repo) {
      repoReal = safeRealpath(hintedSession.repo);
    }
    if (!repoReal) {
      throw new Error("repo is required (pass repo path or session_id from terminal_status)");
    }

    let company = pinnedCompany;
    if (args.company) {
      const candidate = String(args.company).trim();
      if (pinnedCompany && candidate !== pinnedCompany) throw new Error(`terminal MCP is scoped to company ${pinnedCompany}`);
      company = candidate;
    } else if (!company) {
      company = inferCompanyFromRepo(repoReal, home) || hintedSession?.company || null;
    }
    if (!company) {
      throw new Error(`could not resolve company for repo ${repoReal}; pass company explicitly`);
    }

    const policy = loadStaffPolicy(home, company, role);
    const denied = policy?.shell?.deny?.find((rule) => command === rule || command.startsWith(`${rule} `));
    if (denied) {
      auditDispatch(home, { company, repo: repoReal, owner_role: role, issue_key: issueKey, stage, correlation_id: correlationId, status: "denied", reason: `command denied by policy: ${denied}` });
      throw new Error(`command denied by staff policy: ${denied} (correlation ${correlationId})`);
    }

    const now = Date.now();
    const candidates = records
      .filter((s) => {
        if (reqSessionId && s.session_id !== reqSessionId) return false;
        return (
          s.status === "connected" &&
          (s.transport ?? "pty") === "pty" &&
          s.company === company &&
          safeRealpath(s.repo) === repoReal &&
          safeRealpath(s.cwd) === repoReal &&
          s.socket &&
          s.token &&
          existsSync(s.socket) &&
          millis(s.heartbeat_at) > 0 &&
          now - millis(s.heartbeat_at) < 90_000
        );
      })
      .sort((a, b) => millis(b.heartbeat_at) - millis(a.heartbeat_at));

    if (!candidates.length) {
      const diag = records
        .filter((s) => s.company === company && safeRealpath(s.repo) === repoReal)
        .map((s) => `${s.session_id}: status=${s.status ?? "?"}, socket=${s.socket && existsSync(s.socket) ? "present" : "missing"}, heartbeat_age_sec=${Math.max(0, Math.round((now - millis(s.heartbeat_at)) / 1000))}`)
        .join("; ") || "no session records for this company/repo";
      const reason = `no live authenticated terminal for company=${company} repo=${repoReal}; ${diag}. Register one in that repo with: holding terminal register`;
      auditDispatch(home, { company, repo: repoReal, owner_role: role, issue_key: issueKey, stage, correlation_id: correlationId, status: "blocked", reason });
      throw new Error(`${reason} (correlation ${correlationId})`);
    }

    const isAsync = args.async === true;
    const callback = args.callback && typeof args.callback === "object" ? args.callback : null;
    const attempts = [];
    for (const session of candidates) {
      const result = await dispatchToSocket(session, command, repoReal, timeoutMs, { isAsync, callback });
      if (result.ok) {
        auditDispatch(home, {
          company,
          repo: repoReal,
          owner_role: role,
          issue_key: issueKey,
          stage,
          correlation_id: correlationId,
          session_id: session.session_id,
          job_id: result.job_id ?? null,
          status: result.status,
          exit_code: result.exit_code,
          transcript_sha256: result.transcript_sha256,
        });
        return {
          ...result,
          company,
          repo: repoReal,
          owner_role: role,
          issue_key: issueKey,
          stage,
          correlation_id: correlationId,
        };
      }
      attempts.push(`${session.session_id}: ${result.reason}`);
      auditDispatch(home, {
        company,
        repo: repoReal,
        owner_role: role,
        issue_key: issueKey,
        stage,
        correlation_id: correlationId,
        session_id: session.session_id,
        job_id: result.job_id ?? result.active_job ?? null,
        status: "blocked",
        reason: result.reason,
      });
      if (!result.retryable) {
        throw new Error(`${result.reason}${result.active_job ? ` (active job ${result.active_job})` : ""} (correlation ${correlationId})`);
      }
    }
    throw new Error(`all ${attempts.length} eligible terminal session(s) failed: ${attempts.join("; ")} (correlation ${correlationId})`);
  }

  function handleJobStatus(args = {}) {
    const jobsDir = join(home, ".config/agents-holding/terminal-sessions/jobs");
    const jobId = args.job_id ? String(args.job_id).trim() : null;
    if (jobId) {
      const file = join(jobsDir, `${jobId}.json`);
      if (!existsSync(file)) throw new Error(`terminal job not found: ${jobId}`);
      return JSON.parse(readFileSync(file, "utf8"));
    }
    if (!existsSync(jobsDir)) return { jobs: [] };
    const list = readdirSync(jobsDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try { return JSON.parse(readFileSync(join(jobsDir, f), "utf8")); } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => (b.started_at ?? 0) - (a.started_at ?? 0))
      .slice(0, 10);
    return { jobs: list };
  }

  async function handleMessage(msg) {
    const id = msg?.id;
    const method = msg?.method;
    const params = msg?.params ?? {};
    if (id === undefined || id === null) return null;
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: String(params.protocolVersion ?? "2025-06-18"),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "agents-holding-terminal", version: VERSION },
          instructions:
            "Use terminal_status to discover live user-registered PTY terminals (`holding terminal register`), and dispatch_terminal to run shell/build/test commands directly in the company's registered PTY terminal.",
        },
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "tools/call") {
      try {
        const name = String(params.name ?? "");
        const args = params.arguments ?? {};
        let data;
        if (name === "terminal_status") data = await handleTerminalStatus(args);
        else if (name === "dispatch_terminal") data = await handleDispatchTerminal(args);
        else if (name === "terminal_job_status") data = handleJobStatus(args);
        else return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } };
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], isError: false },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: String(err?.message ?? err) }], isError: true },
        };
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  async function handleLine(line) {
    const trimmed = String(line ?? "").trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
      return;
    }
    const resp = await handleMessage(msg);
    if (resp) write(JSON.stringify(resp) + "\n");
  }

  return { handleMessage, handleLine };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const srv = createTerminalServer();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();
  rl.on("line", (line) => {
    queue = queue.then(() => srv.handleLine(line)).catch((err) => {
      process.stderr.write(`[agents-holding-terminal] ${err?.message ?? err}\n`);
    });
  });
  rl.on("close", () => {
    queue.finally(() => process.exit(0));
  });
}
