#!/usr/bin/env node
/**
 * Codex Desktop Bridge — Zero-dependency MCP Stdio Server
 *
 * Bridges Antigravity to live OpenAI Codex Desktop sessions per workspace via:
 *   1. `codex.exe queue --thread <uuid> --message "[Antigravity request: <reqId>]\n..."`
 *   2. Read-only tailing of `~/.codex/sessions/.../*<uuid>.jsonl` (never acquires writer lock)
 */

import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const THREADS_FILE = path.join(PLUGIN_ROOT, "threads.json");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

// In-memory state
let cachedCodexExe = null;
// Map<threadIdLower, { requestId, threadId, cwd, startedAt }>
const pendingRequests = new Map();

function getCodexHome() {
  return process.env.CODEX_HOME
    ? path.resolve(process.env.CODEX_HOME)
    : path.join(os.homedir(), ".codex");
}

function normalizePathKey(p) {
  if (!p || typeof p !== "string") return "";
  const resolved = path.resolve(p.trim()).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function validateUuid(value, fieldName) {
  if (typeof value !== "string" || !UUID_RE.test(value.trim())) {
    throw new Error(`${fieldName} must be a valid UUID`);
  }
  return value.trim().toLowerCase();
}

function clampTimeout(value, fallback = 120) {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(0, Math.min(150, n));
}

function getSshTarget() {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--ssh-target" && i + 1 < argv.length) {
      return argv[i + 1].trim();
    }
    if (argv[i].startsWith("--ssh-target=")) {
      return argv[i].slice("--ssh-target=".length).trim();
    }
  }
  return (process.env.CODEX_BRIDGE_SSH_TARGET || "").trim();
}

function buildWaitCommand(threadId, requestId, timeoutSeconds = 600) {
  const sshTarget = getSshTarget();
  if (sshTarget) {
    const runCmdPath = path.join(__dirname, "run.cmd");
    if (process.platform === "win32" && fs.existsSync(runCmdPath)) {
      return `ssh -o BatchMode=yes ${sshTarget} "${runCmdPath}" --ssh-target ${sshTarget} --wait --thread ${threadId} --request-id ${requestId} --timeout ${timeoutSeconds}`;
    }
    return `ssh -o BatchMode=yes ${sshTarget} node "${__filename}" --ssh-target ${sshTarget} --wait --thread ${threadId} --request-id ${requestId} --timeout ${timeoutSeconds}`;
  }
  return `node "${__filename}" --wait --thread ${threadId} --request-id ${requestId} --timeout ${timeoutSeconds}`;
}

// ---------------------------------------------------------------------------
// Thread bindings persistence (threads.json)
// ---------------------------------------------------------------------------

async function loadBindings() {
  try {
    const raw = await fsp.readFile(THREADS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.bindings === "object" && parsed.bindings !== null) {
      return parsed.bindings;
    }
  } catch (err) {
    if (err.code !== "ENOENT") {
      process.stderr.write(`[codex-bridge] failed reading threads.json: ${err.message}\n`);
    }
  }
  return {};
}

async function saveBindings(bindings) {
  const payload = JSON.stringify({ bindings }, null, 2) + "\n";
  const tmp = `${THREADS_FILE}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, payload, "utf8");
  await fsp.rename(tmp, THREADS_FILE);
}

function findBindingForCwd(bindings, cwd) {
  const targetKey = normalizePathKey(cwd);
  if (!targetKey) return null;

  let best = null;
  for (const [storedPath, entry] of Object.entries(bindings)) {
    if (!entry || !entry.threadId) continue;
    const key = normalizePathKey(storedPath);
    if (!key) continue;

    if (targetKey === key) {
      return {
        matchedPath: storedPath,
        exact: true,
        threadId: entry.threadId.toLowerCase(),
        label: entry.label || path.basename(storedPath),
      };
    }

    const prefix = key + path.sep;
    if (targetKey.startsWith(prefix)) {
      if (!best || key.length > best.keyLen) {
        best = {
          keyLen: key.length,
          matchedPath: storedPath,
          exact: false,
          threadId: entry.threadId.toLowerCase(),
          label: entry.label || path.basename(storedPath),
        };
      }
    }
  }
  if (!best) return null;
  const { keyLen, ...rest } = best;
  return rest;
}

// ---------------------------------------------------------------------------
// Locate OpenAI Codex Desktop executable (codex.exe)
// ---------------------------------------------------------------------------

async function resolveCodexExe(forceRefresh = false) {
  if (process.env.CODEX_EXE) {
    if (fs.existsSync(process.env.CODEX_EXE)) return process.env.CODEX_EXE;
    throw new Error(`CODEX_EXE not found: ${process.env.CODEX_EXE}`);
  }
  if (!forceRefresh && cachedCodexExe && fs.existsSync(cachedCodexExe)) {
    return cachedCodexExe;
  }

  if (process.platform === "win32") {
    // Prefer user-writable copy (~/.codex/bin/codex.exe) so OpenSSH sessions avoid WindowsApps spawn EPERM
    const localCopy = path.join(getCodexHome(), "bin", "codex.exe");
    if (fs.existsSync(localCopy)) {
      cachedCodexExe = localCopy;
      return localCopy;
    }

    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation",
      ],
      { windowsHide: true, timeout: 15000 }
    );
    const installLoc = stdout.trim();
    if (!installLoc) {
      throw new Error("Codex Desktop app package (OpenAI.Codex) was not found.");
    }
    const exePath = path.join(installLoc, "app", "resources", "codex.exe");
    if (!fs.existsSync(exePath)) {
      throw new Error(`Codex executable not found at: ${exePath}`);
    }
    cachedCodexExe = exePath;
    return exePath;
  }

  // Fallback for non-Windows
  cachedCodexExe = "codex";
  return cachedCodexExe;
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
      fs.mkdirSync(uploadDir, { recursive: true });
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

async function enqueueMessage(threadId, requestId, message) {
  const markedMessage = `[Antigravity request: ${requestId}]\n${message}`;
  let exe = await resolveCodexExe(false);
  try {
    const res = await execFileAsync(
      exe,
      ["queue", "--thread", threadId, "--message", markedMessage],
      { windowsHide: true, timeout: 30000 }
    );
    return (res.stdout || res.stderr || "").trim();
  } catch (err) {
    if (err.code === "ENOENT") {
      exe = await resolveCodexExe(true);
      const res = await execFileAsync(
        exe,
        ["queue", "--thread", threadId, "--message", markedMessage],
        { windowsHide: true, timeout: 30000 }
      );
      return (res.stdout || res.stderr || "").trim();
    }
    const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join(" | ").trim();
    const hint =
      err.code === "EPERM" && exe.toLowerCase().includes("windowsapps")
        ? " (OpenSSH cannot spawn WindowsApps directly; copy codex.exe to ~/.codex/bin/codex.exe or set CODEX_EXE)"
        : "";
    throw new Error(`codex.exe queue failed: ${detail}${hint}`);
  }
}

// ---------------------------------------------------------------------------
// Session JSONL discovery & read-only ReplyTracker (ported from codex-reply.py)
// ---------------------------------------------------------------------------

async function walkJsonlFiles(dir, out = []) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      await walkJsonlFiles(full, out);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".jsonl")) {
      out.push(full);
    }
  }
  return out;
}

async function findSessionFile(threadId) {
  const sessionsDir = path.join(getCodexHome(), "sessions");
  const allFiles = await walkJsonlFiles(sessionsDir);
  const idLower = threadId.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match both `<prefix>-<threadId>.jsonl` and rotated `<prefix>-<threadId>_<segmentUuid>.jsonl`
  const nameRe = new RegExp(`(?:^|-)${idLower}(?:_[^.]+)?\\.jsonl$`, "i");
  const matches = allFiles.filter((f) => nameRe.test(path.basename(f)));
  if (matches.length === 0) {
    throw new Error(
      `No session JSONL file found for thread ${threadId} under ${sessionsDir}. Check the thread ID and ensure Codex Desktop has created this session.`
    );
  }
  if (matches.length === 1) return matches[0];
  // Pick the most recently modified rollout file when a thread spans multiple rollover files
  let best = matches[0];
  let bestMtime = -1;
  for (const f of matches) {
    try {
      const st = await fsp.stat(f);
      if (st.mtimeMs > bestMtime) {
        bestMtime = st.mtimeMs;
        best = f;
      }
    } catch {
      // ignore
    }
  }
  return best;
}

function extractJsonStringField(chunk, fieldName) {
  const token = `"${fieldName}":"`;
  const idx = chunk.indexOf(token);
  if (idx === -1) return null;
  let i = idx + token.length;
  let raw = '"';
  while (i < chunk.length) {
    const ch = chunk[i];
    if (ch === "\\" && i + 1 < chunk.length) {
      raw += ch + chunk[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"') {
      raw += '"';
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    }
    raw += ch;
    i += 1;
  }
  return null;
}

async function readSessionMetaSummary(filePath) {
  const fh = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8");
    const firstNewline = head.indexOf("\n");
    const slice = firstNewline >= 0 ? head.slice(0, firstNewline) : head;

    const base = path.basename(filePath, ".jsonl");
    const uuidMatch = base.match(/(?:^|-)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]+)?$/i);
    const sessionId =
      extractJsonStringField(slice, "session_id") ||
      extractJsonStringField(slice, "id") ||
      (uuidMatch ? uuidMatch[1].toLowerCase() : null);

    return {
      threadId: sessionId ? sessionId.toLowerCase() : null,
      cwd: extractJsonStringField(slice, "cwd"),
      originator: extractJsonStringField(slice, "originator"),
      createdAt: extractJsonStringField(slice, "timestamp"),
      filePath,
    };
  } finally {
    await fh.close();
  }
}

async function loadSessionIndexNames() {
  const indexPath = path.join(getCodexHome(), "session_index.jsonl");
  const names = new Map();
  let raw;
  try {
    raw = await fsp.readFile(indexPath, "utf8");
  } catch {
    return names;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      const id = String(obj.id || obj.thread_id || obj.threadId || "").trim().toLowerCase();
      const rawName = obj.thread_name ?? obj.threadName ?? obj.name;
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (id && name) {
        names.set(id, name);
      }
    } catch {
      // ignore malformed lines
    }
  }
  return names;
}

async function discoverRecentSessions(filterCwd = null, limit = 20) {
  const sessionsDir = path.join(getCodexHome(), "sessions");
  const [files, threadNames] = await Promise.all([
    walkJsonlFiles(sessionsDir),
    loadSessionIndexNames(),
  ]);
  const withStat = [];
  for (const f of files) {
    try {
      const st = await fsp.stat(f);
      withStat.push({ path: f, mtimeMs: st.mtimeMs });
    } catch {
      // ignore vanished files
    }
  }
  withStat.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const filterKey = filterCwd ? normalizePathKey(filterCwd) : "";
  const scanCap = filterKey ? Math.min(withStat.length, 200) : Math.min(withStat.length, Math.max(limit * 3, 60));
  const results = [];
  const seenThreads = new Set();

  for (let i = 0; i < scanCap; i++) {
    const item = withStat[i];
    try {
      const meta = await readSessionMetaSummary(item.path);
      if (!meta.threadId || seenThreads.has(meta.threadId)) continue;
      if (filterKey) {
        const metaKey = normalizePathKey(meta.cwd || "");
        const matched =
          metaKey === filterKey ||
          (metaKey && filterKey.startsWith(metaKey + path.sep)) ||
          (metaKey && metaKey.startsWith(filterKey + path.sep));
        if (!matched) continue;
      }
      seenThreads.add(meta.threadId);
      results.push({
        threadId: meta.threadId,
        threadName: threadNames.get(meta.threadId) || "",
        cwd: meta.cwd || "",
        originator: meta.originator || "",
        lastModified: new Date(item.mtimeMs).toISOString(),
        createdAt: meta.createdAt || "",
      });
      if (results.length >= limit) break;
    } catch {
      // ignore unreadable file
    }
  }
  return results;
}

class ReplyTracker {
  constructor(threadId, requestId = null, turnId = null) {
    this.threadId = threadId;
    this.requestId = requestId;
    this.turnId = turnId;
    this.currentTurn = null;
    this.finalText = "";
  }

  result(status, fields = {}) {
    return {
      status,
      thread_id: this.threadId,
      request_id: this.requestId,
      turn_id: this.turnId,
      ...fields,
    };
  }

  feed(record) {
    if (!record || typeof record !== "object") return null;
    const payload = record.payload && typeof record.payload === "object" ? record.payload : {};
    const kind = record.type;
    const event = payload.type;

    if (kind === "turn_context" || (kind === "event_msg" && event === "task_started")) {
      this.currentTurn =
        payload.turn_id ||
        (payload.turn_attribution && payload.turn_attribution.turn_id) ||
        this.currentTurn;
    }

    if (kind === "response_item" && event === "message") {
      const turnId =
        (payload.internal_chat_message_metadata_passthrough &&
          payload.internal_chat_message_metadata_passthrough.turn_id) ||
        this.currentTurn;

      const content = Array.isArray(payload.content) ? payload.content : [];
      const text = content
        .filter((part) => part && (part.type === "input_text" || part.type === "output_text"))
        .map((part) => part.text || "")
        .join("\n");

      if (payload.role === "user" && this.requestId) {
        const marker = `[Antigravity request: ${this.requestId}]`;
        if (text.trimStart().startsWith(marker)) {
          if (!turnId) {
            throw new Error("Request found without a turn ID; unsupported log format");
          }
          if (this.turnId && this.turnId !== turnId) {
            throw new Error("Request ID was reused across turns");
          }
          this.turnId = turnId;
        }
      }

      if (
        this.turnId &&
        turnId === this.turnId &&
        payload.role === "assistant" &&
        payload.phase === "final_answer"
      ) {
        this.finalText = text;
      }
    }

    if (kind === "event_msg" && this.turnId) {
      const eventTurn = payload.turn_id || this.currentTurn;
      if (eventTurn !== this.turnId) return null;
      if (event === "task_complete") {
        const reply =
          typeof payload.last_agent_message === "string"
            ? payload.last_agent_message
            : this.finalText;
        return this.result("completed", { reply });
      }
      if (event === "turn_aborted" || event === "task_failed") {
        return this.result("failed", {
          error: payload.reason || payload.message || event,
        });
      }
    }

    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForReply(filePath, tracker, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let currentFile = filePath;
  let offset = 0;
  let leftover = Buffer.alloc(0);
  const readBuf = Buffer.alloc(65536);
  let lastRolloverCheck = Date.now();

  let fh = await fsp.open(currentFile, "r");
  try {
    while (true) {
      const st = await fh.stat();
      if (st.size < offset) {
        throw new Error("Session log was truncated; retry waiting without resending");
      }

      let progressed = false;
      while (offset < st.size) {
        const toRead = Math.min(readBuf.length, st.size - offset);
        const { bytesRead } = await fh.read(readBuf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        progressed = true;

        const combined =
          leftover.length > 0
            ? Buffer.concat([leftover, readBuf.subarray(0, bytesRead)])
            : readBuf.subarray(0, bytesRead);

        let lineStart = 0;
        for (let i = 0; i < combined.length; i++) {
          if (combined[i] === 0x0a) {
            const lineStr = combined.subarray(lineStart, i).toString("utf8").trim();
            lineStart = i + 1;
            if (lineStr) {
              let rec;
              try {
                rec = JSON.parse(lineStr);
              } catch {
                continue;
              }
              const res = tracker.feed(rec);
              if (res) return res;
            }
          }
        }
        leftover =
          lineStart < combined.length
            ? Buffer.from(combined.subarray(lineStart))
            : Buffer.alloc(0);
      }

      if (progressed) continue;

      if (Date.now() - lastRolloverCheck >= 2000) {
        lastRolloverCheck = Date.now();
        try {
          const latestFile = await findSessionFile(tracker.threadId);
          if (latestFile && latestFile !== currentFile) {
            const nextFh = await fsp.open(latestFile, "r");
            await fh.close();
            currentFile = latestFile;
            fh = nextFh;
            offset = 0;
            leftover = Buffer.alloc(0);
            continue;
          }
        } catch {
          // ignore transient discovery errors while polling
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return tracker.result("timeout", {
          error:
            "No completed reply yet. Keep the Codex Desktop session open and call codex_wait with the same request_id; do NOT resend via codex_ask.",
        });
      }
      await sleep(Math.min(400, remaining));
    }
  } finally {
    await fh.close();
  }
}

// ---------------------------------------------------------------------------
// Tool resolution helpers
// ---------------------------------------------------------------------------

async function resolveTargetThread({ cwd, threadId }) {
  if (threadId) {
    return {
      threadId: validateUuid(threadId, "threadId"),
      source: "explicit",
      matchedPath: cwd || null,
    };
  }
  if (!cwd) {
    throw new Error("Either `cwd` (workspace path) or `threadId` must be provided.");
  }
  const bindings = await loadBindings();
  const match = findBindingForCwd(bindings, cwd);
  if (match) {
    return {
      threadId: match.threadId,
      source: match.exact ? "binding_exact" : "binding_parent",
      matchedPath: match.matchedPath,
      label: match.label,
    };
  }
  const candidates = await discoverRecentSessions(cwd, 5);
  return {
    threadId: null,
    source: "unbound",
    candidates,
  };
}

// ---------------------------------------------------------------------------
// MCP Tool definitions & handlers
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "codex_ask",
    description:
      "Send a message to the live OpenAI Codex Desktop session bound to a project (via `codex.exe queue`) without shell quoting bugs or thread-store lock conflicts. Defaults to a 3s short wait so long Codex turns return `status: 'queued'` + `wait_command` immediately without blocking the user chat; launch `wait_command` via `run_command` (WaitMsBeforeAsync: 500) to wait asynchronously in the background and auto-wake on completion, or call `codex_wait` with the returned request_id. Never resend on 'queued', 'timeout', or 'in_flight'.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description:
            "Absolute project/workspace directory path used to look up the bound Codex Desktop threadId in threads.json.",
        },
        threadId: {
          type: "string",
          description:
            "Optional explicit Codex Desktop thread UUID. Overrides cwd binding when provided.",
        },
        message: {
          type: "string",
          description: "The prompt/task to send to Codex Desktop.",
        },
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
        timeoutSeconds: {
          type: "number",
          description:
            "Seconds to wait synchronously before returning (default 3 for non-blocking chat; 0 returns immediately after enqueue; max 150 for blocking wait).",
        },
        force: {
          type: "boolean",
          description:
            "Set true only if you intentionally want to enqueue a new request even though a previous request_id for this thread is still in-flight.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "codex_wait",
    description:
      "Check or wait read-only for a previously queued Codex Desktop request without resending the prompt. Use timeoutSeconds=0 for an instant non-blocking status check, or run the returned `wait_command` in a background task so the user can keep chatting while waiting.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute project/workspace directory path (used to resolve bound threadId).",
        },
        threadId: {
          type: "string",
          description: "Optional explicit Codex Desktop thread UUID.",
        },
        requestId: {
          type: "string",
          description:
            "The request_id returned by `codex_ask`. Optional if this MCP server still holds the last pending request_id for the thread.",
        },
        timeoutSeconds: {
          type: "number",
          description: "Seconds to wait (default 120, max 150; 0 checks once immediately).",
        },
      },
    },
  },
  {
    name: "codex_list_threads",
    description:
      "List all saved workspace-to-thread bindings from threads.json and discover recent Codex Desktop sessions from ~/.codex/sessions/ (optionally filtered by cwd).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Optional workspace path to filter discovered Codex Desktop sessions.",
        },
        limit: {
          type: "number",
          description: "Maximum number of recent discovered sessions to return (default 15, max 50).",
        },
      },
    },
  },
  {
    name: "codex_bind_thread",
    description:
      "Bind or update a project directory (`cwd`) to a specific Codex Desktop `threadId` in threads.json so future `codex_ask` calls automatically target that session.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute project/workspace directory path.",
        },
        threadId: {
          type: "string",
          description: "Codex Desktop session UUID.",
        },
        label: {
          type: "string",
          description: "Optional human-readable label for this project thread.",
        },
      },
      required: ["cwd", "threadId"],
    },
  },
  {
    name: "codex_unbind_thread",
    description: "Remove a saved project-to-thread binding from threads.json.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute project/workspace directory path to unbind.",
        },
      },
      required: ["cwd"],
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === "codex_list_threads") {
    const bindings = await loadBindings();
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));
    const discovered = await discoverRecentSessions(args.cwd || null, limit);
    const boundByThread = new Map();
    for (const [p, b] of Object.entries(bindings)) {
      if (b && b.threadId) boundByThread.set(b.threadId.toLowerCase(), p);
    }
    const annotated = discovered.map((s) => ({
      ...s,
      boundTo: boundByThread.get(s.threadId) || null,
      pendingRequestId: pendingRequests.get(s.threadId)?.requestId || null,
    }));
    return {
      threadsFile: THREADS_FILE,
      codexHome: getCodexHome(),
      bindings,
      discoveredSessions: annotated,
    };
  }

  if (name === "codex_bind_thread") {
    if (!args.cwd || typeof args.cwd !== "string") {
      throw new Error("`cwd` is required.");
    }
    const cleanPath = path.resolve(args.cwd.trim()).replace(/[\\/]+$/, "");
    const tid = validateUuid(args.threadId, "threadId");
    const bindings = await loadBindings();

    // Remove any existing key matching same normalized path
    const targetKey = normalizePathKey(cleanPath);
    for (const existing of Object.keys(bindings)) {
      if (normalizePathKey(existing) === targetKey) {
        delete bindings[existing];
      }
    }

    bindings[cleanPath] = {
      threadId: tid,
      label: (args.label && String(args.label).trim()) || path.basename(cleanPath),
    };
    await saveBindings(bindings);

    let sessionFileFound = false;
    try {
      await findSessionFile(tid);
      sessionFileFound = true;
    } catch {
      sessionFileFound = false;
    }

    return {
      status: "bound",
      cwd: cleanPath,
      thread_id: tid,
      label: bindings[cleanPath].label,
      session_file_found: sessionFileFound,
      threads_file: THREADS_FILE,
    };
  }

  if (name === "codex_unbind_thread") {
    if (!args.cwd || typeof args.cwd !== "string") {
      throw new Error("`cwd` is required.");
    }
    const targetKey = normalizePathKey(args.cwd);
    const bindings = await loadBindings();
    let removed = null;
    for (const existing of Object.keys(bindings)) {
      if (normalizePathKey(existing) === targetKey) {
        removed = { cwd: existing, ...bindings[existing] };
        delete bindings[existing];
      }
    }
    if (removed) {
      await saveBindings(bindings);
    }
    return {
      status: removed ? "unbound" : "not_found",
      removed,
    };
  }

  if (name === "codex_ask") {
    if (typeof args.message !== "string" || !args.message.trim()) {
      throw new Error("`message` must be a non-empty string.");
    }
    const resolved = await resolveTargetThread({ cwd: args.cwd, threadId: args.threadId });
    if (!resolved.threadId) {
      return {
        status: "unbound",
        error: `No Codex thread is bound to "${args.cwd}". Call codex_bind_thread first (or pass an explicit threadId).`,
        candidate_sessions: resolved.candidates,
      };
    }

    const tid = resolved.threadId;
    const sessionFile = await findSessionFile(tid);

    // Guard against accidentally duplicating an already in-flight request
    const existingPending = pendingRequests.get(tid);
    if (existingPending && !args.force) {
      const checkTracker = new ReplyTracker(tid, existingPending.requestId);
      const quickCheck = await waitForReply(sessionFile, checkTracker, 0);
      if (quickCheck.status === "completed" || quickCheck.status === "failed") {
        pendingRequests.delete(tid);
      } else {
        return {
          status: "in_flight",
          thread_id: tid,
          request_id: existingPending.requestId,
          started_at: existingPending.startedAt,
          wait_command: buildWaitCommand(tid, existingPending.requestId),
          error:
            "A previous request on this thread has not completed yet. Run `wait_command` in the background or call codex_wait with this request_id (or pass force: true to enqueue a new message anyway).",
        };
      }
    }

    const requestId = crypto.randomUUID();
    const timeoutSeconds = clampTimeout(args.timeoutSeconds, 3);
    const imagePaths = materializeImages(args.images, path.join(getCodexHome(), "bridge-uploads"));
    const finalMessage = appendImagePathsToMessage(args.message, imagePaths);

    await enqueueMessage(tid, requestId, finalMessage);
    pendingRequests.set(tid, {
      requestId,
      threadId: tid,
      cwd: args.cwd || resolved.matchedPath || null,
      startedAt: new Date().toISOString(),
    });

    if (timeoutSeconds === 0) {
      return {
        status: "queued",
        thread_id: tid,
        request_id: requestId,
        turn_id: null,
        wait_command: buildWaitCommand(tid, requestId),
        binding_source: resolved.source,
        matched_path: resolved.matchedPath || null,
        note: "Message queued to Codex Desktop. Launch `wait_command` via run_command (WaitMsBeforeAsync: 500) to wait in the background without blocking user chat, or call codex_wait later.",
      };
    }

    const tracker = new ReplyTracker(tid, requestId);
    const res = await waitForReply(sessionFile, tracker, timeoutSeconds);
    if (res.status === "completed" || res.status === "failed") {
      pendingRequests.delete(tid);
      return {
        ...res,
        binding_source: resolved.source,
        matched_path: resolved.matchedPath || null,
      };
    }
    return {
      ...res,
      status: timeoutSeconds <= 10 ? "queued" : "timeout",
      wait_command: buildWaitCommand(tid, requestId),
      binding_source: resolved.source,
      matched_path: resolved.matchedPath || null,
      note: "Codex Desktop is still working. Launch `wait_command` via run_command (WaitMsBeforeAsync: 500) so the user can keep chatting while waiting; do NOT resend via codex_ask.",
    };
  }

  if (name === "codex_wait") {
    const resolved = await resolveTargetThread({ cwd: args.cwd, threadId: args.threadId });
    if (!resolved.threadId) {
      return {
        status: "unbound",
        error: `No Codex thread is bound to "${args.cwd}". Provide threadId or bind the workspace first.`,
        candidate_sessions: resolved.candidates,
      };
    }
    const tid = resolved.threadId;
    const reqId = args.requestId
      ? validateUuid(args.requestId, "requestId")
      : pendingRequests.get(tid)?.requestId;
    if (!reqId) {
      throw new Error(
        `No pending requestId found in memory for thread ${tid}. Pass \`requestId\` explicitly.`
      );
    }

    const sessionFile = await findSessionFile(tid);
    const timeoutSeconds = clampTimeout(args.timeoutSeconds, 120);
    const tracker = new ReplyTracker(tid, reqId);
    const res = await waitForReply(sessionFile, tracker, timeoutSeconds);
    if (res.status === "completed" || res.status === "failed") {
      if (pendingRequests.get(tid)?.requestId === reqId) {
        pendingRequests.delete(tid);
      }
      return res;
    }
    return {
      ...res,
      wait_command: buildWaitCommand(tid, reqId),
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 MCP Stdio Transport (supports both NDJSON and Content-Length)
// ---------------------------------------------------------------------------

let transportMode = "ndjson"; // switches to "lsp" if client sends Content-Length headers

function sendMessage(obj) {
  const json = JSON.stringify(obj);
  if (transportMode === "lsp") {
    const byteLen = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  // Notifications have no id
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  try {
    if (method === "initialize") {
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion.trim() : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "codex-bridge",
            version: "1.2.0",
          },
        },
      });
      return;
    }

    if (method === "ping") {
      sendMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOLS },
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        sendMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        });
      } catch (toolErr) {
        sendMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ status: "error", error: toolErr.message }, null, 2),
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    if (id !== undefined) {
      sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (id !== undefined) {
      sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err.message || "Internal error" },
      });
    }
  }
}

let inBuf = Buffer.alloc(0);

function drainBuffer() {
  while (inBuf.length > 0) {
    // Trim leading CR/LF whitespace
    let skip = 0;
    while (skip < inBuf.length && (inBuf[skip] === 0x0d || inBuf[skip] === 0x0a)) {
      skip++;
    }
    if (skip > 0) {
      inBuf = inBuf.subarray(skip);
      if (inBuf.length === 0) break;
    }

    // Check Content-Length header framing
    const probe = inBuf.subarray(0, Math.min(32, inBuf.length)).toString("ascii").toLowerCase();
    if (probe.startsWith("content-length:") || probe.startsWith("content-type:")) {
      transportMode = "lsp";
      const sepIdx = inBuf.indexOf("\r\n\r\n");
      const sepLen = sepIdx !== -1 ? 4 : 2;
      const headerEnd = sepIdx !== -1 ? sepIdx : inBuf.indexOf("\n\n");
      if (headerEnd === -1) break;

      const headerStr = inBuf.subarray(0, headerEnd).toString("ascii");
      const m = headerStr.match(/content-length:\s*(\d+)/i);
      if (!m) {
        inBuf = inBuf.subarray(headerEnd + sepLen);
        continue;
      }
      const bodyLen = parseInt(m[1], 10);
      const totalNeeded = headerEnd + sepLen + bodyLen;
      if (inBuf.length < totalNeeded) break;

      const bodyStr = inBuf.subarray(headerEnd + sepLen, totalNeeded).toString("utf8");
      inBuf = inBuf.subarray(totalNeeded);
      try {
        handleRpc(JSON.parse(bodyStr));
      } catch (e) {
        process.stderr.write(`[codex-bridge] invalid JSON body: ${e.message}\n`);
      }
      continue;
    }

    // Otherwise newline-delimited JSON
    const nlIdx = inBuf.indexOf(0x0a);
    if (nlIdx === -1) break;
    const lineStr = inBuf.subarray(0, nlIdx).toString("utf8").trim();
    inBuf = inBuf.subarray(nlIdx + 1);
    if (!lineStr) continue;
    try {
      handleRpc(JSON.parse(lineStr));
    } catch (e) {
      process.stderr.write(`[codex-bridge] invalid JSON line: ${e.message}\n`);
    }
  }
}

// ---------------------------------------------------------------------------
// Standalone CLI `--wait` mode (for non-blocking Antigravity background tasks)
// ---------------------------------------------------------------------------

async function runWaitCli(argv) {
  let threadId = null;
  let requestId = null;
  let timeoutSeconds = 600;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--wait") continue;
    if (arg === "--ssh-target" && i + 1 < argv.length) {
      i++;
    } else if (arg === "--thread" && i + 1 < argv.length) {
      threadId = argv[++i];
    } else if (arg === "--request-id" && i + 1 < argv.length) {
      requestId = argv[++i];
    } else if (arg === "--timeout" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 86400) {
        throw new Error("--timeout must be a number between 0 and 86400");
      }
      timeoutSeconds = parsed;
    }
  }

  const tid = validateUuid(threadId, "--thread");
  const reqId = validateUuid(requestId, "--request-id");
  const sessionFile = await findSessionFile(tid);
  const tracker = new ReplyTracker(tid, reqId);
  const result = await waitForReply(sessionFile, tracker, timeoutSeconds);
  if (result.status === "timeout") {
    result.wait_command = buildWaitCommand(tid, reqId, timeoutSeconds);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exit(result.status === "completed" ? 0 : 2);
}

if (process.argv.includes("--wait")) {
  runWaitCli(process.argv.slice(2)).catch((err) => {
    process.stdout.write(
      JSON.stringify({ status: "error", error: err.message || String(err) }, null, 2) + "\n"
    );
    process.exit(2);
  });
} else {
  process.stdin.on("data", (chunk) => {
    inBuf = inBuf.length > 0 ? Buffer.concat([inBuf, chunk]) : chunk;
    drainBuffer();
  });

  process.stdin.on("end", () => {
    process.exit(0);
  });
}
