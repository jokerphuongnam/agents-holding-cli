#!/usr/bin/env node
import * as O from "./oauth.mjs";
const cmd = process.argv[2] ?? "list";
if (cmd === "list") {
  const xs = O.accounts("atlassian");
  if (!xs.length) console.log("No Jira accounts in the local pool.");
  else for (const x of xs) console.log(`${x.active ? "*" : "-"} ${x.account}  sites=${x.resources.map((r) => r.url).join(", ") || "unknown"}`);
} else if (cmd === "status") {
  const id = process.argv[3];
  if (!id) console.log(await O.status("atlassian"));
  else { const tok = O.load("atlassian", { account: id }); console.log(tok?.access_token ? `atlassian ${id}: connected${tok.site ? ` @ ${tok.site}` : ""}` : `atlassian account not found: ${id}`); }
} else if (cmd === "logout") {
  const id = process.argv[3];
  if (!id) { console.error("usage: holding jira account logout <account-id-or-label>"); process.exit(2); }
  console.log(O.removeAccount("atlassian", id));
} else { console.error("usage: holding jira account list|status [account-id-or-label]|logout <account-id-or-label>"); process.exit(2); }
