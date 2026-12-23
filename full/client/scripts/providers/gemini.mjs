// Built-in adapter: Gemini CLI (`gemini -p --output-format json`). See docs/PROVIDERS.md.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { geminiArgs, parseGemini } from "../agents.mjs";
import { outsideCopies } from "../jira-attachments.mjs";

export default {
  id: "gemini",
  displayName: "Gemini CLI",
  supportsEffort: false,
  defaults: { text: "gemini-2.5-flash", code: "gemini-2.5-pro" },
  healthCheck({ bin = "gemini" } = {}) {
    try {
      return {
        ok: true,
        detail: execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 10000 }).trim().split("\n")[0],
      };
    } catch {
      return { ok: false, detail: `${bin} not runnable` };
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
      const sysFile = join(ctx.logDir, `gemini-system-${o.sid ?? Date.now()}.md`);
      writeFileSync(sysFile, sysParts.join("\n\n") + "\n", { mode: 0o600 });
      env.GEMINI_SYSTEM_MD = sysFile;
    }
    const att = outsideCopies(o.files, o.prompt);
    const args = geminiArgs({
      model: o.model,
      text: o.text && o.kind !== "tech",
      prompt: att.prompt,
      dirs: att.dir ? [att.dir] : [],
      system: env.GEMINI_SYSTEM_MD ? null : sysParts.join("\n\n"),
    });
    const exitCode = await ctx.spawn(args, { bin: o.bin || "gemini", env });
    const p = parseGemini(ctx.stdout(), o.model);
    return { result: p.result, usage: p.usage, error: p.error, exitCode };
  },
};
