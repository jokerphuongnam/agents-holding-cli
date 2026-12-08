// Offline tests for Gemini CLI & Antigravity (agy) providers, MCP stdio bridge,
// and automatic client sync (used by `holding update`).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as A from "./agents.mjs";
import * as P from "./providers/index.mjs";
import * as C from "./providers/command.mjs";
import { PRESETS, isHeadless } from "./presets.mjs";
import { createBridge } from "./mcp-stdio-bridge.mjs";
import { syncAgentClients, SKILL_MARKER } from "./sync-agent-clients.mjs";
import { createTerminalServer } from "./terminal-mcp.mjs";

const tmp = mkdtempSync(join(tmpdir(), "ah-gem-agy-"));
try {
  // 1. Built-in registry & alias resolution
  assert.ok(A.AGENTS.includes("gemini"), "AGENTS includes gemini");
  assert.ok(A.AGENTS.includes("antigravity"), "AGENTS includes antigravity");
  assert.ok(P.BUILTINS.gemini, "BUILTINS includes gemini");
  assert.ok(P.BUILTINS.antigravity, "BUILTINS includes antigravity");

  const rGem = A.resolveAgent({ env: { HOME: tmp, AH_AGENT: "gemini" }, cfg: {}, text: true, global: {} });
  assert.equal(rGem.agent, "gemini");
  assert.equal(rGem.model, "gemini-2.5-flash");
  assert.equal(rGem.bin, "gemini");

  const rGemCode = A.resolveAgent({ env: { HOME: tmp, AH_AGENT: "gemini" }, cfg: {}, text: false, global: {} });
  assert.equal(rGemCode.model, "gemini-2.5-pro");

  const rAgy = A.resolveAgent({ env: { HOME: tmp, AH_AGENT: "agy" }, cfg: {}, text: false, global: {} });
  assert.equal(rAgy.agent, "antigravity");
  assert.equal(rAgy.bin, "agy");

  assert.equal((await P.getProvider("agy", tmp, {})).id, "antigravity");

  // 2. Provider run contracts (mock spawn, no network or real binaries)
  const logDir = join(tmp, "logs");
  mkdirSync(logDir, { recursive: true });
  let spawned = null;
  const gemProv = await P.getProvider("gemini", tmp, {});
  const gemRes = await gemProv.run(
    { prompt: "Fix bug", system: "Be concise", context: "Role: dev", schema: { type: "object" }, kind: "code", text: false, model: "gemini-2.5-pro", sid: "g1", bin: "gemini" },
    {
      logDir,
      async spawn(args, opts) { spawned = { args, opts }; return 0; },
      stdout: () => JSON.stringify({
        response: '{"status":"done","summary":"fixed"}',
        stats: { models: { "gemini-2.5-pro": { tokens: { prompt: 120, candidates: 45, cached: 10 }, api: { totalRequests: 2 } } } },
      }),
    }
  );
  assert.equal(gemRes.exitCode, 0);
  assert.equal(gemRes.result.status, "done");
  assert.equal(gemRes.usage.input, 120);
  assert.equal(gemRes.usage.output, 45);
  assert.equal(gemRes.usage.cached, 10);
  assert.ok(spawned.args.includes("--approval-mode") && spawned.args.includes("yolo"), "gemini code mode passes yolo");
  assert.ok(spawned.opts.env.GEMINI_SYSTEM_MD && existsSync(spawned.opts.env.GEMINI_SYSTEM_MD), "gemini sets GEMINI_SYSTEM_MD");
  assert.ok(readFileSync(spawned.opts.env.GEMINI_SYSTEM_MD, "utf8").includes("Role: dev"));

  const agyProv = await P.getProvider("antigravity", tmp, {});
  const agyRes = await agyProv.run(
    { prompt: "Implement feature", system: "Sys", context: "Role: fe", schema: { type: "object" }, kind: "code", text: false, model: "gemini-2.5-pro", sid: "a1", bin: "antigravity" },
    {
      logDir,
      async spawn(args, opts) { spawned = { args, opts }; return 0; },
      stdout: () => '{"type":"progress"}\n{"response":"{\\"status\\":\\"done\\",\\"summary\\":\\"shipped\\"}","usage":{"input_tokens":80,"output_tokens":30}}',
    }
  );
  assert.equal(agyRes.exitCode, 0);
  assert.equal(agyRes.result.summary, "shipped");
  assert.equal(agyRes.usage.input, 80);
  assert.equal(agyRes.usage.output, 30);
  assert.equal(spawned.opts.bin, "agy", "antigravity defaults bin to agy");
  assert.ok(spawned.args.includes("--dangerously-skip-permissions"), "antigravity code mode passes permission bypass");

  // 3. Fixed-command provider rendering & parsing
  assert.equal(C.kindOf('gemini -p "{prompt}"'), "gemini");
  assert.equal(C.kindOf('agy -p "{prompt}"'), "antigravity");
  const rg = C.render('gemini -p "{prompt}" --output-format json', { prompt: "Task", context: "CTX", dir: tmp, b: { model: "gemini-2.5-pro" } });
  assert.equal(rg.contextVia, "env GEMINI_SYSTEM_MD");
  assert.ok(rg.env.GEMINI_SYSTEM_MD && readFileSync(rg.env.GEMINI_SYSTEM_MD, "utf8") === "CTX");
  assert.ok(rg.args.includes("--model") && rg.args.includes("gemini-2.5-pro"));
  const ra = C.render('agy -p "{prompt}" --output-format json', { prompt: "Task", context: "CTX", dir: tmp, b: { model: "gemini-pro" } });
  assert.equal(ra.kind, "antigravity");
  assert.ok(ra.args.includes("--model") && ra.args.includes("gemini-pro"));
  assert.equal(C.parseOut("gemini", '{"response":"{\\"ok\\":true}"}').result.ok, true);
  assert.equal(C.parseOut("antigravity", '{"result":{"ok":true}}').result.ok, true);

  // 4. Presets
  for (const id of ["gemini", "antigravity"]) {
    const p = PRESETS.find((x) => x.id === id);
    assert.ok(p, `preset ${id} exists`);
    assert.ok(isHeadless(p), `preset ${id} is headless`);
  }

  // 5. MCP stdio <-> Streamable HTTP bridge (mock HTTP + SSE server)
  const seen = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body);
      seen.push({ auth: req.headers.authorization, dev: req.headers["x-ah-device"], sid: req.headers["mcp-session-id"], method: msg.method });
      if (msg.method === "initialize") {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("MCP-Session-Id", "sess-123");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock" } } }));
        return;
      }
      res.setHeader("Content-Type", "text/event-stream");
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } })}\n\n`);
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}/mcp`;
  const replies = [];
  const bridge = createBridge({
    env: { AH_MCP_URL: url, AGENTS_HOLDING_KEY: "ah_test_secret", AGENTS_HOLDING_DEVICE: "mac-dev1", AH_SKIP_KEYCHAIN: "1" },
    write: (s) => replies.push(JSON.parse(s.trim())),
  });
  await bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
  await bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ceo" } }));
  srv.close();
  assert.equal(replies.length, 2);
  assert.equal(replies[0].result.serverInfo.name, "mock");
  assert.equal(replies[1].result.ok, true);
  assert.equal(seen[0].auth, "Bearer ah_test_secret");
  assert.equal(seen[0].dev, "mac-dev1");
  assert.equal(seen[1].sid, "sess-123", "MCP-Session-Id propagated");

  // Missing key returns clean JSON-RPC error
  const errReplies = [];
  const noKeyBridge = createBridge({
    env: { AH_MCP_URL: url, AH_SKIP_KEYCHAIN: "1" },
    write: (s) => errReplies.push(JSON.parse(s.trim())),
  });
  await noKeyBridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "initialize" }));
  assert.equal(errReplies[0].error.code, -32001);

  // 6. sync-agent-clients (automatic setup on `holding update`)
  const fakeHome = join(tmp, "home");
  mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
  mkdirSync(join(fakeHome, ".gemini", "antigravity"), { recursive: true });
  writeFileSync(join(fakeHome, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { existing: { url: "https://example.com" } } }, null, 2));
  writeFileSync(join(fakeHome, ".gemini", "settings.json"), JSON.stringify({ theme: "dark", mcpServers: { keep: { command: "echo" } } }, null, 2));

  const sync1 = syncAgentClients({ home: fakeHome, env: { PATH: "" }, scriptsDir: join(tmp, "scripts"), nodeBin: "/usr/local/bin/node", checkApps: false });
  assert.equal(sync1.detected.antigravity, true);
  assert.equal(sync1.detected.gemini, true);

  const agyCfg = JSON.parse(readFileSync(join(fakeHome, ".gemini", "config", "mcp_config.json"), "utf8"));
  assert.ok(agyCfg.mcpServers.existing, "preserves existing Antigravity MCP server");
  assert.equal(agyCfg.mcpServers["agents-holding"].command, "/usr/local/bin/node");
  assert.equal(agyCfg.mcpServers["agents-holding"].args[0], join(tmp, "scripts", "mcp-stdio-bridge.mjs"));
  assert.equal(agyCfg.mcpServers["agents-holding-terminal"].args[0], join(tmp, "scripts", "terminal-mcp.mjs"));
  assert.ok(!JSON.stringify(agyCfg).includes("ah_live_") && !JSON.stringify(agyCfg).includes("Bearer"), "never writes secrets to mcp_config.json");

  const agyAlt = JSON.parse(readFileSync(join(fakeHome, ".gemini", "antigravity", "mcp_config.json"), "utf8"));
  assert.equal(agyAlt.mcpServers["agents-holding"].args[0], join(tmp, "scripts", "mcp-stdio-bridge.mjs"));
  assert.equal(agyAlt.mcpServers["agents-holding-terminal"].args[0], join(tmp, "scripts", "terminal-mcp.mjs"));

  const gemCfg = JSON.parse(readFileSync(join(fakeHome, ".gemini", "settings.json"), "utf8"));
  assert.equal(gemCfg.theme, "dark", "preserves existing Gemini settings");
  assert.ok(gemCfg.mcpServers.keep, "preserves existing Gemini MCP server");
  assert.equal(gemCfg.mcpServers["agents-holding"].args[0], join(tmp, "scripts", "mcp-stdio-bridge.mjs"));
  assert.equal(gemCfg.mcpServers["agents-holding-terminal"].args[0], join(tmp, "scripts", "terminal-mcp.mjs"));

  for (const p of [
    join(fakeHome, ".gemini", "config", "skills", "agents-holding-ceo", "SKILL.md"),
    join(fakeHome, ".gemini", "skills", "agents-holding-ceo", "SKILL.md"),
    join(fakeHome, ".agents", "skills", "agents-holding-ceo", "SKILL.md"),
  ]) {
    assert.ok(existsSync(p), `CEO skill written: ${p}`);
    assert.ok(readFileSync(p, "utf8").includes(SKILL_MARKER));
  }

  // Idempotent second run
  const sync2 = syncAgentClients({ home: fakeHome, env: { PATH: "" }, scriptsDir: join(tmp, "scripts"), nodeBin: "/usr/local/bin/node", checkApps: false });
  assert.ok(sync2.results.antigravity.every((r) => r.alreadyCurrent));
  assert.ok(sync2.results.gemini.every((r) => r.alreadyCurrent));
  assert.ok(sync2.results.skills.every((r) => r.alreadyCurrent));

  // 7. terminal-mcp.mjs: live registered PTY discovery, dispatch, scoping, and policy deny
  const fakeRepo = join(tmp, "repo");
  mkdirSync(join(fakeRepo, ".agents"), { recursive: true });
  writeFileSync(join(fakeRepo, ".agents", "company.json"), JSON.stringify({ company: "acme" }));
  const repoReal = realpathSync(fakeRepo);
  const sessDir = join(fakeHome, ".config", "agents-holding", "terminal-sessions");
  mkdirSync(sessDir, { recursive: true });
  const sockPath = join(tmp, "pty.sock");
  const ptySrv = createNetServer((conn) => {
    let buf = "";
    conn.on("data", (d) => {
      buf += d.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (req.token !== "tok-secret") { conn.end(JSON.stringify({ ok: false, error: "bad token" }) + "\n"); return; }
        if (req.op === "status") {
          conn.end(JSON.stringify({ session_id: "term-abc", status: "connected", heartbeat_at: new Date().toISOString() }) + "\n");
        } else if (req.op === "dispatch") {
          conn.write("hello from pty\n");
          conn.end(JSON.stringify({
            event: "completion",
            session_id: "term-abc",
            job_id: "job-1",
            command: req.command,
            repo: repoReal,
            cwd: repoReal,
            exit_code: 0,
            transcript_sha256: "deadbeef",
          }) + "\n");
        }
      }
    });
  });
  await new Promise((r) => ptySrv.listen(sockPath, r));
  writeFileSync(join(sessDir, "pty-test.json"), JSON.stringify({
    session_id: "term-abc",
    status: "connected",
    transport: "pty",
    company: "acme",
    repo: repoReal,
    cwd: repoReal,
    socket: sockPath,
    token: "tok-secret",
    heartbeat_at: new Date().toISOString(),
  }));

  const termSrv = createTerminalServer({ home: fakeHome, env: {} });
  const initResp = await termSrv.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(initResp.result.serverInfo.name, "agents-holding-terminal");

  const statusResp = await termSrv.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "terminal_status", arguments: { company: "acme" } } });
  const statusData = JSON.parse(statusResp.result.content[0].text);
  assert.equal(statusData.live_count, 1);
  assert.equal(statusData.sessions[0].session_id, "term-abc");
  assert.ok(!statusResp.result.content[0].text.includes("tok-secret"), "terminal_status never exposes PTY token");

  const dispResp = await termSrv.handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dispatch_terminal", arguments: { repo: fakeRepo, command: "echo hi" } } });
  assert.equal(dispResp.result.isError, false);
  const dispData = JSON.parse(dispResp.result.content[0].text);
  assert.equal(dispData.ok, true);
  assert.equal(dispData.exit_code, 0);
  assert.equal(dispData.job_id, "job-1");
  assert.ok(dispData.output.includes("hello from pty"));

  // Strict scoping: wrong company fails cleanly without falling back to acme's PTY
  const wrongCo = await termSrv.handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "dispatch_terminal", arguments: { company: "other", repo: fakeRepo, command: "echo hi" } } });
  assert.equal(wrongCo.result.isError, true);
  assert.ok(wrongCo.result.content[0].text.includes("no live authenticated terminal"));

  // Pinned scope blocks widening
  const pinnedSrv = createTerminalServer({ home: fakeHome, env: { AH_COMPANY: "acme", AH_WORKSPACE_ROOT: fakeRepo, AH_STAFF: "dev" } });
  const widened = await pinnedSrv.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "dispatch_terminal", arguments: { company: "other", command: "echo hi" } } });
  assert.equal(widened.result.isError, true);
  assert.ok(widened.result.content[0].text.includes("scoped to company acme"));

  // Policy shell deny blocks command
  const polDir = join(fakeHome, ".config", "agents-holding", "state", "acme");
  mkdirSync(polDir, { recursive: true });
  writeFileSync(join(polDir, "policy.json"), JSON.stringify({ company: { shell: { deny: ["rm -rf"] } }, staff: {} }));
  const deniedResp = await termSrv.handleMessage({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "dispatch_terminal", arguments: { repo: fakeRepo, command: "rm -rf /tmp/x" } } });
  assert.equal(deniedResp.result.isError, true);
  assert.ok(deniedResp.result.content[0].text.includes("command denied by staff policy"));

  ptySrv.close();

  console.log("PASS gemini_antigravity_test: all assertions passed");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
