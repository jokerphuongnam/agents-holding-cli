// Built-in adapter: Codex CLI (`codex exec --json`, lean CODEX_HOME). The
// parent session delegates to the provider's native subagent workflow.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { codexArgs, leanCodexHome, parseCodex } from "../agents.mjs";
export function strictCodexSchema(schema) {
  if (Array.isArray(schema)) return schema.map(strictCodexSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = Object.fromEntries(Object.entries(schema).filter(([k]) => !["required", "additionalProperties"].includes(k)).map(([k, v]) => [k, strictCodexSchema(v)]));
  if (out.type === "object" || out.properties) {
    out.additionalProperties = false;
    out.required = Object.keys(out.properties ?? {});
  }
  return out;
}
export default {
  id: "codex", displayName: "Codex CLI", supportsEffort: true, defaults: { text: null, code: null, textEffort: "low" },
  healthCheck({ bin = "codex" } = {}) { try { return { ok: true, detail: execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 10000 }).trim() }; } catch { return { ok: false, detail: `${bin} not runnable` }; } },
  async run(o, ctx) {
    const schemaFile = join(ctx.logDir, `schema-${o.sid}.json`);
    // Codex/OpenAI strict JSON Schema requires every property at every object
    // level to be listed in `required`; repair nested schemas too, not only root.
    writeFileSync(schemaFile, JSON.stringify(strictCodexSchema(o.schema)));
    const args = codexArgs({ model: o.model, effort: o.effort, text: o.text, prompt: o.prompt, schemaFile, system: o.system, context: o.context, files: o.files });
    const exitCode = await ctx.spawn(args, { bin: o.bin, env: { ...process.env, CODEX_HOME: leanCodexHome(homedir()) } });
    const p = parseCodex(ctx.stdout(), o.model); return { result: p.result, usage: p.usage, error: p.error, exitCode };
  },
};
