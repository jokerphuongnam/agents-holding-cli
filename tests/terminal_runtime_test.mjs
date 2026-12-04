import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ah-terminal-runtime-"));
process.env.HOME = home;
const sessionDir = join(home, ".config/agents-holding/terminal-sessions"), logs = join(sessionDir, "logs");
mkdirSync(logs, { recursive: true });
const { dispatchTerminal } = await import("../full/client/scripts/terminal-runtime.mjs");
const sid = `term-${"a".repeat(24)}`, job = `job-${"b".repeat(20)}`, command = "npm test";
const session = { session_id: sid, token: "test-token", status: "connected", company: "c", repo: "/repo", cwd: "/repo", socket: join(home, "terminal.sock") };
let dispatches = 0;
const server = createServer((socket) => {
  let pending = "";
  socket.on("data", (chunk) => {
    pending += chunk.toString();
    if (!pending.includes("\n")) return;
    dispatches++;
    const completion = JSON.stringify({ event: "completion", session_id: sid, job_id: `job-${"c".repeat(20)}`, status: "completed", command,
      repo: "/repo", cwd: "/repo", exit_code: 0, transcript_sha256: `sha256:${"d".repeat(64)}` }) + "\n";
    socket.write(completion.slice(0, 17));
    setTimeout(() => socket.end(completion.slice(17)), 10);
  });
});
await new Promise((resolve) => server.listen(session.socket, resolve));
const splitFrame = await dispatchTerminal(session, command, 1000);
assert.equal(splitFrame.status, "completed", "fragmented completion frame is reassembled");
assert.equal(splitFrame.transcript_sha256, `sha256:${"d".repeat(64)}`);
await new Promise((resolve) => server.close(resolve));

const reusedJob = `job-${"e".repeat(20)}`, activeCommand = "cd /repo && npm test";
const busyServer = createServer((socket) => socket.once("data", () => {
  dispatches++;
  socket.end(JSON.stringify({ ok: false, error: "terminal already running this command", active_job: reusedJob, active_command: activeCommand }) + "\n");
  setTimeout(() => {
    writeFileSync(join(logs, `${sid}-${reusedJob}.log`), `npm test\n24 tests passed\n__AH_DONE_abc123__:0\n`);
    writeFileSync(join(sessionDir, "sessions.json"), JSON.stringify({ [sid]: { ...session, heartbeat_at: new Date().toISOString(), active_job: null } }));
  }, 40);
}));
await new Promise((resolve) => busyServer.listen(session.socket, resolve));
writeFileSync(join(sessionDir, "sessions.json"), JSON.stringify({ [sid]: { ...session, heartbeat_at: new Date().toISOString(), active_job: { job_id: reusedJob, command: activeCommand } } }));
const before = dispatches;
const reused = await dispatchTerminal(session, command, 2000);
assert.equal(reused.status, "completed", "already-running matching terminal job is joined");
assert.equal(reused.job_id, reusedJob);
assert.match(reused.stdout, /24 tests passed/);
assert.equal(reused.reused, true);
assert.equal(dispatches, before + 1, "joining does not dispatch a duplicate command");
await new Promise((resolve) => busyServer.close(resolve));
rmSync(home, { recursive: true, force: true });
console.log("terminal_runtime_test: fragmented completion and active-job reuse pass");
