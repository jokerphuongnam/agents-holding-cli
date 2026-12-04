import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path"; import { tmpdir } from "node:os";
import { jiraAttach, parseFigma, figmaExport, mdToStorage, confluencePage, permit } from "./attach.mjs";
const d = mkdtempSync(join(tmpdir(), "att-")), png = join(d, "s.png"), md = join(d, "p.md"); writeFileSync(png, "PNG"); writeFileSync(md, "# T\n- a\n- **b**\n![x](s.png)");
const A = { site: "https://x.atlassian.net", jira: "https://x.atlassian.net/rest/api/3", wiki: "https://x.atlassian.net/wiki/rest/api", auth: () => "Basic SECRET" }; let n = 0; const T = async (name, f) => { await f(); n++; console.log("  ok  ", name); };
await T("jira attach: POST attachments with no-check header", async () => { let seen; const r = await jiraAttach("NAIL-1", [png], { A, fetchFn: async (u, o) => { seen = [u, o]; return { ok: true, status: 200, json: async () => [{ filename: "s.png" }] }; } });
  assert.equal(seen[0], "https://x.atlassian.net/rest/api/3/issue/NAIL-1/attachments"); assert.equal(seen[1].headers["X-Atlassian-Token"], "no-check"); assert.match(r, /s\.png/); assert.doesNotMatch(r, /SECRET/); });
await T("jira attach: bad key / missing file refused", async () => { await assert.rejects(jiraAttach("nail", [png], { A })); await assert.rejects(jiraAttach("NAIL-1", [join(d, "nope.png")], { A, fetchFn: async () => ({ ok: true }) }), /not found/); });
await T("jira attach --dry: no request", async () => assert.match(await jiraAttach("NAIL-1", [png], { A, dry: true, fetchFn: () => { throw new Error("called"); } }), /DRY/));
await T("figma url parsing", async () => assert.deepEqual(parseFigma("https://www.figma.com/design/AbC123/X?node-id=12-34&t=1"), { file: "AbC123", node: "12:34" }));
await T("figma export without token: clear message", async () => assert.rejects(figmaExport("https://www.figma.com/design/A/X?node-id=1-2", null, { token: null }), /figma connect/));
await T("figma export writes PNG", async () => { const out = join(d, "f.png"); await figmaExport("https://www.figma.com/design/A/X?node-id=1-2", out, { token: "t", fetchFn: async (u) => u.includes("/v1/images") ? { ok: true, status: 200, json: async () => ({ images: { "1:2": "https://img" } }) } : { ok: true, arrayBuffer: async () => new TextEncoder().encode("IMG").buffer } }); });
await T("markdown -> storage", async () => { const s = mdToStorage("# T\n- a\n- **b**\n![x](s.png)"); assert.match(s, /<h1>T<\/h1><ul><li>a<\/li><li><strong>b<\/strong><\/li><\/ul>/); assert.match(s, /ri:filename="s.png"/); });
await T("confluence create + attach", async () => { const calls = []; const r = await confluencePage("create", "NAIL", "Spec", md, [png], { A, fetchFn: async (u, o = {}) => { calls.push([o.method ?? "GET", u]);
  if (!o.method) return { ok: true, status: 200, json: async () => ({ results: [] }) }; return { ok: true, status: 200, json: async () => ({ id: "9", _links: { webui: "/x/9" } }) }; } });
  assert.deepEqual(calls.map((c) => c[0]), ["GET", "POST", "PUT"]); assert.match(r, /created/); });
await T("confluence update of a missing page refused", async () => assert.rejects(confluencePage("update", "NAIL", "Nope", md, [], { A, fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ results: [] }) }) }), /not found/));
await T("confluence get tries every stored account and succeeds on the first match", async () => {
  const home = mkdtempSync(join(tmpdir(), "ah-conf-pool-"));
  const fakeBin = join(home, "bin"); const fs = await import("node:fs/promises"); await fs.mkdir(fakeBin);
  const kc = join(fakeBin, "security"); await fs.writeFile(kc, `#!/bin/sh\nif [ "$1" = find-generic-password ]; then case "$3" in agents-holding-oauth-atlassian-pool) printf '%s\n' "$AH_TEST_POOL";; agents-holding-oauth-atlassian-active) printf '%s\n' "$AH_TEST_ACTIVE";; *) exit 44;; esac; else exit 0; fi\n`); await fs.chmod(kc, 0o755);
  const oldHome = process.env.HOME, oldPath = process.env.PATH; const pool = [{ account_label: "wrong", account_id: "id-wrong", account: "wrong", cloud_id: "c1", site: "https://one.atlassian.net", resources: [{ id: "c1", url: "https://one.atlassian.net" }], access_token: "secret-1" }, { account_label: "right", account_id: "id-right", account: "right", cloud_id: "c2", site: "https://two.atlassian.net", resources: [{ id: "c2", url: "https://two.atlassian.net" }], access_token: "secret-2" }];
  process.env.HOME = home; process.env.PATH = `${fakeBin}:${oldPath}`; process.env.AH_TEST_POOL = JSON.stringify(pool); process.env.AH_TEST_ACTIVE = "id-wrong"; const testA = { site: pool[0].site, wiki: "https://api.atlassian.com/ex/confluence/c1/wiki/rest/api", cloud_id: "c1", account: "wrong", auth: () => "Bearer secret-1" };
  try { const calls = []; const r = await confluencePage("get", "NAIL", "Spec", null, [], { A: testA, fetchFn: async (u) => { calls.push(u); if (u.includes("ex/confluence/c1")) return { ok: false, status: 401, json: async () => ({ message: "Unauthorized; scope does not match" }) }; if (u.includes("ex/confluence/c2") && !u.includes("/content/9")) return { ok: true, status: 200, json: async () => ({ results: [{ id: "9", title: "Spec", body: { storage: { value: "<p>OK</p>" } } }] }) }; if (u.includes("/content/9")) return { ok: true, status: 200, json: async () => ({ id: "9", title: "Spec", _links: { webui: "/x/9" }, body: { storage: { value: "<p>OK</p>" } } }) }; throw new Error("unexpected URL " + u); } }); assert.match(r, /<p>OK<\/p>/); assert.equal(calls.length, 3); assert.match(calls[0], /c1/); assert.match(calls[1], /c2/); assert.match(calls[2], /content\/9/); }
  finally { process.env.HOME = oldHome; process.env.PATH = oldPath; delete process.env.AH_TEST_POOL; delete process.env.AH_TEST_ACTIVE; }
});
await T("confluence account failures summarize one shared reason", async () => {
  const home = mkdtempSync(join(tmpdir(), "ah-conf-pool-same-")); const fakeBin = join(home, "bin"); const fs = await import("node:fs/promises"); await fs.mkdir(fakeBin);
  const kc = join(fakeBin, "security"); await fs.writeFile(kc, `#!/bin/sh\nif [ "$1" = find-generic-password ]; then case "$3" in agents-holding-oauth-atlassian-pool) printf '%s\\n' "$AH_TEST_POOL";; *) exit 44;; esac; else exit 0; fi\n`); await fs.chmod(kc, 0o755);
  const oldHome = process.env.HOME, oldPath = process.env.PATH; const pool = [{ account_label: "one", account_id: "one", cloud_id: "c1", site: "https://one.atlassian.net", resources: [{ id: "c1", url: "https://one.atlassian.net" }], access_token: "same-1" }, { account_label: "two", account_id: "two", cloud_id: "c2", site: "https://two.atlassian.net", resources: [{ id: "c2", url: "https://two.atlassian.net" }], access_token: "same-2" }];
  process.env.HOME = home; process.env.PATH = `${fakeBin}:${oldPath}`; process.env.AH_TEST_POOL = JSON.stringify(pool);
  const testA = { site: pool[0].site, wiki: "https://api.atlassian.com/ex/confluence/c1/wiki/rest/api", cloud_id: "c1", account: "one", auth: () => "Bearer same-1" };
  try { await assert.rejects(confluencePage("get", "NAIL", "Spec", null, [], { A: testA, fetchFn: async () => ({ ok: false, status: 401, json: async () => ({ message: "Unauthorized; scope does not match" }) }) }), (e) => { assert.match(e.message, /Unauthorized; scope does not match/); assert.doesNotMatch(e.message, /one:|two:/); return true; }); }
  finally { process.env.HOME = oldHome; process.env.PATH = oldPath; delete process.env.AH_TEST_POOL; }
});
await T("permission denied stops the action", async () => assert.rejects(permit("jira_attach", { company: "c", staff: "dev", mcp: async () => ({ data: { ok: false, message: "DENIED" } }) }), /DENIED/));
await T("owner (no staff) allowed without a server call", async () => assert.equal(await permit("jira_attach", { company: "c", mcp: () => { throw new Error("x"); } }), true));
console.log(`attach_test: ${n} passed, 0 failed`);
