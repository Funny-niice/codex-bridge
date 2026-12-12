import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { callMcpTool, parseCommand } from "../src/router.mjs";

const AGY_MCP = fileURLToPath(new URL("../../dist/agy-mcp-server.mjs", import.meta.url));

test("parseCommand routes /help, /list, /agy, /codex and default target", () => {
  assert.deepEqual(parseCommand("/help"), { kind: "help" });
  assert.deepEqual(parseCommand("/list"), { kind: "list" });
  assert.deepEqual(parseCommand("/status"), { kind: "list" });

  assert.deepEqual(parseCommand("/agy @main-test 检查一下日志"), {
    kind: "ask",
    target: "agy",
    selector: "main-test",
    message: "检查一下日志",
  });

  assert.deepEqual(parseCommand("/agy 帮我总结当前改动"), {
    kind: "ask",
    target: "agy",
    selector: "",
    message: "帮我总结当前改动",
  });

  assert.deepEqual(parseCommand("/codex @01a25516-c7f0-7fd1-84b7-f2b13426a53a 看看测试"), {
    kind: "ask",
    target: "codex",
    selector: "01a25516-c7f0-7fd1-84b7-f2b13426a53a",
    message: "看看测试",
  });

  assert.deepEqual(parseCommand("直接提问", { defaultTarget: "codex" }), {
    kind: "ask",
    target: "codex",
    selector: "",
    message: "直接提问",
  });

  assert.deepEqual(parseCommand("直接提问", { defaultTarget: "agy" }), {
    kind: "ask",
    target: "agy",
    selector: "",
    message: "直接提问",
  });
});

test("callMcpTool completes live stdio roundtrip with agy-mcp-server", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dt-bridge-test-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const res = await callMcpTool(AGY_MCP, "agy_list_sessions", {}, 15000, {
    env: { AGY_BRIDGE_DIR: tempDir },
  });
  assert.ok(Array.isArray(res.sessions));
  assert.equal(res.sessions.length, 0);
});
