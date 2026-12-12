import { DWClient, TOPIC_ROBOT } from "dingtalk-stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { askAntigravity, askCodex, buildIndexedList, callMcpTool, extractMessageText, parseCommand } from "./router.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined || process.env[key] === "") {
      process.env[key] = val;
    }
  }
}

loadDotEnv(path.join(ROOT, ".env"));

const CLIENT_ID = (process.env.DINGTALK_CLIENT_ID || "").trim();
const CLIENT_SECRET = (process.env.DINGTALK_CLIENT_SECRET || "").trim();
const DEFAULT_TARGET = (process.env.DEFAULT_TARGET || "codex").trim().toLowerCase();
const DEFAULT_CODEX_THREAD = (process.env.DEFAULT_CODEX_THREAD || "").trim();
const DEFAULT_AGY_TARGET = (process.env.DEFAULT_AGY_TARGET || "").trim();
const CODEX_BRIDGE_MCP = (
  process.env.CODEX_BRIDGE_MCP ||
  path.resolve(ROOT, "..", "dist", "mcp-server.mjs")
).trim();
const AGY_BRIDGE_MCP = (
  process.env.AGY_BRIDGE_MCP ||
  path.resolve(ROOT, "..", "dist", "agy-mcp-server.mjs")
).trim();

const ALLOWED_SENDERS = new Set(
  (process.env.ALLOWED_SENDER_STAFF_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error(
    `[dingtalk-bridge] 请先在 ${path.join(ROOT, ".env")} 中填写 DINGTALK_CLIENT_ID 和 DINGTALK_CLIENT_SECRET。`
  );
  process.exit(1);
}

const STATE_FILE = path.join(ROOT, ".state.json");

function loadChatRoutes() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    const raw = fs.readFileSync(STATE_FILE, "utf8").trim();
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveChatRoute(chatKey, target, selector) {
  const routes = loadChatRoutes();
  const prev = routes[chatKey] || {};
  routes[chatKey] = {
    ...prev,
    target,
    selector: selector || "",
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(routes, null, 2) + "\n", "utf8");
}

function saveLastList(chatKey, items) {
  const routes = loadChatRoutes();
  const prev = routes[chatKey] || {};
  routes[chatKey] = {
    ...prev,
    lastList: items,
    listUpdatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(routes, null, 2) + "\n", "utf8");
}

function getLastList(chatKey) {
  const routes = loadChatRoutes();
  return Array.isArray(routes[chatKey]?.lastList) ? routes[chatKey].lastList : [];
}

function getActiveRoute(chatKey) {
  const routes = loadChatRoutes();
  const saved = routes[chatKey];
  if (saved && (saved.target === "agy" || saved.target === "codex")) {
    return { target: saved.target, selector: saved.selector || "" };
  }
  return {
    target: DEFAULT_TARGET === "agy" ? "agy" : "codex",
    selector: DEFAULT_TARGET === "agy" ? DEFAULT_AGY_TARGET : DEFAULT_CODEX_THREAD,
  };
}

const HELP_TEXT = [
  "### 钉钉 AI 桥接指令",
  "- `/list` 或 `/status`：查看编号会话列表与当前锁定目标",
  "- `/use <编号> [问题]`：按 `/list` 编号快速切换（如 `/use 1` 或 `/use 2 你好`）",
  "- `/codex [#项目或ID]`：切换到 Codex（可带问题，切换后直接发消息即可持续对话）",
  "- `/agy [#标签或ID]`：切换到 Antigravity 活窗口（可带问题，需先开启 `/agy-inbox`）",
  "- 直接发消息（无前缀）：继续与当前锁定的 Agent 和会话对话",
].join("\n");

async function replyWebhook(webhookUrl, title, markdownText) {
  if (!webhookUrl) return;
  const maxLen = 15000;
  const text =
    markdownText.length > maxLen
      ? markdownText.slice(0, maxLen) + "\n\n...(内容过长已截断)"
      : markdownText;

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      msgtype: "markdown",
      markdown: { title, text },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error(`[dingtalk-bridge] sessionWebhook 回复失败 (${res.status}): ${errText}`);
  }
}

async function formatListSummary(activeRoute) {
  const targetName = activeRoute?.target === "agy" ? "Antigravity (/agy)" : "Codex Desktop (/codex)";
  const lines = [
    "### 当前可用会话",
    `- **当前锁定目标**: \`${targetName}\` (\`${activeRoute?.selector || "默认/自动"}\`)`,
  ];

  let agyRes = null;
  let agyErr = "";
  try {
    agyRes = await callMcpTool(AGY_BRIDGE_MCP, "agy_list_sessions", {}, 15000);
  } catch (err) {
    agyErr = err.message;
  }

  let codexRes = null;
  let codexErr = "";
  try {
    codexRes = await callMcpTool(CODEX_BRIDGE_MCP, "codex_list_threads", { limit: 15 }, 15000);
  } catch (err) {
    codexErr = err.message;
  }

  const { items, agyLines, codexBoundLines, codexRecentLines } = buildIndexedList(agyRes, codexRes);

  lines.push("", "**Antigravity (`/agy`)**:");
  if (agyErr) {
    lines.push(`- 查询失败 (${agyErr})`);
  } else if (agyLines.length === 0) {
    lines.push("- （暂无，请先在 Antigravity 窗口运行 `/agy-inbox`）");
  } else {
    lines.push(...agyLines);
  }

  lines.push("", "**Codex Desktop (`/codex`)**:");
  if (codexErr) {
    lines.push(`- 查询失败 (${codexErr})`);
  } else if (codexBoundLines.length === 0 && codexRecentLines.length === 0) {
    lines.push("- （未发现活跃会话）");
  } else {
    if (codexBoundLines.length > 0) {
      lines.push("已绑定项目:", ...codexBoundLines);
    }
    if (codexRecentLines.length > 0) {
      lines.push("近期会话:", ...codexRecentLines);
    }
  }

  if (items.length > 0) {
    lines.push("", "发送 `/use <编号>` 快速切换（如 `/use 1` 或 `/use 1 你好`）。");
  }

  return { summary: lines.join("\n"), items };
}

const seenMessageIds = new Set();

function recordMessageId(id) {
  if (!id) return false;
  if (seenMessageIds.has(id)) return true;
  seenMessageIds.add(id);
  if (seenMessageIds.size > 500) {
    const first = seenMessageIds.values().next().value;
    seenMessageIds.delete(first);
  }
  return false;
}

const client = new DWClient({
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  keepAlive: true,
});

client.registerCallbackListener(TOPIC_ROBOT, async (res) => {
  const messageId = res?.headers?.messageId;
  if (messageId) {
    try {
      client.socketCallBackResponse(messageId, { status: "SUCCESS" });
    } catch {
      // ignore ack error
    }
  }
  if (recordMessageId(messageId)) {
    return;
  }

  let data;
  try {
    data = JSON.parse(res.data || "{}");
  } catch {
    return;
  }

  const rawText = extractMessageText(data);
  const msgtype = data?.msgtype || "unknown";
  const senderStaffId = data?.senderStaffId || "";
  const senderNick = data?.senderNick || "";
  const chatKey = data?.conversationId || senderStaffId || "default";
  const webhook = data?.sessionWebhook || "";

  console.log(
    `[DingTalk] msgtype=${msgtype} senderStaffId=${senderStaffId} nick=${senderNick} text=${JSON.stringify(rawText.slice(0, 80))}`
  );

  if (ALLOWED_SENDERS.size > 0 && !ALLOWED_SENDERS.has(senderStaffId)) {
    await replyWebhook(webhook, "无权限", "当前账号未在 `ALLOWED_SENDER_STAFF_IDS` 白名单中。");
    return;
  }

  const activeRoute = getActiveRoute(chatKey);
  const cmd = parseCommand(rawText, activeRoute);

  try {
    if (cmd.kind === "help") {
      await replyWebhook(webhook, "帮助", HELP_TEXT);
      return;
    }

    if (cmd.kind === "list") {
      const { summary, items } = await formatListSummary(activeRoute);
      saveLastList(chatKey, items);
      await replyWebhook(webhook, "会话列表", summary);
      return;
    }

    if (cmd.kind === "use") {
      const list = getLastList(chatKey);
      const item = list.find((x) => x.index === cmd.index);
      if (!item) {
        await replyWebhook(
          webhook,
          "未找到编号",
          `未找到编号 \`${cmd.index}\`，请先发送 \`/list\` 获取最新编号列表。`
        );
        return;
      }
      saveChatRoute(chatKey, item.target, item.selector);
      const name = item.target === "agy" ? "Antigravity" : "Codex Desktop";
      if (!cmd.message) {
        await replyWebhook(
          webhook,
          "已切换会话",
          `✅ 已切换到 **[${item.index}] ${name}** (\`${item.display}\`)，后续直接发消息即可持续对话。`
        );
        return;
      }
      cmd.target = item.target;
      cmd.selector = item.selector;
    }

    if (cmd.kind === "switch") {
      saveChatRoute(chatKey, cmd.target, cmd.selector);
      const name = cmd.target === "agy" ? "Antigravity" : "Codex Desktop";
      await replyWebhook(
        webhook,
        "已切换会话",
        `✅ 已锁定当前对话目标为 **${name}** (\`${cmd.selector || "默认/自动"}\`)，后续直接发消息即可持续对话。`
      );
      return;
    }

    if (cmd.updateRoute) {
      saveChatRoute(chatKey, cmd.target, cmd.selector);
    }

    if (cmd.target === "agy") {
      const targetSelector = cmd.selector || DEFAULT_AGY_TARGET;
      await replyWebhook(
        webhook,
        "处理中",
        `⏳ 已转发给 **Antigravity**${targetSelector ? ` (\`${targetSelector}\`)` : ""}，等待回复...`
      );
      const result = await askAntigravity(AGY_BRIDGE_MCP, {
        targetSelector,
        message: cmd.message,
      });
      if (result?.sessionId && !cmd.selector) {
        saveChatRoute(chatKey, "agy", result.sessionId);
      }
      if (result?.status === "completed") {
        await replyWebhook(webhook, "Antigravity 回复", result.reply || "（空回复）");
      } else {
        await replyWebhook(
          webhook,
          "Antigravity 状态",
          `状态：\`${result?.status || "unknown"}\`\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``
        );
      }
      return;
    }

    const targetSelector = cmd.selector || DEFAULT_CODEX_THREAD;
    await replyWebhook(
      webhook,
      "处理中",
      `⏳ 已转发给 **Codex Desktop**${targetSelector ? ` (\`${targetSelector}\`)` : ""}，等待回复...`
    );
    const result = await askCodex(CODEX_BRIDGE_MCP, {
      targetSelector,
      message: cmd.message,
    });
    if (result?.thread_id && !cmd.selector) {
      saveChatRoute(chatKey, "codex", result.thread_id);
    }
    if (result?.status === "completed") {
      await replyWebhook(webhook, "Codex 回复", result.reply || "（空回复）");
    } else {
      await replyWebhook(
        webhook,
        "Codex 状态",
        `状态：\`${result?.status || "unknown"}\`\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``
      );
    }
  } catch (err) {
    console.error("[dingtalk-bridge] 处理消息失败:", err);
    await replyWebhook(webhook, "执行出错", `❌ ${err.message || String(err)}`);
  }
});

console.log("[dingtalk-bridge] 正在连接钉钉 Stream 网关...");
await client.connect();
console.log("[dingtalk-bridge] 已连接钉钉 Stream 网关，等待消息中（Ctrl+C 退出）。");
