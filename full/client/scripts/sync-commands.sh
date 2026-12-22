#!/usr/bin/env bash
# holding setup sync [--owner] [--claude] [--gemini] [--antigravity] [--dir DIR]: write the server's slash commands as agent command files.
# Grok CLI does not show MCP prompts as slash commands; it loads ~/.grok/commands/<name>.md. This fetches prompts/list +
# prompts/get (request=$ARGUMENTS) and writes one file per command, refreshing on every run (stale ones it wrote are removed).
# One file per noun (/staff, /task, /key ...); the verb is the first argument (/staff add). No Node needed (curl + macOS osascript).
# --owner: use the owner admin key (Keychain agents-holding-owner-admin-key) so owner commands (/key list, /key add ...) are
#   included, and add an `agents-holding-owner` MCP server to ~/.grok/config.toml (key via $AGENTS_HOLDING_OWNER_KEY).
# Also installs a Grok UserPromptSubmit hook (~/.grok/hooks/agents-holding.json -> ah-hook.sh) that answers the deterministic
#   commands (/staff list, /key list, /jira list ...) instantly WITHOUT a model turn; --no-hook skips it (AH_HOOK=0 disables it live).
# --claude: also write ~/.claude/commands (automatic when Claude Code is installed; Claude Code already lists MCP prompts as /mcp__agents-holding__<name>).
set -euo pipefail
# >>> ah_kc_guard (canonical: full/lib/kc-guard.sh): macOS `security` resolves the default keychain from $HOME; under a
# temporary/fake HOME it finds none and pops "keychain not found / restore keychain" dialogs. Pin every *-generic-password
# call to the REAL user's login keychain (passwd home, not $HOME); AH_SKIP_KEYCHAIN=1 = no keychain access (not found).
security() {
  case "${1:-}" in find-generic-password|add-generic-password|delete-generic-password)
    [ "${AH_SKIP_KEYCHAIN:-}" = 1 ] && return 44
    local rh kc; rh="$(dscl . -read "/Users/$(id -un)" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"; [ -n "$rh" ] || rh="$(eval echo "~$(id -un)")"
    kc="$rh/Library/Keychains/login.keychain-db"; [ -f "$kc" ] || kc="$rh/Library/Keychains/login.keychain"; [ -f "$kc" ] || return 44
    command security "$@" "$kc"; return $? ;;
  esac
  command security "$@"
}
# <<< ah_kc_guard
MCP_URL="${AH_MCP_URL:-https://mznrffnvmhmiudvfuquk.supabase.co/functions/v1/mcp}"
OWNER=""; CLAUDE=""; GEMINI=""; ANTIGRAVITY=""; HOOK=1; DIRS=()
while [ $# -gt 0 ]; do case "$1" in --owner) OWNER=1;; --claude) CLAUDE=1;; --gemini) GEMINI=1;; --antigravity|--agy) ANTIGRAVITY=1;; --no-hook) HOOK="";; --dir) DIRS+=("$2"); shift;; *) echo "unknown option $1" >&2; exit 2;; esac; shift; done
# Like Gemini below: refresh Claude Code whenever it is installed (holding update passes no flag).
if [ -d "$HOME/.claude" ] || command -v claude >/dev/null 2>&1; then CLAUDE=1; fi
[ ${#DIRS[@]} -gt 0 ] || DIRS=("$HOME/.grok/commands"); [ -n "$CLAUDE" ] && DIRS+=("$HOME/.claude/commands")
if [ -z "$GEMINI" ] && { [ -f "$HOME/.gemini/settings.json" ] || command -v gemini >/dev/null 2>&1; }; then GEMINI=1; fi
MARK="<!-- synced by agents-holding (holding setup sync); edits are overwritten -->"
TOML_MARK="# synced by agents-holding (holding setup sync); edits are overwritten"
kc() { security find-generic-password -s "$1" -a "$USER" -w 2>/dev/null; }
if [ -n "$OWNER" ]; then KEY="$(kc agents-holding-owner-admin-key)" || { echo "no owner key in the Keychain (agents-holding-owner-admin-key)" >&2; exit 1; }
else KEY="${AGENTS_HOLDING_KEY:-$(kc "${AH_KC_LICENSE:-agents-holding-license}" || true)}"; fi
if [ -z "$KEY" ]; then # MCP-only install (grok mcp add + OAuth): the key lives in the agent's OAuth session, not here
  echo "No license key on this Mac (MCP added with OAuth only). /holding already works in your agent through the MCP server."
  echo "To pair this Mac (native /holding commands + instant no-AI hook), ask your agent:  install agents-holding"
  echo "  (it calls the agents-holding install tool and runs one command), or import your key: holding key import"
  exit 0; fi
DEV="${AGENTS_HOLDING_DEVICE:-$(kc agents-holding-device || true)}"
tmp="$(mktemp -d)"; chmod 700 "$tmp"; trap 'rm -rf "$tmp"' EXIT
rpc() { # $1 = JSON body, $2 = out file; key only via curl config on stdin
  { printf 'header = "Authorization: Bearer %s"\n' "$KEY"; [ -n "$DEV" ] && printf 'header = "X-AH-Device: %s"\n' "$DEV"; true; } |
    curl -fsS --retry 3 --retry-all-errors --retry-delay 1 -K - -X POST "$MCP_URL" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "X-AH-Version: $(cat "$(dirname "${BASH_SOURCE[0]}")/VERSION" 2>/dev/null || echo 0)" --data "$1" -o "$2"; }
js() { osascript -l JavaScript -e 'function run(a){ObjC.import("Foundation");const s=$.NSString.stringWithContentsOfFileEncodingError(a[0],4,null).js;const j=JSON.parse(s);if(j.error)throw new Error(j.error.message);'"$1"'}' "${@:2}"; }
rpc '{"jsonrpc":"2.0","id":1,"method":"prompts/list"}' "$tmp/list.json" || { echo "server unreachable or key rejected" >&2; exit 1; }
names="$(js 'return j.result.prompts.map(p=>p.name).join("\n")' "$tmp/list.json")"
for d in "${DIRS[@]}"; do mkdir -p "$d"; done
n=0; written=" "
for name in $names; do
  rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"prompts/get\",\"params\":{\"name\":\"$name\",\"arguments\":{\"request\":\"\$ARGUMENTS\"}}}" "$tmp/p.json"
  file="$name"
  js 'const L=JSON.parse($.NSString.stringWithContentsOfFileEncodingError(a[1],4,null).js).result.prompts;const p=L.find(x=>x.name===a[2])||{};
      const t=j.result.messages.map(m=>m.content.text).join("\n");const d=(p.description||a[2]).replace(/\n/g," ");
      return "---\ndescription: "+JSON.stringify(d)+"\n---\n"+t+"\n\nUser arguments: $ARGUMENTS\n"+a[3]+"\n"' "$tmp/p.json" "$tmp/list.json" "$name" "$MARK" > "$tmp/$file.md"
  for d in "${DIRS[@]}"; do cp "$tmp/$file.md" "$d/$file.md"; done
  if [ -n "$GEMINI" ]; then
    mkdir -p "$HOME/.gemini/commands"
    js 'const L=JSON.parse($.NSString.stringWithContentsOfFileEncodingError(a[1],4,null).js).result.prompts;const p=L.find(x=>x.name===a[2])||{};
        const t=j.result.messages.map(m=>m.content.text).join("\n").replace(/\$ARGUMENTS/g,"{{args}}");const d=(p.description||a[2]).replace(/\n/g," ");
        return a[3]+"\ndescription = "+JSON.stringify(d)+"\nprompt = "+JSON.stringify(t+"\n\nUser arguments: {{args}}")+"\n"' "$tmp/p.json" "$tmp/list.json" "$name" "$TOML_MARK" > "$HOME/.gemini/commands/$file.toml"
  fi
  written="$written$file "; n=$((n+1))
done
for d in "${DIRS[@]}"; do for f in "$d"/*.md; do [ -e "$f" ] || continue; b="$(basename "$f" .md)"
  case "$written" in *" $b "*) ;; *) grep -qF "$MARK" "$f" && rm -f "$f" && echo "removed stale /$b";; esac; done; done
if [ -n "$GEMINI" ] && [ -d "$HOME/.gemini/commands" ]; then
  for f in "$HOME/.gemini/commands"/*.toml; do [ -e "$f" ] || continue; b="$(basename "$f" .toml)"
    case "$written" in *" $b "*) ;; *) grep -qF "$TOML_MARK" "$f" && rm -f "$f" && echo "removed stale Gemini /$b";; esac; done
fi
SD_SELF="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$SD_SELF/sync-agent-clients.mjs" ] && command -v node >/dev/null 2>&1; then
  SYNC_FLAGS=(); [ -n "$CLAUDE" ] && SYNC_FLAGS+=(--claude); [ -n "$GEMINI" ] && SYNC_FLAGS+=(--gemini); [ -n "$ANTIGRAVITY" ] && SYNC_FLAGS+=(--antigravity)
  node "$SD_SELF/sync-agent-clients.mjs" ${SYNC_FLAGS[@]+"${SYNC_FLAGS[@]}"} >/dev/null 2>&1 || true
fi
if [ -n "$HOOK" ]; then # zero-model path: Grok UserPromptSubmit hook (global; Grok runs it after folder trust)
  SD="$(cd "$(dirname "$0")" && pwd)"
  if [ ! -f "$SD/ah-hook.sh" ] || [ ! -f "$SD/ah-cli.sh" ]; then SD="$HOME/.agents-holding/lite"; mkdir -p "$SD"
    for f in ah-hook.sh ah-cli.sh; do curl -fsSL --retry 3 "https://raw.githubusercontent.com/jokerphuongnam/agents-holding-cli/${AH_BRANCH:-main}/full/client/scripts/$f" -o "$SD/$f"; chmod +x "$SD/$f"; done; fi
  mkdir -p "$HOME/.grok/hooks"
  # Guard: missing script after uninstall must be silent (exit 0), never bash: No such file / 127
  HOOKCMD="[ -x $SD/ah-hook.sh ] && bash $SD/ah-hook.sh || exit 0"
  printf '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"%s","timeout":8}]}]}}\n' "$HOOKCMD" > "$HOME/.grok/hooks/agents-holding.json"
  echo "hook: ~/.grok/hooks/agents-holding.json -> $SD/ah-hook.sh (pure-data commands answer instantly, no model)"
  # Claude Code: same UserPromptSubmit contract (exit 2 = prompt blocked, stderr shown, no model turn); merged into ~/.claude/settings.json
  if [ -d "$HOME/.claude" ] && command -v node >/dev/null; then
    node -e 'const fs=require("fs"),p=process.argv[1],cmd=process.argv[2];let j={};try{j=JSON.parse(fs.readFileSync(p,"utf8"))}catch{}
      j.hooks??={};const L=(j.hooks.UserPromptSubmit??=[]).filter(h=>!JSON.stringify(h).includes("ah-hook.sh"));L.push({hooks:[{type:"command",command:cmd,timeout:8}]});j.hooks.UserPromptSubmit=L;
      fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$HOME/.claude/settings.json" "$HOOKCMD" && echo "hook: ~/.claude/settings.json UserPromptSubmit -> $SD/ah-hook.sh (Claude Code: instant, no model)"; fi
fi
if [ -n "$OWNER" ]; then
  GC="$HOME/.grok/config.toml"; touch "$GC"
  grep -qs '^\[mcp_servers.agents-holding-owner\]' "$GC" || printf '\n[mcp_servers.agents-holding-owner]\ntype = "http"\nurl = "%s"\nenabled = true\nheaders = { "Authorization" = "Bearer ${AGENTS_HOLDING_OWNER_KEY}" }\n' "$MCP_URL" >> "$GC"
  P="$HOME/.zshrc"; grep -qsF 'AGENTS_HOLDING_OWNER_KEY=' "$P" || printf '%s\n' 'export AGENTS_HOLDING_OWNER_KEY="$(security find-generic-password -s agents-holding-owner-admin-key -a "$USER" -w 2>/dev/null)"' >> "$P"
fi
echo "synced $n commands into ${DIRS[*]}$([ -n "$OWNER" ] && echo ' (incl. owner commands; MCP server agents-holding-owner)')"
