import assert from "node:assert/strict";
import { gitHost, prSteps } from "./lean.mjs";

const calls = [];
const openPr = { url: "https://github.com/example/repo/pull/42", state: "OPEN", baseRefName: "main", headRefName: "feature/ABC-1" };
const makeExec = ({ initial = openPr, create = null, merged = false } = {}) => (cmd, args) => {
  calls.push([cmd, args]);
  if (cmd === "gh" && args[0] === "auth") return "ok";
  if (cmd === "git" && args[0] === "remote") return "origin-url";
  if (cmd === "git" && args[0] === "push") return "pushed";
  if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
    const pr = merged ? { ...openPr, state: "MERGED", mergedAt: "2026-12-04T00:00:00Z" } : initial;
    if (!pr) throw new Error("no pull requests found");
    return JSON.stringify(pr);
  }
  if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
    if (create instanceof Error) throw create;
    return create ?? "https://github.com/example/repo/pull/43";
  }
  if (cmd === "gh" && args[0] === "pr" && args[1] === "merge") return "merged";
  throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
};

const options = { open: true, merge: true, autoPr: false, branch: "feature/ABC-1", mergeBase: "main", title: "ABC-1", body: "Jira: ABC-1" };
let result = gitHost(".", options, makeExec());
assert.equal(result.url, openPr.url, "reuse existing PR");
assert.equal(result.merged, true);
assert.ok(calls.some(([cmd, args]) => cmd === "gh" && args[1] === "merge" && args.includes("--squash")), "merge existing PR with squash");
assert.equal(calls.some(([cmd, args]) => cmd === "gh" && args[1] === "create"), false, "do not duplicate an existing PR");

calls.length = 0;
result = gitHost(".", { ...options, open: false }, makeExec({ initial: null }));
assert.equal(result.url, "https://github.com/example/repo/pull/43", "create a PR when none exists");
assert.ok(calls.some(([cmd, args]) => cmd === "gh" && args[1] === "create"));
assert.ok(calls.some(([cmd, args]) => cmd === "gh" && args[1] === "merge" && args.includes("--squash")));

calls.length = 0;
result = gitHost(".", options, makeExec({ merged: true }));
assert.equal(result.merged, true, "already-merged PR is idempotent");
assert.equal(calls.some(([cmd, args]) => cmd === "gh" && args[1] === "merge"), false, "do not merge twice");

assert.equal(prSteps({ on_enter: { qc: [{ action: "merge", merge_strategy: "merge" }] } }, { stages: ["qc"], moves: [] }).squash, true);
console.log("git host: existing/create/squash/idempotency pass");
