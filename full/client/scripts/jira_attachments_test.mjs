// Jira attachments reach whoever reads the task: `holding jira show`, staff runs on every provider, and listener prompts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as J from "./jira-attachments.mjs";
import * as L from "./lean.mjs";
import { claudeArgs, codexArgs } from "./agents.mjs";
import { main } from "./jira.mjs";

const home = mkdtempSync(join(tmpdir(), "ah-att-")), repo = join(home, "repo"), PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
const body = { 1: PNG, 2: Buffer.from("line one\nEXPECTED-TOTAL 42\n"), 3: PNG, 4: Buffer.from("x") };
const att = [
  { id: "1", filename: "màn hình lỗi.png", size: PNG.length, mimeType: "image/png", created: "2026-01-02" }, { id: "2", filename: "spec.txt", size: body[2].length, mimeType: "text/plain", created: "2026-01-01" },
  { id: "3", filename: "../../evil;rm -rf.png", size: PNG.length, mimeType: "image/png", created: "2026-01-03" }, { id: "4", filename: "movie.mov", size: 90 * 1048576, mimeType: "video/quicktime", created: "2026-01-04" }, { id: "5", filename: "gone.pdf", size: 9, mimeType: "application/pdf", created: "2026-01-05" }];
const desc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `Fix total ${"d".repeat(900)} DESC-END` }] }, { type: "mediaSingle", content: [{ type: "media", attrs: { id: "u", alt: "màn hình lỗi.png" } }] }] };
let token = "stale", hits = [];
const srv = createServer((q, r) => { hits.push(q.url);
  if (q.headers.authorization !== "Bearer fresh") { r.statusCode = 401; return r.end("{}"); }
  const m = /attachment\/content\/(\w+)\?redirect=false$/.exec(q.url);
  if (m) { if (!body[m[1]]) { r.statusCode = 404; return r.end(); } return r.end(body[m[1]]); }
  r.setHeader("Content-Type", "application/json"); r.end(JSON.stringify({ key: "KAN-7", fields: { summary: "Total is wrong", issuetype: { name: "Bug" }, description: desc, attachment: att, comment: { comments: [] } } }));
});
try {
  mkdirSync(join(repo, ".agents"), { recursive: true }); writeFileSync(join(repo, ".agents/company.json"), '{"company":"acme"}');
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const access = { jira: `http://127.0.0.1:${srv.address().port}/rest/api/3`, auth: () => `Bearer ${token}`, refreshAuth: async () => { token = "fresh"; } };
  const dir = join(repo, ".agents/cache/tickets/KAN-7/attachments");

  // 1. holding jira show
  let text = ""; await main(["show", "KAN-7", "--full", "--project", "KAN"], { home, cwd: join(repo), auth: access, out: (t) => (text += t) });
  assert.match(text, /DESC-END/); assert.match(text, /attachments \(5;/); assert.ok(text.includes(join(dir, "1-màn_hình_lỗi.png")), text); assert.match(text, /\[attachment: màn hình lỗi\.png\]/);
  assert.match(text, /movie\.mov: larger than 25\.0 MB/); assert.match(text, /gone\.pdf: not downloaded: Jira answered HTTP 404/);
  assert.deepEqual(readdirSync(dir).sort(), [".gitignore", "1-màn_hình_lỗi.png", "2-spec.txt", "3-evil_rm_-rf.png"].sort(), "names never leave the folder"); assert.deepEqual(readFileSync(join(dir, "1-màn_hình_lỗi.png")), PNG);
  execFileSync("git", ["init", "-q"], { cwd: repo }); assert.ok(!execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: repo, encoding: "utf8" }).includes("attachments"), "never committed by an agent");

  // 2. Listener: same client and prompts it uses; files are cached
  hits = []; const jira = L.jiraClient(access, { dry: false, log() {} }), iss = { key: "KAN-7", ...L.compactIssue(await jira.issue("KAN-7")) };
  iss.files = await jira.attachments(iss.attachment, J.attachmentDir("KAN-7", { root: repo }));
  assert.ok(!hits.some((u) => /content\/[123]\b/.test(u)), "already downloaded files are reused"); assert.match(hits[0], /attachment/);
  for (const p of [L.textPrompt(iss), L.techPlanPrompt(iss, { files: [], devRoles: [] }), L.codePrompt(iss, {}), L.qcReviewPrompt(iss, {}), L.qcDiagnosisPrompt(iss, { failures: "x" })]) { assert.match(p, /EXPECTED-TOTAL 42/); assert.ok(p.includes(join(dir, "1-màn_hình_lỗi.png"))); }

  // 3. Providers can open them, also in stages without tools
  const paths = J.pathsOf(iss.files), a = claudeArgs({ text: true, prompt: "p", files: paths }); assert.equal(a[a.indexOf("--tools") + 1], "Read");
  const none = claudeArgs({ text: true, prompt: "p" }); assert.equal(none[none.indexOf("--tools") + 1], "");
  const c = codexArgs({ text: true, prompt: "p", schemaFile: "s", files: paths }); assert.equal(c.filter((x) => x === "--image").length, 2); assert.deepEqual(c.slice(-2), ["--", "p"]);
  const gem = (await import("./providers/gemini.mjs")).default; let g; await gem.run({ text: false, kind: "code", prompt: J.attachmentBlock(iss.files), files: paths }, { logDir: home, spawn: async (x) => { g = x; return 0; }, stdout: () => '{"response":"{}"}' });
  const inc = g[g.indexOf("--include-directories") + 1]; assert.ok(existsSync(join(inc, "1-màn_hình_lỗi.png")) && g[1].includes(join(inc, "1-màn_hình_lỗi.png")) && !g[1].includes(dir));

  // 4. holding staff run: only issues of this company's boards, never a browser, a failure is reported
  const boards = [{ company: "acme", project_key: "KAN" }, { company: "other", project_key: "OTH" }], warns = [];
  const got = await J.attachmentsForTask("Fix KAN-7 (UTF-8, OTH-1)", { company: "acme", boards, root: repo, home, access, warn: (m) => warns.push(m) });
  assert.equal(J.pathsOf(got).length, 3); assert.ok(got.every((f) => f.key === "KAN-7")); assert.equal(warns.length, 2);
  hits = []; assert.deepEqual(await J.attachmentsForTask("UTF-8 OTH-1", { company: "acme", boards, root: repo, home, access }), []); assert.equal(hits.length, 0);
  assert.equal(J.attachmentBlock([]), null);
  console.log("PASS jira_attachments_test: all assertions passed");
} finally { srv.close(); rmSync(home, { recursive: true, force: true }); }
