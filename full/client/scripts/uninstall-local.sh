#!/usr/bin/env bash
# Remove the local agents-holding client (CLI + hooks + slash command files).
# Order matters: detach hooks BEFORE deleting scripts so Grok/Claude/Codex never
# hit "bash: .../ah-hook.sh: No such file or directory" (exit 127).
# Keeps MCP OAuth credentials (~/.grok/mcp_credentials.json) and Keychain license/device.
set -euo pipefail
HOME="${HOME:-$(eval echo "~$(id -un)")}"
MARK='<!-- synced by agents-holding (holding setup sync); edits are overwritten -->'

echo "[uninstall 1/4] remove UserPromptSubmit hooks (before deleting scripts)"
rm -f "$HOME/.grok/hooks/agents-holding.json"
# Claude: strip only ah-hook entries
if [ -f "$HOME/.claude/settings.json" ] && command -v node >/dev/null; then
  node -e 'const fs=require("fs"),p=process.argv[1];let j;try{j=JSON.parse(fs.readFileSync(p,"utf8"))}catch{process.exit(0)}
    if(!j.hooks||!j.hooks.UserPromptSubmit)process.exit(0);
    j.hooks.UserPromptSubmit=(j.hooks.UserPromptSubmit||[]).filter(h=>!JSON.stringify(h).includes("ah-hook"));
    if(!j.hooks.UserPromptSubmit.length)delete j.hooks.UserPromptSubmit;
    if(j.hooks&&!Object.keys(j.hooks).length)delete j.hooks;
    fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$HOME/.claude/settings.json" || true
fi
if [ -f "$HOME/.codex/hooks.json" ] && command -v node >/dev/null; then
  node -e 'const fs=require("fs"),p=process.argv[1];let j;try{j=JSON.parse(fs.readFileSync(p,"utf8"))}catch{process.exit(0)}
    if(!j.hooks||!j.hooks.UserPromptSubmit)process.exit(0);
    j.hooks.UserPromptSubmit=(j.hooks.UserPromptSubmit||[]).filter(h=>!JSON.stringify(h).includes("ah-hook"));
    if(!j.hooks.UserPromptSubmit.length)delete j.hooks.UserPromptSubmit;
    if(j.hooks&&!Object.keys(j.hooks).length)delete j.hooks;
    fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$HOME/.codex/hooks.json" || true
fi

echo "[uninstall 2/4] remove synced slash command files"
for d in "$HOME/.grok/commands" "$HOME/.claude/commands" "$HOME/.codex/prompts" "$HOME/.codex/commands"; do
  [ -d "$d" ] || continue
  for f in "$d"/*.md; do [ -e "$f" ] || continue; grep -qF "$MARK" "$f" 2>/dev/null && rm -f "$f" || true; done
done
# Claude Code: MCP servers that run scripts from ~/.agents-holding, and the synced CEO skill
if command -v claude >/dev/null 2>&1 && [ -f "$HOME/.claude.json" ]; then
  grep -qF 'mcp-stdio-bridge.mjs' "$HOME/.claude.json" && claude mcp remove --scope user agents-holding >/dev/null 2>&1 || true
  grep -qF 'terminal-mcp.mjs' "$HOME/.claude.json" && claude mcp remove --scope user agents-holding-terminal >/dev/null 2>&1 || true
fi
SK="$HOME/.claude/skills/agents-holding-ceo/SKILL.md"
if [ -f "$SK" ] && grep -qF 'synced by agents-holding (sync-agent-clients)' "$SK"; then rm -f "$SK"; rmdir "$(dirname "$SK")" 2>/dev/null || true; fi
TOML_MARK='# synced by agents-holding (holding setup sync); edits are overwritten'
if [ -d "$HOME/.gemini/commands" ]; then
  for f in "$HOME/.gemini/commands"/*.toml; do [ -e "$f" ] || continue; grep -qF "$TOML_MARK" "$f" 2>/dev/null && rm -f "$f" || true; done
fi
if command -v node >/dev/null; then
  for cfg in "$HOME/.gemini/config/mcp_config.json" "$HOME/.gemini/antigravity/mcp_config.json" "$HOME/.gemini/antigravity-cli/mcp_config.json" "$HOME/.gemini/settings.json" "$HOME/.claude.json" "$HOME/Library/Application Support/Claude/claude_desktop_config.json"; do
    [ -f "$cfg" ] || continue
    node -e 'const fs=require("fs"),p=process.argv[1];let j;try{j=JSON.parse(fs.readFileSync(p,"utf8"))}catch{process.exit(0)}
      if(!j.mcpServers)process.exit(0);let ch=false;
      for(const [k,needle] of [["agents-holding","mcp-stdio-bridge.mjs"],["agents-holding-terminal","terminal-mcp.mjs"]]){
        const e=j.mcpServers[k];if(e&&JSON.stringify(e).includes(needle)){delete j.mcpServers[k];ch=true;}
      }
      if(ch)fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$cfg" || true
  done
fi

echo "[uninstall 3/4] remove holding symlink + client files"
rm -f "$HOME/.local/bin/holding"
rm -rf "$HOME/.agents-holding" "$HOME/.agents-holding-src" "$HOME/.agents-holding/lite" 2>/dev/null || true
# lite may live under agents-holding; also clear orphan lite path
rm -rf "$HOME/.agents-holding/lite" 2>/dev/null || true

echo "[uninstall 4/4] done (MCP OAuth + Keychain license/device kept). Start a new agent session so hooks reload."
echo "OK uninstall-local complete"
