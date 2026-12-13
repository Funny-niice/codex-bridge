import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { deliver, resolveLanguageServer, scanReply } from "../dist/sidecar.mjs";
import { handleToolCall, sidecarPath, atomicWriteJson, notifyCodex } from "../dist/agy-mcp-server.mjs";
import { askAntigravity, buildIndexedList } from "../dingtalk/src/router.mjs";

function fixture(t) {
  const old = process.env.AGY_BRIDGE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-direct-"));
  process.env.AGY_BRIDGE_DIR = root;
  t.after(() => {
    if (old === undefined) delete process.env.AGY_BRIDGE_DIR;
    else process.env.AGY_BRIDGE_DIR = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const job = { requestId: "direct_123_abc", sessionId: randomUUID(), createdAt: new Date().toISOString(), message: "hi" };
  return { job, file: path.join(root, "job.json"), log: path.join(root, "log") };
}

const line = (type, content, extra) => JSON.stringify({ type, content, status: "DONE", ...extra }) + "\n";
const marker = line("USER_INPUT", "<USER_REQUEST>\n[Bridge request: direct_123_abc]\nhi\n</USER_REQUEST>");

test("language server prefers override, then user and system installations", t => {
  const { file } = fixture(t);
  const root = path.dirname(file);
  const env = { LOCALAPPDATA: root, ProgramFiles: path.join(root, "system") };
  const install = dir => {
    const exe = path.join(dir, "Antigravity", "resources", "bin", "language_server.exe");
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "");
    return exe;
  };
  const system = install(env.ProgramFiles);
  assert.equal(resolveLanguageServer(env), system);
  const local = install(path.join(root, "Programs"));
  assert.equal(resolveLanguageServer(env), local);
  env.ANTIGRAVITY_LANGUAGE_SERVER = file;
  assert.throws(() => resolveLanguageServer(env), /ANTIGRAVITY_LANGUAGE_SERVER/);
  fs.writeFileSync(file, "");
  assert.equal(resolveLanguageServer(env), file);
});

test("failed callbacks survive and concurrent retries claim only once", async t => {
  const { job } = fixture(t);
  const previous = process.env.CODEX_EXE;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_EXE;
    else process.env.CODEX_EXE = previous;
  });
  const { sessionId } = job;
  atomicWriteJson(sidecarPath("status.json"), {
    updated: Date.now(), pid: process.pid, sessions: [{ sessionId, status: "listening" }],
  });
  process.env.CODEX_EXE = sidecarPath("fake.mjs");
  const queued = await handleToolCall("agy_ask", {
    sessionId, message: "hi", timeoutSeconds: 0, callbackCodexThread: randomUUID(),
  });
  assert.equal(queued.status, "queued");
  const notify = () => notifyCodex(sessionId, queued.requestId, "answer");
  const record = sidecarPath("callbacks", queued.requestId + ".json");
  assert.equal((await notify()).ok, false);
  const failed = JSON.parse(fs.readFileSync(record));
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /CODEX_EXE/);
  assert.equal(failed.threadId, queued.callbackCodexThread);
  fs.writeFileSync(process.env.CODEX_EXE, "console.log(process.argv.at(-1))");
  const [callback, duplicate] = await Promise.all([notify(), notify()]);
  assert.equal(duplicate, null);
  assert.deepEqual(fs.readdirSync(path.dirname(record)), []);
  assert.equal(callback.ok, true);
  assert.match(callback.output, /answer$/);
  assert.equal(await notifyCodex(sessionId, queued.requestId, "answer"), null);
});

test("recovery only dispatches prepared jobs with no transcript marker", async t => {
  const { job, file, log } = fixture(t);
  for (const [phase, marked] of [["prepared", false], ["prepared", true], ["dispatching", false], ["sent", false]]) {
    const saved = { ...job, phase, offset: 0, started: Date.now() };
    fs.writeFileSync(log, marked ? marker : "");
    let sends = 0;
    const dispatch = async () => {
      sends++;
      assert.equal(JSON.parse(fs.readFileSync(file)).phase, "dispatching");
      fs.appendFileSync(log, marker);
    };
    let ticks = 0;
    const pause = async () => {
      if (++ticks > 5) throw Error("unexpected wait");
      if (ticks === 1) {
        if (!fs.statSync(log).size) fs.appendFileSync(log, marker);
        fs.appendFileSync(log, line("PLANNER_RESPONSE", "done"));
      }
    };
    assert.equal(await deliver(saved, file, log, async () => "RUN_STATE_IDLE", dispatch, pause), "done");
    assert.equal(sends, phase === "prepared" && !marked ? 1 : 0);
  }
});

test("waits for idle, skips history, persists dispatch and resumes without resending", async t => {
  const { job, file, log } = fixture(t);
  fs.writeFileSync(log, marker + line("PLANNER_RESPONSE", "old"));
  let polls = 0;
  const state = async () => ++polls === 1 ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE";
  const dispatch = async (id, message) => {
    assert.equal(id, job.sessionId);
    assert.equal(polls, 2);
    assert.match(message, /^\[Bridge request: direct_123_abc\]/);
    fs.appendFileSync(log, marker);
  };
  await assert.rejects(deliver(job, file, log, state, dispatch, async () => {
    if (fs.existsSync(file)) throw Error("restart");
  }), /restart/);
  fs.appendFileSync(log, line("PLANNER_RESPONSE", "done"));
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.phase, "sent");
  assert.equal(await deliver(saved, file, log, state, assert.fail, async () => {}), "done");
});

test("only complete UTF-8 final text from the marked turn can be forwarded", t => {
  const { job, log } = fixture(t);
  job.offset = 0;
  const bytes = Buffer.from(line("PLANNER_RESPONSE", "完成", { thinking: "private" }));
  const split = bytes.indexOf("完") + 1;
  fs.writeFileSync(log, line("PLANNER_RESPONSE", "other") + marker +
    line("PLANNER_RESPONSE", "working", { tool_calls: [{}] }));
  fs.appendFileSync(log, bytes.subarray(0, split));
  scanReply(log, job, job.requestId);
  assert.equal(job.reply, "");
  fs.appendFileSync(log, bytes.subarray(split));
  scanReply(log, job, job.requestId);
  assert.equal(job.reply, "完成");
  fs.appendFileSync(log, line("USER_INPUT", "another person") + line("PLANNER_RESPONSE", "unrelated"));
  assert.throws(() => scanReply(log, job, job.requestId), /回复归属/);
});

test("direct queue is isolated, ambiguous targets rejected, stale heartbeat goes offline", async t => {
  const { job } = fixture(t);
  const sessions = Array.from({ length: 10 }, () => ({ sessionId: randomUUID(), label: "same", status: "listening" }));
  const info = { sessions, updated: Date.now(), pid: process.pid };
  atomicWriteJson(sidecarPath("status.json"), info);
  const listed = await handleToolCall("agy_list_sessions");
  assert.equal(buildIndexedList(listed, {}).agyLines.length, 8);
  assert.equal(buildIndexedList(listed, {}, { full: true }).agyLines.length, 10);
  assert.match((await handleToolCall("agy_ask", { label: "same", message: "hi" })).error, /sessionId/);
  const sessionId = sessions[0].sessionId;
  const queued = await handleToolCall("agy_ask", { sessionId, message: job.message, timeoutSeconds: 0 });
  assert.equal(queued.status, "queued");
  assert.ok(fs.existsSync(sidecarPath("requests", queued.requestId + ".json")));
  assert.ok(!fs.existsSync(path.join(process.env.AGY_BRIDGE_DIR, "queues")));
  atomicWriteJson(sidecarPath("status.json"), { ...info, updated: Date.now() - 31000 });
  assert.equal((await handleToolCall("agy_wait", queued)).status, "offline");
  assert.deepEqual((await handleToolCall("agy_list_sessions")).sessions, []);
  atomicWriteJson(sidecarPath("results", queued.requestId + ".json"), { sessionId, reply: "ok" });
  assert.equal((await handleToolCall("agy_wait", queued)).reply, "ok");
  const server = fileURLToPath(new URL("../dist/agy-mcp-server.mjs", import.meta.url));
  await assert.rejects(askAntigravity(server, { targetSelector: sessionId, message: "hi" }), /未找到/);
});
