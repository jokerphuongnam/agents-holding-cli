#!/usr/bin/env node
// MCP stdio <-> Streamable HTTP bridge for clients that do not support Keychain
// header helpers or ${ENV_VAR} expansion in remote HTTP headers (Antigravity,
// Gemini CLI, etc.). Credentials stay in macOS Keychain (or env) and are never
// written to ~/.gemini/config/mcp_config.json or ~/.gemini/settings.json.
import "./kc-guard.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { createInterface } from "node:readline";

export const DEFAULT_URL = "https://mznrffnvmhmiudvfuquk.supabase.co/functions/v1/mcp";
const VERSION = (() => {
  try {
    return readFileSync(new URL("./VERSION", import.meta.url), "utf8").trim() || "0";
  } catch {
    return "0";
  }
})();

function kc(service, env = process.env) {
  if (process.platform !== "darwin" || env.AH_SKIP_KEYCHAIN === "1") return "";
  try {
    return execFileSync(
      "security",
      ["find-generic-password", "-s", service, "-a", env.USER ?? process.env.USER ?? "", "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }
    ).trim();
  } catch {
    return "";
  }
}

export function resolveCredentials(env = process.env) {
  const key = env.AGENTS_HOLDING_KEY || kc(env.AH_KC_LICENSE || "agents-holding-license", env) || "";
  const device = env.AGENTS_HOLDING_DEVICE || kc("agents-holding-device", env) || "";
  const deviceName = (env.AGENTS_HOLDING_DEVICE_NAME || hostname() || "mac")
    .replace(/[^A-Za-z0-9 ._-]/g, "")
    .slice(0, 60);
  return { key, device, deviceName, url: env.AH_MCP_URL || DEFAULT_URL };
}

export function parseSseMessages(text) {
  const messages = [];
  let dataLines = [];
  const flush = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload || payload === "[DONE]") return;
    try {
      messages.push(JSON.parse(payload));
    } catch {
      // ignore non-JSON SSE keepalives/comments
    }
  };
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    if (rawLine === "") {
      flush();
      continue;
    }
    if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }
  flush();
  return messages;
}

export function createBridge({ env = process.env, fetchImpl = fetch, write = (s) => process.stdout.write(s) } = {}) {
  let sessionId = null;

  async function handleLine(line) {
    const trimmed = String(line ?? "").trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
      return;
    }

    const hasId = msg && Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined && msg.id !== null;
    const { key, device, deviceName, url } = resolveCredentials(env);
    if (!key) {
      if (hasId) {
        write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32001,
              message: "Agents Holding license key not found in Keychain or AGENTS_HOLDING_KEY. Run `holding key import` or `connect.sh`.",
            },
          }) + "\n"
        );
      }
      return;
    }

    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${key}`,
      "X-AH-Version": VERSION,
      "X-AH-Client": env.AH_MCP_CLIENT || "ah-stdio-bridge",
    };
    if (device) headers["X-AH-Device"] = device;
    if (deviceName) headers["X-AH-Device-Name"] = deviceName;
    if (sessionId) headers["MCP-Session-Id"] = sessionId;

    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(msg),
        signal: AbortSignal.timeout(Number(env.AH_MCP_TIMEOUT_MS) || 60000),
      });
    } catch (err) {
      if (hasId) {
        write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32002, message: `Agents Holding MCP unreachable: ${err?.message ?? err}` },
          }) + "\n"
        );
      }
      return;
    }

    const nextSid = res.headers?.get?.("mcp-session-id") || res.headers?.get?.("MCP-Session-Id");
    if (nextSid) sessionId = nextSid;

    if (res.status === 202 || res.status === 204) return;
    const body = await res.text();
    if (!body.trim()) {
      if (!res.ok && hasId) {
        write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32003, message: `Agents Holding MCP HTTP ${res.status}` },
          }) + "\n"
        );
      }
      return;
    }

    const ctype = String(res.headers?.get?.("content-type") ?? "").toLowerCase();
    if (ctype.includes("text/event-stream") || body.trimStart().startsWith("event:") || body.trimStart().startsWith("data:")) {
      const frames = parseSseMessages(body);
      for (const frame of frames) write(JSON.stringify(frame) + "\n");
      return;
    }

    try {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed)) {
        for (const item of parsed) write(JSON.stringify(item) + "\n");
      } else {
        write(JSON.stringify(parsed) + "\n");
      }
    } catch {
      if (hasId) {
        write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32003, message: `Agents Holding MCP HTTP ${res.status}: ${body.slice(0, 200)}` },
          }) + "\n"
        );
      }
    }
  }

  return { handleLine, getSessionId: () => sessionId };
}

const isMain = process.argv[1] && new URL(`file://${process.argv[1]}`).href === import.meta.url;
if (isMain) {
  const bridge = createBridge();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();
  rl.on("line", (line) => {
    queue = queue.then(() => bridge.handleLine(line)).catch((err) => {
      process.stderr.write(`[agents-holding mcp-stdio-bridge] ${err?.message ?? err}\n`);
    });
  });
  rl.on("close", () => {
    queue.finally(() => process.exit(0));
  });
}
