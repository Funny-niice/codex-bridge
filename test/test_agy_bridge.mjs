import { materializeImages } from "../dist/shared.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SERVER_PATH = fileURLToPath(new URL("../dist/agy-mcp-server.mjs", import.meta.url));

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-bridge-test-"));
}

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

class McpClient {
  constructor(env) {
    this.proc = spawn(process.execPath, [SERVER_PATH], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buf = "";
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      while (true) {
        const idx = this.buf.indexOf("\n");
        if (idx === -1) break;
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

async function waitUntil(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("Timed out waiting for condition");
}

test("end-to-end MCP ask, listener wakeup, and UTF-8 Chinese reply", async (t) => {
  const bridgeDir = makeTempDir();
  const env = { AGY_BRIDGE_DIR: bridgeDir };
  const sessionId = "conv-e2e-1";

  const listener = spawn(
    process.execPath,
    [SERVER_PATH, "--listen", "--session", sessionId, "--cwd", "D:\\Demo\\App", "--label", "demo"],
    { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }
  );
  let listenerStdout = "";
  listener.stdout.on("data", (d) => {
    listenerStdout += d.toString("utf8");
  });
  const listenerExit = new Promise((resolve) => listener.on("exit", resolve));

  const client = new McpClient(env);
  t.after(() => {
    client.close();
    if (listener.exitCode === null) listener.kill();
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  });

  const init = await client.request("initialize", { protocolVersion: "2024-11-05" });
  assert.equal(init.serverInfo.name, "agy-bridge");

  const tools = await client.request("tools/list");
  assert.deepEqual(
    tools.tools.map((x) => x.name),
    ["agy_list_sessions", "agy_ask", "agy_wait"]
  );

  // Wait for listener to register
  const sessionsRes = await waitUntil(async () => {
    const r = await client.request("tools/call", { name: "agy_list_sessions", arguments: {} });
    const parsed = JSON.parse(r.content[0].text);
    return parsed.sessions.find((s) => s.sessionId === sessionId && s.effectiveStatus === "listening")
      ? parsed
      : null;
  });
  assert.equal(sessionsRes.sessions[0].label, "demo");

  const askPromise = client.request("tools/call", {
    name: "agy_ask",
    arguments: { sessionId, message: "请检查登录接口", timeoutSeconds: 10 },
  });

  const exitCode = await listenerExit;
  assert.equal(exitCode, 0);
  const wakeup = JSON.parse(listenerStdout);
  assert.equal(wakeup.event, "incoming_message");
  assert.equal(wakeup.sessionId, sessionId);
  assert.equal(wakeup.message, "请检查登录接口");

  const replyFile = path.join(bridgeDir, "reply.txt");
  const replyText = "第一行：已排查完成\n第二行：代理已清除 ✅";
  fs.writeFileSync(replyFile, replyText, "utf8");

  const replyRes = await runCli(
    ["--reply", "--session", sessionId, "--request", wakeup.requestId, "--file", replyFile],
    env
  );
  assert.equal(replyRes.code, 0);

  const askToolRes = await askPromise;
  const askPayload = JSON.parse(askToolRes.content[0].text);
  assert.equal(askPayload.status, "completed");
  assert.equal(askPayload.requestId, wakeup.requestId);
  assert.equal(askPayload.reply, replyText);
});

test("cursor idempotency prevents replaying already consumed messages", async (t) => {
  const bridgeDir = makeTempDir();
  const env = { AGY_BRIDGE_DIR: bridgeDir };
  const sessionId = "conv-cursor-1";
  const client = new McpClient(env);

  t.after(() => {
    client.close();
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  });

  await client.request("initialize", {});

  // First listen & message
  const l1 = spawn(process.execPath, [SERVER_PATH, "--listen", "--session", sessionId], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out1 = "";
  l1.stdout.on("data", (d) => (out1 += d.toString("utf8")));
  const l1Exit = new Promise((r) => l1.on("exit", r));

  await waitUntil(async () => {
    const r = await client.request("tools/call", { name: "agy_list_sessions", arguments: {} });
    const parsed = JSON.parse(r.content[0].text);
    return parsed.sessions.some((s) => s.sessionId === sessionId && s.effectiveStatus === "listening");
  });

  await client.request("tools/call", {
    name: "agy_ask",
    arguments: { sessionId, message: "msg-1", timeoutSeconds: 0 },
  });
  assert.equal(await l1Exit, 0);
  const w1 = JSON.parse(out1);
  assert.equal(w1.message, "msg-1");

  // Second listen should not replay msg-1, only deliver msg-2
  const l2 = spawn(process.execPath, [SERVER_PATH, "--listen", "--session", sessionId], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out2 = "";
  l2.stdout.on("data", (d) => (out2 += d.toString("utf8")));
  const l2Exit = new Promise((r) => l2.on("exit", r));

  await waitUntil(async () => {
    const r = await client.request("tools/call", { name: "agy_list_sessions", arguments: {} });
    const parsed = JSON.parse(r.content[0].text);
    return parsed.sessions.some((s) => s.sessionId === sessionId && s.effectiveStatus === "listening");
  });

  await client.request("tools/call", {
    name: "agy_ask",
    arguments: { sessionId, message: "msg-2", timeoutSeconds: 0 },
  });
  assert.equal(await l2Exit, 0);
  const w2 = JSON.parse(out2);
  assert.equal(w2.message, "msg-2");
  assert.notEqual(w2.requestId, w1.requestId);
});

test("offline session returns actionable error", async (t) => {
  const bridgeDir = makeTempDir();
  const env = { AGY_BRIDGE_DIR: bridgeDir };
  const sessionId = "conv-offline-1";
  fs.mkdirSync(bridgeDir, { recursive: true });
  fs.writeFileSync(
    path.join(bridgeDir, "sessions.json"),
    JSON.stringify({
      [sessionId]: {
        sessionId,
        label: "dead",
        cwd: "D:\\Dead",
        watcherPid: 999999,
        status: "listening",
        registeredAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      },
    }),
    "utf8"
  );

  const client = new McpClient(env);
  t.after(() => {
    client.close();
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  });

  await client.request("initialize", {});
  const res = await client.request("tools/call", {
    name: "agy_ask",
    arguments: { sessionId, message: "hello", timeoutSeconds: 1 },
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /offline/i);
  assert.match(res.content[0].text, /\/agy-inbox/);
});

test("async callbackCodexThread returns queued quickly and invokes codex queue on --reply", async (t) => {
  const bridgeDir = makeTempDir();
  const env = { AGY_BRIDGE_DIR: bridgeDir };
  const sessionId = "conv-cb-1";

  const dumpFile = path.join(bridgeDir, "codex-args.json");
  const dumpScript = path.join(bridgeDir, "fake-codex.mjs");
  fs.writeFileSync(
    dumpScript,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify(process.argv.slice(2)), "utf8");\n`,
    "utf8"
  );

  const listener = spawn(
    process.execPath,
    [SERVER_PATH, "--listen", "--session", sessionId, "--label", "cb-demo"],
    { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }
  );
  let listenerStdout = "";
  listener.stdout.on("data", (d) => (listenerStdout += d.toString("utf8")));
  const listenerExit = new Promise((resolve) => listener.on("exit", resolve));

  const client = new McpClient(env);
  t.after(() => {
    client.close();
    if (listener.exitCode === null) listener.kill();
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  });

  await client.request("initialize", {});
  await waitUntil(async () => {
    const r = await client.request("tools/call", { name: "agy_list_sessions", arguments: {} });
    const parsed = JSON.parse(r.content[0].text);
    return parsed.sessions.some((s) => s.sessionId === sessionId && s.effectiveStatus === "listening");
  });

  const askRes = await client.request("tools/call", {
    name: "agy_ask",
    arguments: {
      sessionId,
      message: "异步测试任务",
      callbackCodexThread: "codex-cb-123",
      timeoutSeconds: 1,
    },
  });
  const askPayload = JSON.parse(askRes.content[0].text);
  assert.equal(askPayload.status, "queued");
  assert.equal(askPayload.callbackCodexThread, "codex-cb-123");

  assert.equal(await listenerExit, 0);
  const wakeup = JSON.parse(listenerStdout);

  const replyFile = path.join(bridgeDir, "cb-reply.txt");
  const replyText = "异步任务完成：全部测试通过";
  fs.writeFileSync(replyFile, replyText, "utf8");

  const replyRes = await runCli(
    ["--reply", "--session", sessionId, "--request", wakeup.requestId, "--file", replyFile],
    { ...env, CODEX_EXE: dumpScript }
  );
  assert.equal(replyRes.code, 0);
  const replyOut = JSON.parse(replyRes.stdout);
  assert.equal(replyOut.callback?.ok, true);
  assert.equal(replyOut.callback?.threadId, "codex-cb-123");

  const capturedArgs = JSON.parse(fs.readFileSync(dumpFile, "utf8"));
  assert.equal(capturedArgs[0], "queue");
  assert.equal(capturedArgs[1], "--thread");
  assert.equal(capturedArgs[2], "codex-cb-123");
  assert.equal(capturedArgs[3], "--message");
  assert.match(capturedArgs[4], /cb-demo/);
  assert.match(capturedArgs[4], /异步任务完成：全部测试通过/);
});

test("agy_ask materializes base64 images on receiver machine and appends local path", async (t) => {
  const bridgeDir = makeTempDir();
  const env = { AGY_BRIDGE_DIR: bridgeDir };
  const sessionId = "conv-img-1";

  const listener = spawn(
    process.execPath,
    [SERVER_PATH, "--listen", "--session", sessionId, "--label", "img-demo"],
    { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }
  );
  let listenerStdout = "";
  listener.stdout.on("data", (d) => (listenerStdout += d.toString("utf8")));
  const listenerExit = new Promise((resolve) => listener.on("exit", resolve));

  const client = new McpClient(env);
  t.after(() => {
    client.close();
    if (listener.exitCode === null) listener.kill();
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  });

  await client.request("initialize", {});
  await waitUntil(async () => {
    const r = await client.request("tools/call", { name: "agy_list_sessions", arguments: {} });
    const parsed = JSON.parse(r.content[0].text);
    return parsed.sessions.some((s) => s.sessionId === sessionId && s.effectiveStatus === "listening");
  });

  const onePxPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=";
  await client.request("tools/call", {
    name: "agy_ask",
    arguments: {
      sessionId,
      message: "请看图",
      images: [{ name: "snap.png", dataBase64: onePxPngBase64 }],
      timeoutSeconds: 0,
    },
  });

  assert.equal(await listenerExit, 0);
  const wakeup = JSON.parse(listenerStdout);
  assert.match(wakeup.message, /请看图/);
  assert.match(wakeup.message, /Attached image files/);
  assert.match(wakeup.message, /snap\.png/);

  const uploadDir = path.join(bridgeDir, "uploads");
  const files = fs.readdirSync(uploadDir);
  assert.equal(files.length, 1);
  assert.ok(files[0].endsWith("_snap.png"));
});

test("Codex wait skips a broken JSONL line without losing the turn", (t) => {
  const home = makeTempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const thread = randomUUID();
  const request = randomUUID();
  const sessions = path.join(home, "sessions");
  fs.mkdirSync(sessions);
  const records = [
    JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "one" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user",
      content: [{ type: "input_text", text: `[Antigravity request: ${request}]` }] } }),
    "{broken",
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "ok" } }),
  ];
  fs.writeFileSync(path.join(sessions, thread + ".jsonl"), records.join("\n") + "\n");
  const output = execFileSync(process.execPath, [
    path.join(path.dirname(SERVER_PATH), "mcp-server.mjs"), "--wait",
    "--thread", thread, "--request-id", request, "--timeout", "0",
  ], { env: { ...process.env, CODEX_HOME: home } });
  assert.equal(JSON.parse(output).reply, "ok");
});

test("legacy 500-ID cursor migrates to byte offsets without replay", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "queues", "demo");
  fs.mkdirSync(dir, { recursive: true });
  const rows = Array.from({ length: 503 }, (_, i) => ({ requestId: String(i), message: "中文".repeat(40) }));
  const lines = rows.map((row) => JSON.stringify(row) + "\r\n");
  fs.writeFileSync(path.join(dir, "inbox.jsonl"), lines.join(""));
  const cursor = path.join(dir, "cursor.json");
  fs.writeFileSync(cursor, JSON.stringify({ processedIds: rows.slice(1, 501).map(r => r.requestId) }));
  for (const i of [501, 502]) {
    const output = execFileSync(process.execPath, [SERVER_PATH, "--listen", "--session", "demo"], {
      env: { ...process.env, AGY_BRIDGE_DIR: root }, timeout: 5000,
    });
    assert.equal(JSON.parse(output).requestId, String(i));
    assert.deepEqual(JSON.parse(fs.readFileSync(cursor)), {
      offset: Buffer.byteLength(lines.slice(0, i + 1).join("")),
    });
  }
});

test("fast replies stay synchronous and zero-wait replies trigger one callback", async (t) => {
  const root = makeTempDir();
  const env = { AGY_BRIDGE_DIR: root, CODEX_EXE: path.join(root, "stub.mjs") };
  const client = new McpClient(env);
  t.after(() => {
    client.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sessionId = "quick";
  fs.writeFileSync(path.join(root, "sessions.json"), JSON.stringify({
    quick: { sessionId, status: "busy", lastSeenAt: new Date().toISOString() },
  }));
  fs.writeFileSync(env.CODEX_EXE, 'console.log("sent");');
  const inbox = path.join(root, "queues", sessionId, "inbox.jsonl");
  const ask = (timeoutSeconds) => client.request("tools/call", {
    name: "agy_ask", arguments: { sessionId, timeoutSeconds, message: "hi", callbackCodexThread: randomUUID() },
  }).then(res => JSON.parse(res.content[0].text));
  const reply = async (id) => {
    const res = await runCli(["--reply", "--session", sessionId, "--request", id, "--message", "ok"], env);
    return JSON.parse(res.stdout).callback;
  };
  const fast = ask(5);
  await waitUntil(() => fs.existsSync(inbox) && fs.readFileSync(inbox, "utf8").endsWith("\n"));
  assert.equal(await reply(JSON.parse(fs.readFileSync(inbox)).requestId), undefined);
  assert.equal((await fast).status, "completed");
  const queued = await ask(0);
  assert.equal(queued.status, "queued");
  assert.equal((await reply(queued.requestId)).ok, true);
});

test("upload cleanup removes only expired regular files in the uploads directory", (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "uploads");
  fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
  for (const name of ["old", "new", "nested/old", "../old"]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "data");
    if (name !== "new") fs.utimesSync(file, 1, 1);
  }
  const [saved] = materializeImages([{ dataBase64: "iVBORw0KGgo=" }], dir);
  assert.ok(fs.existsSync(saved));
  assert.ok(!fs.existsSync(path.join(dir, "old")));
  for (const name of ["new", "nested/old", "../old"]) assert.ok(fs.existsSync(path.join(dir, name)));
});

test("concurrent inboxes keep separate state and reject duplicate watchers", async (t) => {
  const root = makeTempDir();
  const env = { ...process.env, AGY_BRIDGE_DIR: root };
  const client = new McpClient(env);
  const old = { legacy: { sessionId: "legacy", status: "offline" }, a: { sessionId: "a", status: "offline" } };
  fs.writeFileSync(path.join(root, "sessions.json"), JSON.stringify(old));
  const children = ["a", "b"].map(id =>
    spawn(process.execPath, [SERVER_PATH, "--listen", "--session", id], { env }));
  t.after(() => {
    client.close();
    for (const child of children) if (child.exitCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  let output = "";
  children[0].stdout.on("data", data => output += data);
  const done = new Promise(resolve => children[0].on("close", resolve));
  const call = async (name, args) => JSON.parse((await client.request("tools/call",
    { name, arguments: args })).content[0].text);
  const sessions = await waitUntil(async () => {
    const { sessions } = await call("agy_list_sessions", {});
    return sessions.filter(s => s.effectiveStatus === "listening").length === 2 && sessions;
  });
  assert.equal(sessions.length, 3);
  const duplicate = spawnSync(process.execPath, [SERVER_PATH, "--listen", "--session", "a"],
    { env, timeout: 3000, encoding: "utf8" });
  assert.equal(duplicate.status, 2);
  assert.equal(JSON.parse(duplicate.stdout).error, "该会话已有监听进程 pid=" + children[0].pid);
  await call("agy_ask", { sessionId: "a", message: "received", timeoutSeconds: 0 });
  assert.equal(await done, 0);
  assert.equal(JSON.parse(output).message, "received");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "sessions.json"))), old);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "sessions/b.json"))).watcherPid, children[1].pid);
});

test("base64 image headers determine the saved extension and reject non-images", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => materializeImages([{ name: "fake.png", dataBase64: "YQ==" }], dir), /signature/);
  assert.deepEqual(fs.readdirSync(dir), []);
  for (const [ext, hex] of Object.entries({
    png: "89504e470d0a1a0a", jpg: "ffd8ffe0", gif: "474946383961",
    webp: "524946460000000057454250", bmp: "424d",
  })) {
    const dataBase64 = Buffer.from(hex, "hex").toString("base64");
    const [file] = materializeImages([{ name: "sample.txt", dataBase64 }], dir);
    assert.ok(file.endsWith("_sample." + ext));
  }
});
