import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const BUSY_TTL_MS = 10 * 60 * 1000;

function getBridgeRoot() {
  const envDir = process.env.AGY_BRIDGE_DIR?.trim();
  return envDir ? path.resolve(envDir) : path.join(os.homedir(), ".gemini", "agy-bridge");
}

function getSessionsFile() {
  return path.join(getBridgeRoot(), "sessions.json");
}

function safeId(sessionId) {
  return String(sessionId).replace(/[^A-Za-z0-9._-]+/g, "_") || "default";
}

function getQueueDir(sessionId) {
  return path.join(getBridgeRoot(), "queues", safeId(sessionId));
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function atomicWriteJson(filePath, data) {
  ensureDir(path.dirname(filePath));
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

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // ignore malformed trailing line
    }
  }
  return out;
}

function appendJsonl(filePath, record) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, JSON.stringify(record) + "\n", "utf8");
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

function effectiveStatus(entry) {
  if (!entry || typeof entry !== "object") return "offline";
  if (entry.status === "listening") {
    return isPidAlive(entry.watcherPid) ? "listening" : "offline";
  }
  if (entry.status === "busy") {
    const lastMs = Date.parse(entry.lastSeenAt || "");
    if (!Number.isNaN(lastMs) && Date.now() - lastMs <= BUSY_TTL_MS) {
      return "busy";
    }
    return "offline";
  }
  return "offline";
}

function loadSessions() {
  const data = readJsonSafe(getSessionsFile(), {});
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

function saveSessions(sessions) {
  atomicWriteJson(getSessionsFile(), sessions);
}

function listSessionsWithStatus() {
  const sessions = loadSessions();
  return Object.values(sessions)
    .map((entry) => ({
      ...entry,
      effectiveStatus: effectiveStatus(entry),
    }))
    .sort((a, b) => String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || "")));
}

function normalizeCwd(p) {
  if (!p) return "";
  return path.resolve(String(p).trim()).replace(/[\\/]+$/, "").toLowerCase();
}

function resolveSession({ sessionId, cwd, label }) {
  const all = listSessionsWithStatus();
  if (sessionId) {
    const found = all.find((s) => s.sessionId === sessionId);
    if (!found) {
      return { error: `未找到 sessionId="${sessionId}" 的 Antigravity 会话。` };
    }
    return { session: found };
  }

  const pickBest = (candidates) => {
    const active = candidates.filter((s) => s.effectiveStatus !== "offline");
    return active[0] || candidates[0];
  };

  if (cwd) {
    const targetCwd = normalizeCwd(cwd);
    const matches = all.filter((s) => normalizeCwd(s.cwd) === targetCwd);
    if (matches.length === 0) {
      return { error: `未找到 cwd="${cwd}" 对应的 Antigravity 会话。`, available: all };
    }
    return { session: pickBest(matches) };
  }

  if (label) {
    const targetLabel = String(label).trim().toLowerCase();
    const matches = all.filter((s) => String(s.label || "").trim().toLowerCase() === targetLabel);
    if (matches.length === 0) {
      return { error: `未找到 label="${label}" 对应的 Antigravity 会话。`, available: all };
    }
    return { session: pickBest(matches) };
  }

  const active = all.filter((s) => s.effectiveStatus !== "offline");
  if (active.length === 1) {
    return { session: active[0] };
  }
  if (active.length === 0) {
    return {
      error: "当前没有在线的 Antigravity 收件箱会话。请先在目标 Antigravity 窗口运行 /agy-inbox（或让它开启收件箱监听）。",
      available: all,
    };
  }
  return {
    error: `当前有 ${active.length} 个在线 Antigravity 会话，请指定 sessionId、cwd 或 label。`,
    available: active,
  };
}

function findOutboxReply(sessionId, requestId) {
  const outboxPath = path.join(getQueueDir(sessionId), "outbox.jsonl");
  const records = readJsonl(outboxPath);
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i]?.requestId === requestId) {
      return records[i];
    }
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForReply(sessionId, requestId, timeoutSeconds) {
  const existing = findOutboxReply(sessionId, requestId);
  if (existing) {
    return {
      status: existing.status || "completed",
      sessionId,
      requestId,
      reply: existing.reply ?? "",
      repliedAt: existing.repliedAt || null,
    };
  }
  if (timeoutSeconds <= 0) {
    return null;
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    await sleep(200);
    const rec = findOutboxReply(sessionId, requestId);
    if (rec) {
      return {
        status: rec.status || "completed",
        sessionId,
        requestId,
        reply: rec.reply ?? "",
        repliedAt: rec.repliedAt || null,
      };
    }
  }
  return null;
}

function clampTimeout(val, fallback = 120) {
  if (typeof val !== "number" || Number.isNaN(val)) return fallback;
  return Math.max(0, Math.min(300, Math.floor(val)));
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);

function materializeImages(images, uploadDir) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const savedPaths = [];
  for (const item of images.slice(0, 10)) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.dataBase64 === "string" && item.dataBase64.trim()) {
      const cleaned = item.dataBase64.trim().replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
      const buf = Buffer.from(cleaned, "base64");
      if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
        throw new Error(`Image size out of range (1B..10MiB): got ${buf.length} bytes`);
      }
      const rawName = path.basename(String(item.name || "image.png")).replace(/[^A-Za-z0-9._-]+/g, "_");
      const ext = path.extname(rawName).toLowerCase();
      const safeName = ALLOWED_IMAGE_EXTS.has(ext) ? rawName : `${rawName || "image"}.png`;
      ensureDir(uploadDir);
      const outPath = path.join(uploadDir, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${safeName}`);
      fs.writeFileSync(outPath, buf);
      savedPaths.push(outPath);
    } else if (typeof item.path === "string" && item.path.trim() && fs.existsSync(item.path.trim())) {
      const imagePath = path.resolve(item.path.trim());
      if (!ALLOWED_IMAGE_EXTS.has(path.extname(imagePath).toLowerCase())) {
        throw new Error("Unsupported image file extension");
      }
      savedPaths.push(imagePath);
    }
  }
  return savedPaths;
}

function appendImagePathsToMessage(message, imagePaths) {
  if (!imagePaths || imagePaths.length === 0) return message;
  const block = [
    "[Attached image files (saved locally on this machine; inspect them directly)]",
    ...imagePaths.map((p) => `- ${p}`),
  ].join("\n");
  return `${message}\n\n${block}`;
}

function resolveCodexExe() {
  const envExe = process.env.CODEX_EXE?.trim();
  if (envExe) {
    if (fs.existsSync(envExe)) return envExe;
    throw new Error(`CODEX_EXE not found: ${envExe}`);
  }
  if (process.platform === "win32") {
    const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
    const localCopy = path.join(codexHome, "bin", "codex.exe");
    if (fs.existsSync(localCopy)) return localCopy;
    try {
      const psOut = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation",
        ],
        { windowsHide: true, timeout: 8000, encoding: "utf8" }
      ).trim();
      if (psOut) {
        const candidate = path.join(psOut, "app", "resources", "codex.exe");
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      // ignore fallback discovery failure
    }
  }
  return "codex";
}

function callbackPath(sessionId, requestId) {
  return path.join(getQueueDir(sessionId), `callback-${safeId(requestId)}.json`);
}

function popCallback(sessionId, requestId) {
  // Only the process that removes the file owns delivery at the timeout boundary.
  const pending = callbackPath(sessionId, requestId);
  const info = readJsonSafe(pending, null);
  if (info) {
    try {
      fs.unlinkSync(pending);
      return info;
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  // Honor requests queued before the upgrade.
  const filePath = path.join(getQueueDir(sessionId), "callbacks.json");
  const all = readJsonSafe(filePath, {});
  const legacy = all?.[requestId];
  if (!legacy) return null;
  delete all[requestId];
  atomicWriteJson(filePath, all);
  return legacy;
}

// ---------------- CLI modes ----------------

function parseCliArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    if (key === "listen" || key === "reply" || key === "stdin") {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = "";
    }
  }
  return flags;
}

function* inboxRecords(inboxPath, offset) {
  if (!fs.existsSync(inboxPath) || fs.statSync(inboxPath).size <= offset) return;
  const fd = fs.openSync(inboxPath, "r");
  try {
    const buf = Buffer.alloc(65536);
    let position = offset;
    let tail = Buffer.alloc(0);
    while (true) {
      const count = fs.readSync(fd, buf, 0, buf.length, position);
      if (!count) return;
      const bytes = Buffer.concat([tail, buf.subarray(0, count)]);
      const base = position - tail.length;
      position += count;
      let start = 0;
      let end;
      while ((end = bytes.indexOf(10, start)) !== -1) {
        const line = bytes.toString("utf8", start, end);
        start = end + 1;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (record?.requestId) yield { record, offset: base + start };
      }
      tail = bytes.subarray(start);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function loadCursor(cursorPath, inboxPath) {
  const data = readJsonSafe(cursorPath, {});
  if (Number.isSafeInteger(data?.offset) && data.offset >= 0) return data.offset;
  if (!Array.isArray(data?.processedIds)) return 0;

  // The old cursor retained only the last 500 IDs, in consumption order.
  const processed = new Set(data.processedIds.map(String));
  let offset = 0;
  for (const entry of inboxRecords(inboxPath, 0)) {
    if (processed.has(String(entry.record.requestId))) offset = entry.offset;
  }
  atomicWriteJson(cursorPath, { offset });
  return offset;
}

function runListenMode(flags) {
  const sessionId = String(flags.session || process.env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (!sessionId) {
    console.error("缺少 --session 且未设置 ANTIGRAVITY_CONVERSATION_ID。");
    process.exit(2);
  }
  const cwd = String(flags.cwd || "").trim();
  const label = String(flags.label || "").trim();
  const queueDir = getQueueDir(sessionId);
  ensureDir(queueDir);
  const inboxPath = path.join(queueDir, "inbox.jsonl");

  const now = new Date().toISOString();
  const sessions = loadSessions();
  const prev = sessions[sessionId] || {};
  sessions[sessionId] = {
    sessionId,
    label: label || prev.label || "",
    cwd: cwd || prev.cwd || "",
    watcherPid: process.pid,
    status: "listening",
    registeredAt: prev.registeredAt || now,
    lastSeenAt: now,
  };
  saveSessions(sessions);

  let finished = false;
  let watcher = null;
  let timer = null;

  const cleanupHandles = () => {
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
      watcher = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const markOfflineAndExit = () => {
    if (finished) return;
    finished = true;
    cleanupHandles();
    try {
      const latest = loadSessions();
      if (latest[sessionId] && latest[sessionId].watcherPid === process.pid) {
        latest[sessionId].status = "offline";
        latest[sessionId].watcherPid = null;
        latest[sessionId].lastSeenAt = new Date().toISOString();
        saveSessions(latest);
      }
    } catch {
      // ignore
    }
    process.exit(0);
  };

  process.on("SIGINT", markOfflineAndExit);
  process.on("SIGTERM", markOfflineAndExit);

  const tryConsumeNext = () => {
    if (finished) return false;
    const cursorPath = path.join(queueDir, "cursor.json");
    const offset = loadCursor(cursorPath, inboxPath);
    const [next] = inboxRecords(inboxPath, offset);
    if (!next) return false;
    const nextMsg = next.record;

    finished = true;
    cleanupHandles();

    atomicWriteJson(cursorPath, { offset: next.offset });

    const latest = loadSessions();
    if (latest[sessionId]) {
      latest[sessionId].status = "busy";
      latest[sessionId].watcherPid = null;
      latest[sessionId].lastSeenAt = new Date().toISOString();
      saveSessions(latest);
    }

    const payload = {
      event: "incoming_message",
      sessionId,
      requestId: nextMsg.requestId,
      from: nextMsg.from || "codex",
      message: nextMsg.message ?? "",
      createdAt: nextMsg.createdAt || null,
      replyHint: `处理完成后请调用 --reply --session "${sessionId}" --request "${nextMsg.requestId}" --file "<utf8-reply-path>" 并重新挂起 --listen`,
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    process.exit(0);
    return true;
  };

  if (tryConsumeNext()) return;

  try {
    watcher = fs.watch(queueDir, () => {
      tryConsumeNext();
    });
  } catch {
    watcher = null;
  }
  timer = setInterval(() => {
    tryConsumeNext();
  }, 500);
}

function readReplyContent(flags) {
  if (typeof flags.file === "string" && flags.file) {
    return fs.readFileSync(flags.file, "utf8");
  }
  if (typeof flags["message-base64"] === "string" && flags["message-base64"]) {
    return Buffer.from(flags["message-base64"], "base64").toString("utf8");
  }
  if (flags.stdin) {
    return fs.readFileSync(0, "utf8");
  }
  if (typeof flags.message === "string") {
    return flags.message;
  }
  return null;
}

function runReplyMode(flags) {
  const sessionId = String(flags.session || process.env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  const requestId = String(flags.request || "").trim();
  if (!sessionId || !requestId) {
    console.error("缺少 --session 或 --request 参数。");
    process.exit(2);
  }
  const reply = readReplyContent(flags);
  if (reply === null) {
    console.error("必须提供 --message、--file、--message-base64 或 --stdin 之一。");
    process.exit(2);
  }
  const now = new Date().toISOString();
  const outboxPath = path.join(getQueueDir(sessionId), "outbox.jsonl");
  appendJsonl(outboxPath, {
    requestId,
    status: "completed",
    reply,
    repliedAt: now,
  });

  const sessions = loadSessions();
  if (sessions[sessionId]) {
    sessions[sessionId].lastSeenAt = now;
    saveSessions(sessions);
  }

  let callbackResult = null;
  const cb = popCallback(sessionId, requestId);
  if (cb?.threadId) {
    const markedReply = `[Antigravity reply | session: ${cb.label || sessionId} | request: ${requestId}]\n${reply}`;
    try {
      const exe = resolveCodexExe();
      const isJs = /\.m?js$/i.test(exe);
      const cmd = isJs ? process.execPath : exe;
      const cmdArgs = isJs
        ? [exe, "queue", "--thread", cb.threadId, "--message", markedReply]
        : ["queue", "--thread", cb.threadId, "--message", markedReply];
      const out = execFileSync(cmd, cmdArgs, {
        windowsHide: true,
        timeout: 30000,
        encoding: "utf8",
      });
      callbackResult = {
        ok: true,
        threadId: cb.threadId,
        output: String(out || "").trim(),
      };
    } catch (err) {
      callbackResult = {
        ok: false,
        threadId: cb.threadId,
        error: err?.message || String(err),
      };
    }
  }

  const output = { status: "replied", sessionId, requestId };
  if (callbackResult) {
    output.callback = callbackResult;
  }
  process.stdout.write(JSON.stringify(output, null, 2) + "\n");
  process.exit(0);
}

// ---------------- MCP Server mode ----------------

const TOOLS = [
  {
    name: "agy_list_sessions",
    description:
      "List registered Antigravity live-window inbox sessions and their status (listening, busy, or offline).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "agy_ask",
    description:
      "Send a message to an active Antigravity live-window inbox session and wait for its reply.",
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
            "Optional Codex Desktop thread UUID. When provided, agy_ask defaults to a 3-second short wait and returns 'queued' immediately so Codex can keep chatting; once Antigravity replies, agy-bridge automatically pushes the reply back into this Codex thread via 'codex.exe queue'.",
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

async function handleToolCall(name, args = {}) {
  if (name === "agy_list_sessions") {
    const sessions = listSessionsWithStatus();
    return { content: [{ type: "text", text: JSON.stringify({ sessions }, null, 2) }] };
  }

  if (name === "agy_ask") {
    const message = typeof args.message === "string" ? args.message : "";
    if (!message.trim()) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: "message 不能为空" }) }],
      };
    }
    const resolved = resolveSession({
      sessionId: args.sessionId,
      cwd: args.cwd,
      label: args.label,
    });
    if (resolved.error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ error: resolved.error, available: resolved.available || [] }, null, 2),
          },
        ],
      };
    }
    const target = resolved.session;
    if (target.effectiveStatus === "offline") {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                error: `目标 Antigravity 会话 (${target.sessionId}) 当前处于 offline 状态。请在对应 Antigravity 窗口执行 /agy-inbox（或开启收件箱监听）后再试。`,
                session: target,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    const requestId = `req_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const from = typeof args.from === "string" && args.from.trim() ? args.from.trim() : "codex";
    const callbackCodexThread =
      typeof args.callbackCodexThread === "string" ? args.callbackCodexThread.trim() : "";
    const defaultTimeout = callbackCodexThread ? 3 : 120;
    const timeoutSeconds = clampTimeout(args.timeoutSeconds, defaultTimeout);

    const imagePaths = materializeImages(args.images, path.join(getBridgeRoot(), "uploads"));
    const finalMessage = appendImagePathsToMessage(message, imagePaths);

    appendJsonl(path.join(getQueueDir(target.sessionId), "inbox.jsonl"), {
      requestId,
      from,
      message: finalMessage,
      createdAt: new Date().toISOString(),
    });

    const result = timeoutSeconds > 0 ? await waitForReply(target.sessionId, requestId, timeoutSeconds) : null;
    if (result) {
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }

    if (callbackCodexThread || timeoutSeconds === 0) {
      const queuedPayload = { status: "queued", sessionId: target.sessionId, requestId };
      if (callbackCodexThread) {
        atomicWriteJson(callbackPath(target.sessionId, requestId), {
          threadId: callbackCodexThread,
          label: target.label || "",
        });
        const raced = await waitForReply(target.sessionId, requestId, 0);
        if (raced && popCallback(target.sessionId, requestId)) {
          return { content: [{ type: "text", text: JSON.stringify(raced, null, 2) }] };
        }
        queuedPayload.callbackCodexThread = callbackCodexThread;
        queuedPayload.note =
          "Antigravity is working in the background. When finished, the reply will be pushed back into this Codex thread automatically via codex queue; you can keep chatting.";
      }
      return { content: [{ type: "text", text: JSON.stringify(queuedPayload, null, 2) }] };
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "timeout",
              sessionId: target.sessionId,
              requestId,
              hint: "Call agy_wait with this sessionId and requestId; do not resend.",
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === "agy_wait") {
    const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    const requestId = typeof args.requestId === "string" ? args.requestId.trim() : "";
    if (!sessionId || !requestId) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: "sessionId 和 requestId 均不能为空" }) }],
      };
    }
    const timeoutSeconds = clampTimeout(args.timeoutSeconds, 120);
    const result = await waitForReply(sessionId, requestId, timeoutSeconds);
    if (result) {
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "pending",
              sessionId,
              requestId,
              hint: "Reply not ready yet; call agy_wait again.",
            },
            null,
            2
          ),
        },
      ],
    };
  }

  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool: ${name}` }) }],
  };
}

function startMcpServer() {
  let framingMode = null; // "lsp" | "ndjson"
  let inBuf = Buffer.alloc(0);

  const sendMessage = (msg) => {
    const json = JSON.stringify(msg);
    if (framingMode === "lsp") {
      const body = Buffer.from(json, "utf8");
      const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
      process.stdout.write(Buffer.concat([header, body]));
    } else {
      process.stdout.write(json + "\n");
    }
  };

  const handleRequest = async (req) => {
    if (!req || typeof req !== "object") return;
    const { id, method, params } = req;
    const hasId = id !== undefined && id !== null;

    if (method === "notifications/initialized" || method === "initialized") {
      return;
    }

    try {
      if (method === "initialize") {
        const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion.trim() : "";
        const protocolVersion = requested || DEFAULT_PROTOCOL_VERSION;
        if (hasId) {
          sendMessage({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "agy-bridge", version: "1.0.0" },
            },
          });
        }
        return;
      }

      if (method === "ping") {
        if (hasId) sendMessage({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      if (method === "tools/list") {
        if (hasId) sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
        return;
      }

      if (method === "tools/call") {
        const result = await handleToolCall(params?.name, params?.arguments || {});
        if (hasId) sendMessage({ jsonrpc: "2.0", id, result });
        return;
      }

      if (hasId) {
        sendMessage({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    } catch (err) {
      if (hasId) {
        sendMessage({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: err?.message || String(err) },
        });
      }
    }
  };

  const drainBuffer = () => {
    while (inBuf.length > 0) {
      if (framingMode === null) {
        const preview = inBuf.slice(0, Math.min(inBuf.length, 64)).toString("ascii");
        if (/^Content-Length:/i.test(preview)) {
          framingMode = "lsp";
        } else if (preview.trimStart().startsWith("{")) {
          framingMode = "ndjson";
        } else if (inBuf.includes(10)) {
          framingMode = "ndjson";
        } else {
          return;
        }
      }

      if (framingMode === "lsp") {
        const sepIdx = inBuf.indexOf("\r\n\r\n");
        const lfIdx = inBuf.indexOf("\n\n");
        let headerEnd = -1;
        let sepLen = 0;
        if (sepIdx !== -1 && (lfIdx === -1 || sepIdx < lfIdx)) {
          headerEnd = sepIdx;
          sepLen = 4;
        } else if (lfIdx !== -1) {
          headerEnd = lfIdx;
          sepLen = 2;
        }
        if (headerEnd === -1) return;

        const headerStr = inBuf.slice(0, headerEnd).toString("ascii");
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          inBuf = inBuf.slice(headerEnd + sepLen);
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        const totalNeed = headerEnd + sepLen + length;
        if (inBuf.length < totalNeed) return;

        const bodyStr = inBuf.slice(headerEnd + sepLen, totalNeed).toString("utf8");
        inBuf = inBuf.slice(totalNeed);
        try {
          handleRequest(JSON.parse(bodyStr));
        } catch {
          // ignore malformed JSON
        }
      } else {
        const nlIdx = inBuf.indexOf(10);
        if (nlIdx === -1) return;
        const line = inBuf.slice(0, nlIdx).toString("utf8").trim();
        inBuf = inBuf.slice(nlIdx + 1);
        if (!line) continue;
        try {
          handleRequest(JSON.parse(line));
        } catch {
          // ignore malformed JSON
        }
      }
    }
  };

  process.stdin.on("data", (chunk) => {
    inBuf = inBuf.length > 0 ? Buffer.concat([inBuf, chunk]) : chunk;
    drainBuffer();
  });

  process.stdin.on("end", () => {
    process.exit(0);
  });
}

const flags = parseCliArgs(process.argv.slice(2));
if (flags.listen) {
  runListenMode(flags);
} else if (flags.reply) {
  runReplyMode(flags);
} else {
  startMcpServer();
}
