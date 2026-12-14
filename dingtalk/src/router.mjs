import { ALLOWED_IMAGE_EXTS } from "../../dist/shared.mjs";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";

export function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined || process.env[key] === "") {
      process.env[key] = val;
    }
  }
}

/**
 * Extract plain text from DingTalk robot payload (supports text, richText, and audio recognition).
 */
export function extractMessageText(data) {
  if (typeof data?.text?.content === "string" && data.text.content.trim()) {
    return data.text.content.trim();
  }
  if (Array.isArray(data?.content?.richText)) {
    const joined = data.content.richText
      .map((item) => (typeof item?.text === "string" ? item.text : ""))
      .join("")
      .trim();
    if (joined) return joined;
  }
  if (typeof data?.content?.recognition === "string" && data.content.recognition.trim()) {
    return data.content.recognition.trim();
  }
  return "";
}

/**
 * Extract unique image downloadCodes from DingTalk picture or richText payloads.
 */
export function extractImageDownloadCodes(data) {
  const codes = [];
  const seen = new Set();
  const add = (val) => {
    if (typeof val === "string" && val.trim() && !seen.has(val.trim())) {
      seen.add(val.trim());
      codes.push(val.trim());
    }
  };
  if (data?.msgtype === "picture" && data?.content?.downloadCode) {
    add(data.content.downloadCode);
  }
  if (Array.isArray(data?.content?.richText)) {
    for (const item of data.content.richText) {
      add(item?.downloadCode);
      add(item?.pictureDownloadCode);
    }
  }
  return codes;
}

export function extensionFromContentType(contentType) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("gif")) return ".gif";
  if (ct.includes("bmp")) return ".bmp";
  return ".png";
}

/**
 * Parse incoming DingTalk message text into a structured routing command.
 * Keeps sticky activeRoute ({ target, selector }) until explicitly switched.
 */
export function parseCommand(rawText, activeRoute = {}) {
  const activeTarget = activeRoute?.target === "agy" ? "agy" : "codex";
  const activeSelector = typeof activeRoute?.selector === "string" ? activeRoute.selector : "";
  // DingTalk input methods often send a full-width slash; treat it as "/".
  const text = String(rawText ?? "").trim().replace(/^／/, "/");
  if (!text) {
    return { kind: "help" };
  }

  const lower = text.toLowerCase();
  if (lower === "/help" || lower === "help" || lower === "帮助") {
    return { kind: "help" };
  }
  if (/^\/?list\s+full$/i.test(text)) return { kind: "list", full: true };
  if (lower === "/list" || lower === "/status" || lower === "list" || lower === "status") {
    return { kind: "list", full: false };
  }
  if (lower === "/cardtest" || lower === "cardtest") {
    return { kind: "cardtest" };
  }

  // `use a1` is also accepted without the slash, which some DingTalk clients drop.
  const useMatch = /^\/?use\s+([a-z]?\d+)(?:\s+([\s\S]*))?$/i.exec(text);
  if (useMatch) {
    return {
      kind: "use",
      index: useMatch[1].toLowerCase(),
      message: (useMatch[2] || "").trim(),
    };
  }

  const agyMatch = /^\/agy(?:\s+([\s\S]*))?$/i.exec(text);
  if (agyMatch) {
    return parseTargetBody("agy", agyMatch[1] || "", activeTarget, activeSelector);
  }

  const codexMatch = /^\/codex(?:\s+([\s\S]*))?$/i.exec(text);
  if (codexMatch) {
    return parseTargetBody("codex", codexMatch[1] || "", activeTarget, activeSelector);
  }

  return {
    kind: "ask",
    target: activeTarget,
    selector: activeSelector,
    message: text,
    updateRoute: false,
  };
}

export function compactName(value) {
  return value.replace(/([\da-f]{8})-(?:[\da-f]{4}-){3}[\da-f]{12}/gi, "$1…");
}

export function sanitizeDingTalkMarkdown(text) {
  return String(text ?? "").replace(
    /(?<!!)\[([^\]\r\n]+)\]\(file:\/\/\/[^)\r\n#]+(?:#(L\d+(?:-L\d+)?))?\)/gi,
    (_, label, lines) => {
      const clean = label.trim().replace(/^`|`$/g, "");
      return lines && !clean.includes(lines) ? `\`${clean}:${lines}\`` : `\`${clean}\``;
    }
  );
}

function truncateText(text, maxLen = 18) {
  const s = String(text || "").trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function formatProjectName(cwd, title, fallback = "") {
  const project = cwd ? path.win32.basename(cwd) : "";
  return truncateText(project || title || fallback);
}

function formatSessionDisplay(cwd, title, fallback = "") {
  const project = cwd ? path.win32.basename(cwd) : "";
  const cleanTitle = String(title || "").trim();
  if (project && cleanTitle && project.toLowerCase() !== cleanTitle.toLowerCase()) {
    return `${project} · ${truncateText(cleanTitle)}`;
  }
  return truncateText(project || cleanTitle || fallback);
}

/**
 * Build the list and its routing table together so displayed numbers always match /use.
 */
export function buildIndexedList(agyResult, codexResult, { full = false } = {}) {
  const items = [];
  const agyLines = [];
  const codexBoundLines = [];
  const codexRecentLines = [];
  let nextCodex = 1;

  const seenAgyCwds = new Set();
  const sessions = Array.isArray(agyResult?.sessions) ? agyResult.sessions : [];
  for (const s of sessions) {
    if (!full && s.effectiveStatus === "offline") continue;
    const cwdKey = typeof s.cwd === "string" && s.cwd.trim() ? s.cwd.trim().toLowerCase() : "";
    if (!full && cwdKey) {
      if (seenAgyCwds.has(cwdKey)) continue;
      seenAgyCwds.add(cwdKey);
    }
    if (!full && agyLines.length >= 8) break;
    const index = `a${agyLines.length + 1}`;
    const display = full
      ? formatSessionDisplay(s.cwd, s.label, compactName(s.sessionId))
      : formatProjectName(s.cwd, s.label, compactName(s.sessionId));
    items.push({ index, target: "agy", selector: s.sessionId, display });
    const statusTag = full
      ? ` (\`${s.effectiveStatus}\`)`
      : s.effectiveStatus === "busy"
        ? " (`运行中`)"
        : "";
    const details = full ? ` | \`${s.cwd || "-"}\` | \`${s.sessionId}\`` : "";
    agyLines.push(`- **[${index}]** \`${display}\`${statusTag}${details}`);
  }

  const seenThreads = new Set();
  const seenCodexCwds = new Set();
  function addCodex(lines, threadId, cwd, display) {
    const index = `c${nextCodex++}`;
    seenThreads.add(threadId);
    if (cwd) seenCodexCwds.add(cwd.trim().toLowerCase());
    items.push({ index, target: "codex", selector: threadId, display });
    const details = full ? ` | \`${cwd || "-"}\` -> \`${threadId}\`` : "";
    lines.push(`- **[${index}]** \`${display}\`${details}`);
  }

  for (const [cwd, info] of Object.entries(codexResult?.bindings || {}).slice(0, 8)) {
    if (!info?.threadId) continue;
    const display = full
      ? formatSessionDisplay(cwd, info.label)
      : formatProjectName(cwd, info.label);
    addCodex(codexBoundLines, info.threadId, cwd, display);
  }

  const discovered = Array.isArray(codexResult?.discoveredSessions) ? codexResult.discoveredSessions : [];
  const recentLimit = full ? 5 : 3;
  for (const d of discovered) {
    if (codexRecentLines.length >= recentLimit) break;
    if (!d?.threadId || seenThreads.has(d.threadId)) continue;
    const cwdKey = typeof d.cwd === "string" && d.cwd.trim() ? d.cwd.trim().toLowerCase() : "";
    if (!full && cwdKey && seenCodexCwds.has(cwdKey)) continue;
    const name = full
      ? formatSessionDisplay(d.cwd, d.threadName, compactName(d.threadId))
      : formatProjectName(d.cwd, d.threadName, compactName(d.threadId));
    addCodex(codexRecentLines, d.threadId, d.cwd, name);
  }

  return { items, agyLines, codexBoundLines, codexRecentLines };
}

function parseTargetBody(target, body, activeTarget, activeSelector) {
  const trimmed = body.trim();
  const inheritedSelector = activeTarget === target ? activeSelector : "";
  if (!trimmed) {
    return { kind: "switch", target, selector: inheritedSelector };
  }
  if (trimmed.startsWith("@") || trimmed.startsWith("#")) {
    const spaceIdx = trimmed.search(/\s/);
    if (spaceIdx === -1) {
      return { kind: "switch", target, selector: trimmed.slice(1).trim() };
    }
    const selector = trimmed.slice(1, spaceIdx).trim();
    const message = trimmed.slice(spaceIdx + 1).trim();
    if (!message) {
      return { kind: "switch", target, selector };
    }
    return { kind: "ask", target, selector, message, updateRoute: true };
  }
  return { kind: "ask", target, selector: inheritedSelector, message: trimmed, updateRoute: true };
}

/**
 * Spawn an MCP stdio server (NDJSON) for one or more tool calls, then close cleanly.
 */
// Custom MCP paths and environment overrides still run in isolated child processes.
async function withBridge(scriptPath, fn, options = {}) {
  const script = path.resolve(scriptPath);
  if (!options.env && script === fileURLToPath(new URL("../../dist/mcp-server.mjs", import.meta.url))) {
    const { handleToolCall } = await import("../../dist/mcp-server.mjs");
    return fn(handleToolCall);
  }
  if (!options.env && script === fileURLToPath(new URL("../../dist/agy-mcp-server.mjs", import.meta.url))) {
    const { handleToolCall } = await import("../../dist/agy-mcp-server.mjs");
    return fn(async (name, args) => {
      const data = await handleToolCall(name, args);
      if (data.error && !data.status) throw Error(data.error);
      return data;
    });
  }
  return withMcpClient(scriptPath, fn, options);
}

export async function withMcpClient(scriptPath, fn, options = {}) {
  const proc = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, ...(options.env || {}) },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  const pending = new Map();
  let buf = "";
  let stderr = "";

  proc.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  proc.stdout.setEncoding("utf8").on("data", (chunk) => {
    buf += chunk.toString("utf8");
    while (true) {
      const idx = buf.indexOf("\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  });

  proc.on("exit", (code) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`MCP exited (${code}): ${stderr.trim()}`));
    }
    pending.clear();
  });

  const request = (method, params = {}, timeoutMs = 150000) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };

  const notify = (method, params = {}) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };

  try {
    await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "dingtalk-bridge", version: "1.0.0" },
    }, 15000);
    notify("notifications/initialized", {});
    return await fn(async (toolName, args = {}, timeoutMs = 150000) => {
      const res = await request("tools/call", { name: toolName, arguments: args }, timeoutMs);
      const rawText = res?.content?.[0]?.text ?? "";
      let parsed = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText };
      }
      if (res?.isError) {
        throw new Error(parsed?.error || rawText || `Tool ${toolName} failed`);
      }
      return parsed;
    });
  } finally {
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    if (proc.exitCode === null) {
      proc.kill();
    }
  }
}

export async function callMcpTool(scriptPath, toolName, args = {}, timeoutMs = 150000, options = {}) {
  return withBridge(scriptPath, (call) => call(toolName, args, timeoutMs), options);
}

/**
 * Resolve a short selector (label, folder name, or threadName) against codex_list_threads.
 */
export function resolveCodexSelector(listResult, selector) {
  const needle = String(selector || "").trim().toLowerCase();
  if (!needle || !listResult) return "";

  const bindings = Object.entries(listResult.bindings || {});
  for (const [cwd, info] of bindings) {
    const base = path.win32.basename(cwd).toLowerCase();
    const label = String(info?.label || "").trim().toLowerCase();
    if (base === needle || label === needle) {
      return info?.threadId || "";
    }
  }

  const discovered = Array.isArray(listResult.discoveredSessions) ? listResult.discoveredSessions : [];
  for (const d of discovered) {
    const base = path.win32.basename(d?.cwd || "").toLowerCase();
    const name = String(d?.threadName || "").trim().toLowerCase();
    if (base === needle || name === needle) {
      return d?.threadId || "";
    }
  }
  return "";
}

/**
 * Check whether DingTalk's temporary sessionWebhook is expired (with a 60s safety buffer).
 */
export function isWebhookExpired(expiredTimeMs, nowMs = Date.now(), bufferMs = 60_000) {
  return typeof expiredTimeMs === "number" && expiredTimeMs > 0 && nowMs >= expiredTimeMs - bufferMs;
}

/**
 * Call codex_ask and wait via codex_wait in 120s chunks (maxWaitSeconds <= 0 means wait indefinitely).
 */
export async function askCodex(codexScriptPath, { targetSelector, message, maxWaitSeconds = 0 }, options = {}) {
  const args = { message };
  let needShortResolve = false;
  if (targetSelector) {
    if (/^[0-9a-f-]{32,36}$/i.test(targetSelector)) {
      args.threadId = targetSelector;
    } else if (/[\\/]/.test(targetSelector)) {
      args.cwd = targetSelector;
    } else {
      needShortResolve = true;
    }
  }

  return withBridge(
    codexScriptPath,
    async (call) => {
      if (!targetSelector || needShortResolve) {
        const listed = await call("codex_list_threads", { limit: 20 }, 15000);
        const threadId = targetSelector
          ? resolveCodexSelector(listed, targetSelector)
          : Object.values(listed.bindings || {})[0]?.threadId || listed.discoveredSessions?.[0]?.threadId;
        if (!threadId && !targetSelector) throw new Error("请先发 /list 或配置 DEFAULT_CODEX_THREAD");
        if (!threadId) {
          throw new Error(`未找到名为 "${targetSelector}" 的 Codex 会话，请先发 /list 查看可用线程。`);
        }
        args.threadId = threadId;
      }

      const deadline = maxWaitSeconds > 0 ? Date.now() + maxWaitSeconds * 1000 : Infinity;
      let res = await call("codex_ask", args, 160000);
      while (
        (res?.status === "queued" || res?.status === "timeout" || res?.status === "pending") &&
        res.request_id &&
        res.thread_id &&
        Date.now() < deadline
      ) {
        const chunkSec = Number.isFinite(deadline)
          ? Math.max(1, Math.min(120, Math.ceil((deadline - Date.now()) / 1000)))
          : 120;
        res = await call(
          "codex_wait",
          {
            threadId: res.thread_id,
            requestId: res.request_id,
            timeoutSeconds: chunkSec,
          },
          (chunkSec + 15) * 1000
        );
      }
      return res;
    },
    options
  );
}

/**
 * Call agy_ask and wait via agy_wait in 120s chunks (maxWaitSeconds <= 0 means wait indefinitely).
 */
export async function askAntigravity(agyScriptPath, { targetSelector, message, maxWaitSeconds = 0 }, options = {}) {
  const timeoutSeconds = maxWaitSeconds > 0 ? Math.min(120, maxWaitSeconds) : 120;
  const args = { message, from: "dingtalk", timeoutSeconds };
  if (targetSelector) {
    if (/^[0-9a-f-]{32,36}$/i.test(targetSelector)) {
      args.sessionId = targetSelector;
    } else if (/[\\/]/.test(targetSelector)) {
      args.cwd = targetSelector;
    } else {
      args.label = targetSelector;
    }
  }

  return withBridge(
    agyScriptPath,
    async (call) => {
      const deadline = maxWaitSeconds > 0 ? Date.now() + maxWaitSeconds * 1000 : Infinity;
      let res = await call("agy_ask", args, (timeoutSeconds + 15) * 1000);
      while (
        (res?.status === "timeout" || res?.status === "pending" || res?.status === "queued") &&
        res.sessionId &&
        res.requestId &&
        Date.now() < deadline
      ) {
        const chunkSec = Number.isFinite(deadline)
          ? Math.max(1, Math.min(120, Math.ceil((deadline - Date.now()) / 1000)))
          : 120;
        res = await call(
          "agy_wait",
          {
            sessionId: res.sessionId,
            requestId: res.requestId,
            timeoutSeconds: chunkSec,
          },
          (chunkSec + 15) * 1000
        );
      }
      return res;
    },
    options
  );
}

const FILE_EXTS = new Set([".pdf", ".txt", ".md", ".log", ".csv", ".json", ".zip", ".docx", ".xlsx", ".pptx"]);
export const MAX_REPLY_BYTES = 20 * 1024 * 1024;

export function parseReplyAttachments(reply) {
  let unresolvedRoot = false;
  const sensitive = [
    path.join(os.homedir(), ".codex"),
    path.join(os.homedir(), ".ssh"),
    fileURLToPath(new URL("../", import.meta.url)),
  ].flatMap(dir => {
    const root = path.resolve(dir);
    try {
      return [root, fs.realpathSync(root)];
    } catch (err) {
      if (err.code !== "ENOENT") unresolvedRoot = true;
      return [root];
    }
  });
  const blocked = file => sensitive.some(root => {
    const relative = path.relative(root, file);
    return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
  });
  const files = [];
  const skipped = [];
  const seen = new Set();
  const refs = /!\[[^\]\r\n]*\]\((?:<([^>\r\n]+)>|((?:[^()\r\n]|\([^()\r\n]*\))+))\)|\[\[file:([^\r\n]*?)\]\]/gi;
  const text = reply.replace(refs, (match, angled, plain, marker) => {
    const file = (angled ?? plain ?? marker).trim().replace(/^<(.+)>$/, "$1");
    if (marker === undefined && /^https?:\/\//i.test(file)) return match;
    const name = path.basename(file) || "空路径";
    const ext = path.extname(name).toLowerCase();
    const image = ALLOWED_IMAGE_EXTS.has(ext);
    const key = process.platform === "win32" ? file.toLowerCase() : file;
    if (seen.has(key)) return name;
    seen.add(key);
    if (!path.isAbsolute(file) || /^[\\/]{2}/.test(file) ||
        (process.platform === "win32" && !/^[a-z]:[\\/][^:]+$/i.test(file))) {
      skipped.push(name + "（需要本机绝对路径）");
    } else if (unresolvedRoot || blocked(file)) {
      skipped.push(name + "（禁止访问敏感目录）");
    } else if (!image && (marker === undefined || !FILE_EXTS.has(ext))) {
      skipped.push(name + "（类型不允许）");
    } else if (files.length >= 5) {
      skipped.push(name + "（超出 5 个上限）");
    } else {
      try {
        const stat = fs.lstatSync(file);
        const real = fs.realpathSync(file);
        if (blocked(real)) skipped.push(name + "（禁止访问敏感目录）");
        else if (!stat.isFile()) skipped.push(name + "（非普通文件）");
        else if (stat.size > MAX_REPLY_BYTES) skipped.push(name + "（超过 20 MB）");
        else files.push({ file: real, name, image, type: ext.slice(1) });
      } catch {
        skipped.push(name + "（不存在或不可读）");
      }
    }
    return name;
  });
  return { files, skipped, text };
}
