import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withMcpClient } from "../dingtalk/src/router.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  for (const dir of ["dist", "sessions"]) fs.mkdirSync(path.join(root, dir));
  for (const file of ["plugin.json", "dist/mcp-server.mjs", "dist/shared.mjs"]) {
    fs.copyFileSync(new URL("../" + file, import.meta.url), path.join(root, file));
  }
  const server = path.join(root, "dist/mcp-server.mjs");
  const threadId = randomUUID();
  const requestId = randomUUID();
  const log = path.join(root, "sessions", threadId + ".jsonl");
  const env = {
    USERPROFILE: root, HOME: root, CODEX_HOME: root, CODEX_EXE: path.join(root, "fake.mjs"),
    CODEX_BRIDGE_STATE_DIR: path.join(root, "state"),
  };
  const args = { threadId, requestId, timeoutSeconds: 0 };
  const cli = () => spawnSync(process.execPath, [server, "--wait", "--thread", threadId,
    "--request-id", requestId, "--timeout", "0"], { env: { ...process.env, ...env }, encoding: "utf8" });
  return { root, log, args, env, cli, client: fn => withMcpClient(server, fn, { env }) };
}

function turn(requestId) {
  const event = (type, fields = {}) => ({ type: "event_msg", payload: { type, turn_id: "t", ...fields } });
  return [
    event("task_started"),
    { type: "turn_context", payload: { turn_id: "t" } },
    { type: "response_item", payload: { type: "message", role: "user",
      content: [{ type: "input_text", text: `[Antigravity request: ${requestId}]\nhello` }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer",
      content: [{ type: "output_text", text: "完成" }] } },
    event("task_complete"),
  ].map(row => JSON.stringify(row) + "\n");
}

test("Codex CLI returns timeout then completed, MCP reports turn_aborted", async (t) => {
  const { args, cli, client, log } = fixture(t);
  const rows = turn(args.requestId);
  fs.writeFileSync(log, rows.slice(0, 4).join(""));
  assert.equal(cli().status, 2);
  fs.appendFileSync(log, rows[4]);
  const result = cli();
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).reply, "完成");
  fs.writeFileSync(log, rows.slice(0, 3).join("") + JSON.stringify({
    type: "event_msg", payload: { type: "turn_aborted", turn_id: "t", reason: "cancelled" },
  }) + "\n");
  const failed = await client(call => call("codex_wait", args));
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "cancelled");
});

test("Codex wait keeps the active turn across log rotation", async (t) => {
  const { args, client, log } = fixture(t);
  const rows = turn(args.requestId);
  fs.writeFileSync(log, rows.slice(0, 3).join(""));
  await client(async call => {
    const waiting = call("codex_wait", { ...args, timeoutSeconds: 8 }, 10000);
    await delay(600);
    fs.writeFileSync(log.replace(".jsonl", "_" + randomUUID() + ".jsonl"), rows.slice(3).join(""));
    assert.equal((await waiting).reply, "完成");
  });
});

test("exact and longest parent bindings select one thread and suppress repeat sends", async (t) => {
  const { root, log, env, args, client } = fixture(t);
  fs.writeFileSync(log, "");
  const sent = path.join(root, "sent.txt");
  fs.writeFileSync(env.CODEX_EXE, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(sent)}, process.argv[4]);`);
  const cwd = path.join(root, "project");
  await client(async call => {
    await call("codex_bind_thread", { cwd: root, threadId: randomUUID() });
    await call("codex_bind_thread", { cwd, threadId: args.threadId });
    const ask = path => call("codex_ask", { cwd: path, message: "hi", timeoutSeconds: 0 });
    const first = await ask(cwd);
    assert.equal(first.binding_source, "binding_exact");
    const second = await ask(path.join(cwd, "src"));
    assert.equal(second.status, "in_flight");
    assert.equal(second.request_id, first.request_id);
    assert.equal(fs.readFileSync(sent, "utf8"), args.threadId);
  });
});

test("concurrent codex_ask calls reserve a single send per thread", async t => {
  const { root, log, env, args, client } = fixture(t);
  fs.writeFileSync(log, "");
  const sent = path.join(root, "sent.txt");
  fs.writeFileSync(env.CODEX_EXE, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(sent)}, "x");`);
  await client(async call => {
    const ask = () => call("codex_ask", { threadId: args.threadId, message: "hi", timeoutSeconds: 0 });
    const results = await Promise.all([ask(), ask(), ask()]);
    assert.deepEqual(results.map(r => r.status).sort(), ["in_flight", "in_flight", "queued"]);
    assert.equal(new Set(results.map(r => r.request_id)).size, 1);
    assert.equal(fs.readFileSync(sent, "utf8"), "x");
  });
});

test("both servers accept leading newlines and Content-Type before Content-Length", () => {
  const request = JSON.stringify({ id: "中文", method: "initialize" });
  const input = `\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(request)}\r\n\r\n${request}`;
  for (const name of ["agy-mcp-server", "mcp-server"]) {
    const { stdout } = spawnSync(process.execPath, ["dist/" + name + ".mjs"], {
      input, encoding: "utf8", cwd: new URL("../", import.meta.url),
    });
    const [header, json] = stdout.split("\r\n\r\n");
    assert.equal(header, "Content-Length: " + Buffer.byteLength(json));
    assert.equal(JSON.parse(json).result.serverInfo.version,
      JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url))).version);
  }
});

test("doctor reports missing Codex and optional services without crashing", (t) => {
  const { root, env } = fixture(t);
  const run = spawnSync(process.execPath, ["dist/doctor.mjs"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
    env: { ...process.env, ...env, CODEX_HOME: path.join(root, "empty"), AGY_BRIDGE_DIR: root },
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /❌.*codex.exe/);
  assert.match(run.stdout, /sessions.*0/);
  assert.match(run.stdout, /Antigravity/);
  assert.match(run.stdout, /DINGTALK_CLIENT_SECRET/);
});

test("unknown event formats warn only when no recognized event was seen", async (t) => {
  const { args, client, log } = fixture(t);
  fs.writeFileSync(log, '{"type":"new_format"}\n');
  await client(async call => {
    assert.match((await call("codex_wait", args)).warning, /doctor/);
    fs.appendFileSync(log, turn(args.requestId)[0]);
    assert.equal((await call("codex_wait", args)).warning, undefined);
  });
});

test("codex_ask reads only bytes appended after enqueue starts", async (t) => {
  const { args, client, log, env } = fixture(t);
  // Reading from byte zero would merge this partial line with the new turn context.
  fs.writeFileSync(log, "历史残行");
  fs.writeFileSync(env.CODEX_EXE, `import fs from "node:fs";
    const id = process.argv[6].split("]")[0].split(": ")[1];
    fs.appendFileSync(${JSON.stringify(log)}, (${turn.toString()})(id).slice(1).join("")); `.trim());
  const result = await client(call => call("codex_ask", {
    threadId: args.threadId, message: "hi", timeoutSeconds: 2,
  }));
  assert.equal(result.reply, "完成");
});

test("legacy plugin bindings migrate once to the configured state directory", async (t) => {
  const { client, args, root, env } = fixture(t);
  const legacy = path.join(root, "threads.json");
  const bindings = { [root]: { threadId: args.threadId } };
  fs.writeFileSync(legacy, JSON.stringify({ bindings }));
  const list = () => client(call => call("codex_list_threads"));
  const first = await list();
  const target = path.join(env.CODEX_BRIDGE_STATE_DIR, "threads.json");
  assert.equal(first.threadsFile, target);
  assert.deepEqual(JSON.parse(fs.readFileSync(target)), { bindings });
  assert.deepEqual(JSON.parse(fs.readFileSync(legacy)), { bindings });
  fs.writeFileSync(legacy, '{"bindings":{}}');
  assert.deepEqual((await list()).bindings, bindings);
});
