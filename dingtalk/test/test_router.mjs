import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  askAntigravity,
  buildIndexedList,
  callMcpTool,
  extensionFromContentType,
  extractImageDownloadCodes,
  extractMessageText,
  isWebhookExpired,
  parseCommand,
  parseReplyAttachments,
  resolveCodexSelector,
  sanitizeDingTalkMarkdown,
} from "../src/router.mjs";

const AGY_MCP = fileURLToPath(new URL("../../dist/agy-mcp-server.mjs", import.meta.url));
const CODEX_MCP = fileURLToPath(new URL("../../dist/mcp-server.mjs", import.meta.url));

test("parseCommand routes /help, /list, /agy, /codex and default target", () => {
  assert.deepEqual(parseCommand("/help"), { kind: "help" });
  assert.deepEqual(parseCommand("/list"), { kind: "list", full: false });
  assert.deepEqual(parseCommand("/list full"), { kind: "list", full: true });
  assert.deepEqual(parseCommand("list full"), { kind: "list", full: true });
  assert.deepEqual(parseCommand("/use A1"), { kind: "use", index: "a1", message: "" });
  assert.deepEqual(parseCommand("use C1 你好"), { kind: "use", index: "c1", message: "你好" });
  assert.deepEqual(parseCommand("/status"), { kind: "list", full: false });

  assert.deepEqual(parseCommand("/agy @main-test 检查一下日志"), {
    kind: "ask",
    target: "agy",
    selector: "main-test",
    message: "检查一下日志",
    updateRoute: true,
  });

  assert.deepEqual(parseCommand("/agy 帮我总结当前改动"), {
    kind: "ask",
    target: "agy",
    selector: "",
    message: "帮我总结当前改动",
    updateRoute: true,
  });

  assert.deepEqual(parseCommand("/codex @01a25516-c7f0-7fd1-84b7-f2b13426a53a 看看测试"), {
    kind: "ask",
    target: "codex",
    selector: "01a25516-c7f0-7fd1-84b7-f2b13426a53a",
    message: "看看测试",
    updateRoute: true,
  });

  assert.deepEqual(parseCommand("直接提问", { target: "codex", selector: "uuid-1" }), {
    kind: "ask",
    target: "codex",
    selector: "uuid-1",
    message: "直接提问",
    updateRoute: false,
  });

  assert.deepEqual(parseCommand("直接提问", { target: "agy", selector: "rxjh-guaji" }), {
    kind: "ask",
    target: "agy",
    selector: "rxjh-guaji",
    message: "直接提问",
    updateRoute: false,
  });

  assert.deepEqual(parseCommand("/agy #rxjh-guaji"), {
    kind: "switch",
    target: "agy",
    selector: "rxjh-guaji",
  });

  assert.deepEqual(parseCommand("/codex", { target: "agy", selector: "rxjh-guaji" }), {
    kind: "switch",
    target: "codex",
    selector: "",
  });

  assert.deepEqual(parseCommand("/agy 继续", { target: "agy", selector: "rxjh-guaji" }), {
    kind: "ask",
    target: "agy",
    selector: "rxjh-guaji",
    message: "继续",
    updateRoute: true,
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

test("resolveCodexSelector matches bindings and discoveredSessions by short name", () => {
  const sample = {
    bindings: {
      "D:\\CodexProject\\rxjh_guaji": { threadId: "uuid-rxjh", label: "rxjh_guaji" },
      "D:\\CodexProject\\fanli": { threadId: "uuid-fanli", label: "Antigravity 协作 (fanli)" },
    },
    discoveredSessions: [
      { threadId: "uuid-demo", threadName: "建模能力", cwd: "C:\\Users\\demo\\codex" },
    ],
  };
  assert.equal(resolveCodexSelector(sample, "rxjh_guaji"), "uuid-rxjh");
  assert.equal(resolveCodexSelector(sample, "fanli"), "uuid-fanli");
  assert.equal(resolveCodexSelector(sample, "建模能力"), "uuid-demo");
  assert.equal(resolveCodexSelector(sample, "missing"), "");
});

test("callMcpTool parses codex_list_threads bindings object and discoveredSessions", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dt-codex-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const res = await callMcpTool(CODEX_MCP, "codex_list_threads", { limit: 3 }, 15000, {
    env: { CODEX_HOME: home, USERPROFILE: home, HOME: home, CODEX_BRIDGE_STATE_DIR: home },
  });
  assert.equal(typeof res.bindings, "object");
  assert.ok(!Array.isArray(res.bindings));
  assert.ok(Array.isArray(res.discoveredSessions));
});

test("extractMessageText and #target selector support richText and audio messages", () => {
  assert.equal(extractMessageText({ text: { content: " /list " } }), "/list");
  assert.equal(
    extractMessageText({
      msgtype: "richText",
      content: {
        richText: [
          { text: "/agy @bfdc4d96-8fe4-4345-b363-3546b6ddfb3b " },
          { text: "汇总下今天更新了什么" },
        ],
      },
    }),
    "/agy @bfdc4d96-8fe4-4345-b363-3546b6ddfb3b 汇总下今天更新了什么"
  );
  assert.equal(
    extractMessageText({ msgtype: "audio", content: { recognition: "帮我看看日志" } }),
    "帮我看看日志"
  );
  assert.deepEqual(parseCommand("/agy #rxjh-guaji 汇总下今天更新了什么"), {
    kind: "ask",
    target: "agy",
    selector: "rxjh-guaji",
    message: "汇总下今天更新了什么",
    updateRoute: true,
  });

  assert.deepEqual(parseCommand("/use 2"), { kind: "use", index: "2", message: "" });
  assert.deepEqual(parseCommand("use 1 hello"), { kind: "use", index: "1", message: "hello" });
  assert.deepEqual(parseCommand("／use 3"), { kind: "use", index: "3", message: "" });
  assert.deepEqual(parseCommand("／list"), { kind: "list", full: false });
  assert.deepEqual(parseCommand("/cardtest"), { kind: "cardtest" });
  assert.equal(parseCommand("user 1 hello", { target: "codex" }).kind, "ask");
  assert.deepEqual(parseCommand("/use 3 帮我看看"), { kind: "use", index: "3", message: "帮我看看" });
});

test("sanitizeDingTalkMarkdown strips local file:// links while keeping web links and images", () => {
  const input = [
    "已修改 [router.mjs](file:///d:/CodexProject/Agent-bridge/dingtalk/src/router.mjs#L10-L20)",
    "与 [index.mjs:L5](file:///d:/CodexProject/Agent-bridge/dingtalk/src/index.mjs#L5)，",
    "参考 [官网](https://example.com) 和 ![图](file:///C:/a.png)。",
  ].join("");
  assert.equal(
    sanitizeDingTalkMarkdown(input),
    "已修改 `router.mjs:L10-L20`与 `index.mjs:L5`，参考 [官网](https://example.com) 和 ![图](file:///C:/a.png)。"
  );
});

test("buildIndexedList numbers sessions and deduplicates Codex bindings from recent", () => {
  const agy = {
    sessions: [{ sessionId: "agy-1", label: "rxjh-guaji", cwd: "d:\\rxjh", effectiveStatus: "listening" }],
  };
  const codex = {
    bindings: { "D:\\CodexProject\\fanli": { threadId: "t-fanli", label: "fanli" } },
    discoveredSessions: [
      { threadId: "t-fanli", threadName: "dup", cwd: "D:\\CodexProject\\fanli" },
      { threadId: "t-other", threadName: "新任务", cwd: "D:\\CodexProject\\other" },
    ],
  };
  const { items } = buildIndexedList(agy, codex);
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], { index: "a1", target: "agy", selector: "agy-1", display: "rxjh" });
  assert.deepEqual(items[1], { index: "c1", target: "codex", selector: "t-fanli", display: "fanli" });
  assert.deepEqual(items[2], { index: "c2", target: "codex", selector: "t-other", display: "other" });
});

test("compact and full lists separate agent numbers and retain routing IDs", () => {
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const agy = { sessions: [
    { sessionId: "old", label: "旧窗口", effectiveStatus: "offline" },
    { sessionId: "live", cwd: "D:\\work\\demo", effectiveStatus: "busy" },
  ] };
  const codex = {
    bindings: { "D:\\work\\demo": { threadId: id, label: "demo" } },
    discoveredSessions: [{ threadId: "recent", cwd: "D:\\work\\other", threadName: "新任务" }],
  };
  const compact = buildIndexedList(agy, codex);
  assert.deepEqual(compact.agyLines, ["- **[a1]** `demo` (`运行中`)"]);
  assert.deepEqual(compact.codexBoundLines, ["- **[c1]** `demo`"]);
  assert.deepEqual(compact.codexRecentLines, ["- **[c2]** `other`"]);
  assert.equal(compact.items[1].selector, id);
  const full = buildIndexedList(agy, codex, { full: true });
  assert.deepEqual(full.items.map(x => x.index), ["a1", "a2", "c1", "c2"]);
  assert.match(full.agyLines[0], /offline/);
  assert.ok(full.agyLines[1].includes("D:\\work\\demo"));
  assert.ok(full.codexBoundLines[0].includes(id));
  assert.ok(full.codexBoundLines[0].includes("D:\\work\\demo"));
  assert.ok(full.codexRecentLines[0].includes("D:\\work\\other"));
  assert.ok(full.codexRecentLines[0].includes("recent"));
});

test("isWebhookExpired detects expired or nearly-expired webhooks", () => {
  assert.equal(isWebhookExpired(0, 1000), false);
  assert.equal(isWebhookExpired(200_000, 100_000), false);
  assert.equal(isWebhookExpired(200_000, 150_000), true);
  assert.equal(isWebhookExpired(200_000, 250_000), true);
});

test("extractImageDownloadCodes handles picture and richText payloads", () => {
  assert.deepEqual(
    extractImageDownloadCodes({ msgtype: "picture", content: { downloadCode: "code-1" } }),
    ["code-1"]
  );
  assert.deepEqual(
    extractImageDownloadCodes({ msgtype: "audio", content: { downloadCode: "audio-1", recognition: "你好" } }),
    []
  );
  assert.deepEqual(
    extractImageDownloadCodes({
      msgtype: "richText",
      content: {
        richText: [
          { text: "看看报错" },
          { downloadCode: "code-2" },
          { pictureDownloadCode: "code-3" },
          { downloadCode: "code-2" },
        ],
      },
    }),
    ["code-2", "code-3"]
  );
  assert.equal(extensionFromContentType("image/jpeg"), ".jpg");
  assert.equal(extensionFromContentType("image/webp"), ".webp");
});

test("reply attachments require explicit local references and enforce type, size and count", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dt-files-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = name => path.join(dir, name);
  for (const name of ["图 (1).PNG", "report.pdf", "secret.exe", "big.zip", "a.csv", "b.log", "c.md", "d.json"]) {
    fs.writeFileSync(file(name), "test");
  }
  fs.truncateSync(file("big.zip"), 20 * 1024 * 1024 + 1);
  fs.truncateSync(file("report.pdf"), 20 * 1024 * 1024);
  const mark = name => `[[file:${file(name)}]]`;
  const raw = file("a.csv") + " ![web](https://example.org/x.png)";
  assert.deepEqual(parseReplyAttachments(raw), { text: raw, files: [], skipped: [] });
  const reply = [
    `![图](<${file("图 (1).PNG")}>)`, `![图](${file("图 (1).PNG")})`, "[[file:relative.txt]]",
    ...["report.pdf", "secret.exe", "big.zip", "gone.txt", "a.csv", "b.log", "c.md", "d.json"].map(mark),
  ].join("\n");
  const { files, skipped } = parseReplyAttachments(reply);
  assert.deepEqual(files.map(f => f.type), ["png", "pdf", "csv", "log", "md"]);
  assert.equal(files[0].image, true);
  assert.equal(files[1].image, false);
  assert.deepEqual(skipped.map(s => s.split("（")[0]), ["relative.txt", "secret.exe", "big.zip", "gone.txt", "d.json"]);
});

test("sensitive attachments are blocked via direct paths and directory links", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dt-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  for (const name of [".ssh", ".codex", ".codex-other"]) {
    fs.mkdirSync(path.join(home, name));
    fs.writeFileSync(path.join(home, name, "data.json"), "{}");
  }
  fs.symlinkSync(path.join(home, ".codex"), path.join(home, "alias"), "junction");
  const refs = [".ssh", ".codex", "alias", ".codex-other"].map(name => path.join(home, name, "data.json"));
  refs.push(fileURLToPath(new URL("../package.json", import.meta.url)));
  const { files, skipped } = parseReplyAttachments(refs.map(f => "[[file:" + f + "]]").join("\n"));
  assert.deepEqual(files.map(f => f.file), [fs.realpathSync(refs[3])]);
  assert.equal(skipped.length, 4);
  for (const item of skipped) assert.match(item, /禁止访问敏感目录/);
});

test("first agy_ask respects the configured wait budget", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dt-ask-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, "echo.mjs");
  const shared = new URL("../../dist/shared.mjs", import.meta.url);
  fs.writeFileSync(script, `import { startMcpServer, toolResult } from "${shared}";
    startMcpServer("echo", [], (name, args) => toolResult({ name, timeout: args.timeoutSeconds }));`);
  for (const [maxWaitSeconds, timeout] of [[3, 3], [0, 120], [300, 120]]) {
    assert.deepEqual(await askAntigravity(script, { message: "hi", maxWaitSeconds }),
      { name: "agy_ask", timeout });
  }
});
