import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { queueCodexMessage, materializeImages, appendImagePathsToMessage, startMcpServer, toolResult } from "./shared.mjs";

export function getBridgeRoot() {
  const envDir = process.env.AGY_BRIDGE_DIR?.trim();
  return envDir ? path.resolve(envDir) : path.join(os.homedir(), ".gemini", "agy-bridge");
}

export function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.renameSync(tmpPath, filePath);
    } catch (err) {
      // Windows can briefly deny replacement while another process reads the file.
      if (process.platform !== "win32" || err.code !== "EPERM" || attempt >= 3) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function sidecarPath(...parts) {
  return path.join(getBridgeRoot(), "sidecar", ...parts);
}

export function liveSidecar() {
  const info = readJsonSafe(sidecarPath("status.json"), null);
  if (Array.isArray(info?.sessions) && Date.now() - info.updated < 30000 && isPidAlive(info.pid)) return info;
  return null;
}

export function listSessionsWithStatus() {
  return (liveSidecar()?.sessions || [])
    .map(entry => ({ ...entry, transport: "sidecar", effectiveStatus: entry.status }))
    .sort((a, b) => String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || "")));
}

function normalizeCwd(p) {
  if (!p) return "";
  return path.resolve(String(p).trim()).replace(/[\\/]+$/, "").toLowerCase();
}

function resolveSession({ sessionId, cwd, label }) {
  const all = listSessionsWithStatus();
  if (!all.length) return { error: "未找到可用会话，请检查 Antigravity 和 Sidecar 是否已启动。" };
  const matches = all.filter(s => {
    if (sessionId) return s.sessionId === sessionId;
    if (cwd) return s.cwd && normalizeCwd(s.cwd) === normalizeCwd(cwd);
    if (label) return String(s.label || "").trim().toLowerCase() === String(label).trim().toLowerCase();
    return true;
  });
  if (!matches.length) return { error: "未找到目标 Antigravity 会话，请重新查询列表。" };
  if (matches.length > 1) return { error: "匹配多个在线会话，请指定 sessionId。", available: matches };
  return { session: matches[0] };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForReply(sessionId, requestId, timeoutSeconds) {
  if (!/^direct_[0-9]+_[a-f0-9]+$/.test(requestId)) return { error: "无效的 Sidecar requestId" };
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const rec = readJsonSafe(sidecarPath("results", requestId + ".json"), null);
    if (rec?.sessionId === sessionId) return { status: "completed", reply: "", repliedAt: null, ...rec, sessionId, requestId };
    if (!liveSidecar()) {
      return { status: "offline", sessionId, requestId, error: "Sidecar 已离线，恢复后请用 agy_wait 查询，勿重发。" };
    }
    if (Date.now() >= deadline) return null;
    await sleep(200);
  }
}

function clampTimeout(val, fallback = 120) {
  if (typeof val !== "number" || Number.isNaN(val)) return fallback;
  return Math.max(0, Math.min(300, Math.floor(val)));
}

function callbackPath(requestId) {
  return sidecarPath("callbacks", requestId + ".json");
}

function claimCallback(requestId) {
  const pending = callbackPath(requestId);
  const claimed = pending + ".sending";
  // Synchronous return and asynchronous queue delivery compete for the same file.
  try {
    fs.renameSync(pending, claimed);
    return claimed;
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

export async function notifyCodex(sessionId, requestId, reply) {
  const claimed = claimCallback(requestId);
  if (!claimed) return null;
  const cb = JSON.parse(fs.readFileSync(claimed, "utf8"));
  const markedReply = `[Antigravity reply | session: ${cb.label || sessionId} | request: ${requestId}]\n${reply}`;
  let out;
  try {
    out = await queueCodexMessage(cb.threadId, markedReply);
  } catch (err) {
    const error = (err?.message || String(err)).split("[Antigravity reply")[0].slice(0, 500);
    atomicWriteJson(claimed, { ...cb, status: "failed", error, failedAt: new Date().toISOString() });
    fs.renameSync(claimed, callbackPath(requestId));
    return { ok: false, threadId: cb.threadId, error };
  }
  fs.unlinkSync(claimed);
  return { ok: true, threadId: cb.threadId, output: String(out || "").trim() };
}

// ---------------- MCP Server mode ----------------

const TOOLS = [
  {
    name: "agy_list_sessions",
    description:
      "List Antigravity conversations and status.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "agy_ask",
    description:
      "Ask an existing Antigravity conversation. Prefer sessionId.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target Antigravity conversation ID." },
        cwd: { type: "string", description: "Target workspace path to match." },
        label: { type: "string", description: "Target session label to match." },
        message: { type: "string", description: "Message/task to send to Antigravity." },
        images: {
          type: "array",
          description:
            "Optional image attachments ({ name?, dataBase64?, path? }, max 10, <=10MiB each). Use dataBase64 for cross-machine SSH transfers.",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              dataBase64: { type: "string" },
              path: { type: "string" },
            },
          },
        },
        from: { type: "string", description: "Sender identifier (default: 'codex')." },
        callbackCodexThread: {
          type: "string",
          description:
            "Codex thread UUID for automatic delivery if the short wait expires.",
        },
        timeoutSeconds: {
          type: "number",
          description:
            "Seconds to wait for reply (0..300, default 120, or 3 when callbackCodexThread is set). 0 returns queued immediately.",
        },
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
  {
    name: "agy_wait",
    description: "Wait or poll for the reply to a previously queued agy_ask requestId.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target Antigravity conversation ID." },
        requestId: { type: "string", description: "Request ID returned by agy_ask." },
        timeoutSeconds: {
          type: "number",
          description: "Seconds to wait (0..300, default 120). 0 checks once immediately.",
        },
      },
      required: ["sessionId", "requestId"],
      additionalProperties: false,
    },
  },
];

export async function handleToolCall(name, args = {}) {
  if (name === "agy_list_sessions") {
    return { sessions: listSessionsWithStatus() };
  }

  if (name === "agy_ask") {
    const message = typeof args.message === "string" ? args.message : "";
    if (!message.trim()) {
      return { error: "message 不能为空" };
    }
    const resolved = resolveSession({
      sessionId: args.sessionId,
      cwd: args.cwd,
      label: args.label,
    });
    if (resolved.error) return { error: resolved.error, available: resolved.available || [] };
    const target = resolved.session;
    const requestId = `direct_${Date.now()}_${crypto.randomBytes(8).toString("hex")}`;
    const from = typeof args.from === "string" && args.from.trim() ? args.from.trim() : "codex";
    const callbackCodexThread =
      typeof args.callbackCodexThread === "string" ? args.callbackCodexThread.trim() : "";
    const defaultTimeout = callbackCodexThread ? 3 : 120;
    const timeoutSeconds = clampTimeout(args.timeoutSeconds, defaultTimeout);

    const imagePaths = materializeImages(args.images, path.join(getBridgeRoot(), "uploads"));
    const finalMessage = appendImagePathsToMessage(message, imagePaths);

    atomicWriteJson(sidecarPath("requests", requestId + ".json"), {
      sessionId: target.sessionId,
      requestId,
      from,
      message: finalMessage,
      createdAt: new Date().toISOString(),
    });

    const result = timeoutSeconds > 0 ? await waitForReply(target.sessionId, requestId, timeoutSeconds) : null;
    if (result) {
      return result;
    }

    if (callbackCodexThread || timeoutSeconds === 0) {
      const queuedPayload = { status: "queued", sessionId: target.sessionId, requestId };
      if (callbackCodexThread) {
        atomicWriteJson(callbackPath(requestId), {
          threadId: callbackCodexThread,
          label: target.label || "",
        });
        const raced = await waitForReply(target.sessionId, requestId, 0);
        const claimed = raced && raced.status !== "offline" && claimCallback(requestId);
        if (claimed) {
          fs.unlinkSync(claimed);
          return raced;
        }
        queuedPayload.callbackCodexThread = callbackCodexThread;
        queuedPayload.note =
          "Antigravity is working in the background. When finished, the reply will be pushed back into this Codex thread automatically via codex queue; you can keep chatting.";
      }
      return queuedPayload;
    }
    return {
      status: "timeout",
      sessionId: target.sessionId,
      requestId,
      hint: "Call agy_wait with this sessionId and requestId; do not resend.",
    };
  }

  if (name === "agy_wait") {
    const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    const requestId = typeof args.requestId === "string" ? args.requestId.trim() : "";
    if (!sessionId || !requestId) {
      return { error: "sessionId 和 requestId 均不能为空" };
    }
    const timeoutSeconds = clampTimeout(args.timeoutSeconds, 120);
    const result = await waitForReply(sessionId, requestId, timeoutSeconds);
    if (result) {
      return result;
    }
    return {
      status: "pending",
      sessionId,
      requestId,
      hint: "Reply not ready yet; call agy_wait again.",
    };
  }

  return { error: "Unknown tool: " + name };
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startMcpServer("agy-bridge", TOOLS, async (name, args) => {
    const result = await handleToolCall(name, args);
    return toolResult(result, !!result.error && !result.status);
  });
}
