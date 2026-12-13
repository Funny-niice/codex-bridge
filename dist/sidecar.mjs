import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cleanUploads } from "./shared.mjs";
import { atomicWriteJson, readJsonSafe, sidecarPath, notifyCodex } from "./agy-mcp-server.mjs";

const gemini = path.join(os.homedir(), ".gemini");
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const idle = "RUN_STATE_IDLE";

async function api(method, body) {
  const { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: token } = process.env;
  if (!address || !token) throw Error("Start via Antigravity Sidecars");
  const response = await fetch("http://" + address + "/product.v1.ConversationService/" + method, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(6000),
    headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-antigravity-csrf-token": token },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw Error(method + " HTTP " + response.status);
  return response.json();
}

async function discover() {
  const sessions = [];
  let pageToken;
  do {
    const page = await api("ListConversations", { pageToken, pageSize: 100 });
    for (const c of page.conversations || []) {
      if (!uuid.test(c.id) || !c.state?.runState) continue;
      const project = c.metadata?.projectId;
      let cwd = "";
      if (uuid.test(project)) {
        const config = readJsonSafe(path.join(gemini, "config", "projects", project + ".json"));
        const resource = config?.projectResources?.resources?.[0];
        const uri = resource?.folderUri || resource?.gitFolder?.folderUri;
        if (uri?.startsWith("file:")) {
          try { cwd = fileURLToPath(uri); } catch { /* non-local workspace */ }
        }
      }
      sessions.push({
        sessionId: c.id, cwd, label: c.annotations?.title || path.basename(cwd) || c.id.slice(0, 8),
        lastSeenAt: c.state.updateTime, status: c.state.runState === idle ? "listening" : "busy",
      });
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  return sessions;
}

async function runState(conversationId) {
  const data = await api("GetConversation", { conversationId });
  return (data.conversation || data).state?.runState;
}

export function resolveLanguageServer(env = process.env) {
  const override = env.ANTIGRAVITY_LANGUAGE_SERVER?.trim();
  const roots = [
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs"),
    env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"],
  ];
  const candidates = override ? [override] : roots.filter(Boolean).map(root =>
    path.join(root, "Antigravity", "resources", "bin", "language_server.exe"));
  const exe = candidates.find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!exe) throw Error("未找到 language_server.exe，请检查 ANTIGRAVITY_LANGUAGE_SERVER");
  return exe;
}

async function send(id, message, exe) {
  await promisify(execFile)(exe, ["agentapi", "send-message", "--as-user", id, message],
    { windowsHide: true, timeout: 15000 });
}

// Advance only over complete lines. Never expose thinking, tool output or another user's turn.
export function scanReply(file, tracker, requestId) {
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (size < tracker.offset) throw Error("会话日志已截断");
  if (size === tracker.offset) return;
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(size - tracker.offset, 8 * 1024 * 1024));
    const bytes = fs.readSync(fd, buf, 0, buf.length, tracker.offset);
    const end = buf.lastIndexOf(10, bytes - 1) + 1;
    if (!end && bytes === 8 * 1024 * 1024) throw Error("会话日志单行过长");
    for (const line of buf.toString("utf8", 0, end).split("\n")) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { throw Error("无法识别会话日志"); }
      if (row.type === "USER_INPUT") {
        if (tracker.matched) throw Error("会话已收到其他输入，无法确认回复归属");
        const input = String(row.content).replace(/^<USER_REQUEST>\s*/, "");
        tracker.matched = input.startsWith("[Bridge request: " + requestId + "]");
      } else if (tracker.matched && row.type === "PLANNER_RESPONSE") {
        tracker.reply = row.status === "DONE" && !row.tool_calls?.length && typeof row.content === "string"
          ? row.content.trim() : "";
      }
    }
    tracker.offset += end;
  } finally {
    fs.closeSync(fd);
  }
}

export async function deliver(job, jobFile, log, state = runState, dispatch = send, pause = sleep) {
  const { sessionId, requestId } = job;
  const deadline = Date.parse(job.createdAt) + 3600000;
  let candidate;
  while (Date.now() < deadline) {
    let status;
    try {
      status = await state(sessionId);
    } catch {
      // Transient service outages must not discard an already dispatched turn.
      await pause(2000);
      continue;
    }
    if (job.offset == null) {
      if (status !== idle) { await pause(1500); continue; }
      job.offset = fs.statSync(log, { throwIfNoEntry: false })?.size ?? 0;
      job.phase = "prepared";
      atomicWriteJson(jobFile, job);
    }
    // Only prepared jobs are known not to have started the external command.
    // Older jobs with an offset but no phase may already have been delivered.
    if (job.phase === "prepared") {
      scanReply(log, job, requestId);
      if (job.matched) {
        job.phase = "sent";
        atomicWriteJson(jobFile, job);
        continue;
      }
      const size = fs.statSync(log, { throwIfNoEntry: false })?.size ?? 0;
      if (status !== idle || size !== job.offset) { await pause(1000); continue; }
      const exe = dispatch === send ? resolveLanguageServer() : undefined;
      job.phase = "dispatching";
      job.started = Date.now();
      atomicWriteJson(jobFile, job);
      try {
        await dispatch(sessionId, "[Bridge request: " + requestId + "]\n" + job.message, exe);
        job.phase = "sent";
      } catch {
        // A timeout does not prove rejection. Allow the transcript to catch up.
      }
      atomicWriteJson(jobFile, job);
    } else {
      scanReply(log, job, requestId);
      // Require two idle observations so a late tool step can invalidate an interim reply.
      if (status === idle && job.reply && fs.statSync(log).size === job.offset) {
        if (candidate === job.offset) return job.reply;
        candidate = job.offset;
      } else {
        candidate = undefined;
      }
      if (!job.matched && Date.now() - job.started > 60000) throw Error("未识别请求标记，请检查原会话");
    }
    await pause(1000);
  }
  throw Error("等待会话超时，请检查原会话");
}

async function processJob(job, file, sessions) {
  const { sessionId, requestId } = job;
  const result = sidecarPath("results", requestId + ".json");
  if (!fs.existsSync(result)) {
    let outcome;
    try {
      if (!sessions.some(s => s.sessionId === sessionId)) throw Error("会话已不可用");
      const log = path.join(gemini, "antigravity", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
      const reply = await deliver(job, file, log);
      outcome = { status: "completed", reply };
    } catch (err) {
      outcome = { status: "failed", error: err.code ? "Sidecar 读取失败，请检查会话" : err.message };
    }
    atomicWriteJson(result, { ...outcome, requestId, sessionId, repliedAt: new Date().toISOString() });
  }
  const saved = readJsonSafe(result);
  await notifyCodex(sessionId, requestId, saved.reply || saved.error);
  fs.unlinkSync(file);
}

async function main() {
  // A Windows named pipe releases automatically even after forced termination.
  const key = createHash("sha256").update(sidecarPath().toLowerCase()).digest("hex");
  const guard = net.createServer(socket => socket.destroy());
  guard.on("error", err => process.exit(err.code === "EADDRINUSE" ? 0 : 1));
  await new Promise(resolve => guard.listen("\\\\.\\pipe\\agy-bridge-" + key, resolve));
  const requests = sidecarPath("requests");
  fs.mkdirSync(requests, { recursive: true });
  const active = new Set();
  let nextCleanup = 0;
  let sessions = [], refreshed = 0, lastSuccess = Date.now();
  for (;;) {
    if (Date.now() - refreshed >= 10000) {
      try {
        sessions = await discover();
        refreshed = lastSuccess = Date.now();
        atomicWriteJson(sidecarPath("status.json"), { pid: process.pid, updated: refreshed, sessions });
      } catch {
        if (Date.now() - lastSuccess >= 30000) process.exit(1);
        await sleep(2000);
        continue;
      }
    }
    if (Date.now() >= nextCleanup) {
      cleanUploads(sidecarPath("results"));
      nextCleanup = Date.now() + 86400000;
    }
    for (const name of fs.readdirSync(requests).sort()) {
      if (!/^direct_\d+_[a-f0-9]+\.json$/.test(name)) continue;
      const file = path.join(requests, name);
      const job = readJsonSafe(file);
      if (!uuid.test(job?.sessionId) || name !== job.requestId + ".json" || active.has(job.sessionId)) continue;
      active.add(job.sessionId);
      processJob(job, file, sessions).catch(() => console.error("Bridge job storage error"))
        .finally(() => active.delete(job.sessionId));
    }
    await sleep(500);
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
