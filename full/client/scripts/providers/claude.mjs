// Built-in adapter: Claude Code (`claude -p`). See docs/PROVIDERS.md.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { claudeArgs, parseClaude } from "../agents.mjs";
/** The registered-PTY MCP server, pinned to this run's company, role, and repo. User MCP servers stay out (--strict-mcp-config). */
export function claudeMcpServers(o) {
  const terminal = o.kind === "code" || /^(tech-lead|qc-lead)$/.test(o.role ?? "") || /-qc$/.test(o.role ?? "");
  if (!terminal || !o.company || !o.cwd) return {};
  return { "agents-holding-terminal": { command: process.execPath, args: [fileURLToPath(new URL("../terminal-mcp.mjs", import.meta.url))],
    env: { AH_COMPANY: o.company, AH_STAFF: o.role ?? "staff", AH_WORKSPACE_ROOT: o.cwd } } };
}
export default {
  id: "claude", displayName: "Claude Code", supportsEffort: true, defaults: { text: "haiku", code: null },
  healthCheck({ bin = "claude" } = {}) { try { return { ok: true, detail: execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 10000 }).trim() }; } catch { return { ok: false, detail: `${bin} not runnable` }; } },
  async run(o, ctx) {
    const args = claudeArgs({ model: o.model, effort: o.effort, text: o.text && o.kind !== "tech", prompt: o.prompt, schema: o.schema, system: o.system, context: o.context,
      codeTools: o.kind === "tech" ? "Bash,Read,Write,Grep,Glob" : undefined, maxTurns: o.kind === "tech" ? 4 : undefined, mcpServers: claudeMcpServers(o), files: o.files });
    const exitCode = await ctx.spawn(args, { bin: o.bin, env: { ...process.env } });
    const p = parseClaude(ctx.stdout(), o.model); return { result: p.result, usage: p.usage, error: p.error, exitCode };
  },
};
