import { materializeImages } from "../dist/shared.mjs";
import { withMcpClient } from "../dingtalk/src/router.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

function sidecar(t) {
  const root = makeTempDir();
  const sessionId = randomUUID();
  const dir = path.join(root, "sidecar");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({
    pid: process.pid, updated: Date.now(), sessions: [{ sessionId, status: "listening", label: "demo", cwd: root }],
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const client = fn => withMcpClient(SERVER_PATH, fn, { env: { AGY_BRIDGE_DIR: root } });
  return { sessionId, dir, root, client };
}

test("MCP sends a Chinese image request by label and retrieves its Sidecar reply", async t => {
  const { sessionId, root, dir, client } = sidecar(t);
  await client(async call => {
    const listed = await call("agy_list_sessions");
    assert.equal(listed.sessions[0].sessionId, sessionId);
    const queued = await call("agy_ask", {
      label: "DEMO", message: "请看图", timeoutSeconds: 0,
      images: [{ name: "snap.png", dataBase64: "iVBORw0KGgo=" }],
    });
    const { requestId } = queued;
    assert.equal(queued.status, "queued");
    const job = JSON.parse(fs.readFileSync(path.join(dir, "requests", requestId + ".json")));
    assert.equal(job.sessionId, sessionId);
    assert.match(job.message, /请看图/);
    assert.match(job.message, /Attached image files/);
    assert.match(job.message, /snap\.png/);
    assert.equal(fs.readdirSync(path.join(root, "uploads")).length, 1);
    const args = { sessionId, requestId, timeoutSeconds: 0 };
    assert.equal((await call("agy_wait", args)).status, "pending");
    fs.mkdirSync(path.join(dir, "results"));
    fs.writeFileSync(path.join(dir, "results", requestId + ".json"), JSON.stringify({ sessionId, reply: "已查看" }));
    assert.equal((await call("agy_wait", args)).reply, "已查看");
    assert.equal((await call("agy_wait", { ...args, sessionId: randomUUID() })).status, "pending");
  });
});

test("synchronous replies never register a duplicate callback", async t => {
  const { sessionId, root, dir, client } = sidecar(t);
  await client(async call => {
    const ask = call("agy_ask", { cwd: root, message: "hello", callbackCodexThread: randomUUID(), timeoutSeconds: 3 });
    const requests = path.join(dir, "requests");
    for (let i = 0; i < 100; i++) {
      const name = fs.existsSync(requests) && fs.readdirSync(requests).find(n => n.endsWith(".json"));
      if (name) {
        fs.mkdirSync(path.join(dir, "results"));
        fs.writeFileSync(path.join(dir, "results", name), JSON.stringify({ sessionId, reply: "ok" }));
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal((await ask).status, "completed");
    assert.ok(!fs.existsSync(path.join(dir, "callbacks")));
  });
});

test("retired session files cannot route requests when Sidecar is offline", async t => {
  const { sessionId, root, dir, client } = sidecar(t);
  fs.unlinkSync(path.join(dir, "status.json"));
  fs.mkdirSync(path.join(root, "sessions"));
  fs.writeFileSync(path.join(root, "sessions", sessionId + ".json"),
    JSON.stringify({ sessionId, watcherPid: process.pid, status: "listening" }));
  await client(async call => {
    assert.deepEqual((await call("agy_list_sessions")).sessions, []);
    await assert.rejects(call("agy_ask", { sessionId, message: "hi" }), /Sidecar/);
    assert.ok(!fs.existsSync(path.join(dir, "requests")));
  });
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
