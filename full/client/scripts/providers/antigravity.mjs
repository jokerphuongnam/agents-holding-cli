// Built-in adapter: Antigravity CLI (`agy -p --output-format json`). See docs/PROVIDERS.md.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { antigravityArgs, parseAntigravity } from "../agents.mjs";

export default {
  id: "antigravity",
  displayName: "Antigravity CLI (agy)",
  supportsEffort: false,
  defaults: { text: null, code: null },
  healthCheck({ bin = "agy" } = {}) {
    const resolved = bin === "antigravity" ? "agy" : bin;
    try {
      return {
        ok: true,
        detail: execFileSync(resolved, ["--version"], { encoding: "utf8", timeout: 10000 }).trim().split("\n")[0],
      };
    } catch {
      return { ok: false, detail: `${resolved} not runnable` };
    }
  },
  async run(o, ctx) {
    const sysParts = [
      o.system,
      o.context,
      o.schema ? `Reply ONLY with valid JSON matching this schema:\n${JSON.stringify(o.schema)}` : "",
    ].filter(Boolean);
    const env = { ...process.env };
    if (o.company) env.AH_COMPANY = o.company;
    if (o.role) env.AH_STAFF = o.role;
    if (o.cwd) env.AH_WORKSPACE_ROOT = o.cwd;
    if (o.kind === "code" || /^(tech-lead|qc-lead)$/.test(o.role ?? "") || /-qc$/.test(o.role ?? "")) {
      env.AH_TERMINAL_ACCESS = "1";
    }
    if (sysParts.length && ctx?.logDir) {
      const ctxFile = join(ctx.logDir, `antigravity-context-${o.sid ?? Date.now()}.md`);
      writeFileSync(ctxFile, sysParts.join("\n\n") + "\n", { mode: 0o600 });
      env.AH_CONTEXT_FILE = ctxFile;
    }
    const args = antigravityArgs({
      model: o.model,
      text: o.text && o.kind !== "tech",
      prompt: o.prompt,
      system: sysParts.join("\n\n"),
    });
    const bin = !o.bin || o.bin === "antigravity" ? "agy" : o.bin;
    const exitCode = await ctx.spawn(args, { bin, env });
    const p = parseAntigravity(ctx.stdout(), o.model);
    return { result: p.result, usage: p.usage, error: p.error, exitCode };
  },
};
