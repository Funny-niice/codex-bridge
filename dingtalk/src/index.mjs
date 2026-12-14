import { appendImagePathsToMessage, cleanUploads } from "../../dist/shared.mjs";
import { DWClient, TOPIC_ROBOT } from "dingtalk-stream";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  askAntigravity,
  askCodex,
  loadDotEnv,
  buildIndexedList,
  compactName,
  callMcpTool,
  extensionFromContentType,
  extractImageDownloadCodes,
  extractMessageText,
  isWebhookExpired,
  parseCommand,
  parseReplyAttachments,
  sanitizeDingTalkMarkdown,
  MAX_REPLY_BYTES,
} from "./router.mjs";
import crypto from "node:crypto";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

loadDotEnv(path.join(ROOT, ".env"));

const CLIENT_ID = (process.env.DINGTALK_CLIENT_ID || "").trim();
const CLIENT_SECRET = (process.env.DINGTALK_CLIENT_SECRET || "").trim();
const DEFAULT_TARGET = (process.env.DEFAULT_TARGET || "codex").trim().toLowerCase();
const CARD_TEMPLATE_ID = (process.env.DINGTALK_CARD_TEMPLATE_ID || "").trim();
const CARD_TITLE_KEY = (process.env.DINGTALK_CARD_TITLE_KEY || "title").trim();
const CARD_CONTENT_KEY = (process.env.DINGTALK_CARD_CONTENT_KEY || "content").trim();
const DEFAULT_CODEX_THREAD = (process.env.DEFAULT_CODEX_THREAD || "").trim();
const DEFAULT_AGY_TARGET = (process.env.DEFAULT_AGY_TARGET || "").trim();
const MAX_WAIT_SECONDS = Math.max(0, Number.parseInt(process.env.MAX_WAIT_SECONDS || "0", 10) || 0);
const CODEX_BRIDGE_MCP = (
  process.env.CODEX_BRIDGE_MCP ||
  path.resolve(ROOT, "..", "dist", "mcp-server.mjs")
).trim();
const AGY_BRIDGE_MCP = (
  process.env.AGY_BRIDGE_MCP ||
  path.resolve(ROOT, "..", "dist", "agy-mcp-server.mjs")
).trim();

const ALLOW_ALL_SENDERS = process.env.ALLOW_ALL_SENDERS?.trim().toLowerCase() === "true";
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

function saveChatRoutes(routes) {
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(routes, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, STATE_FILE);
}

function saveChatRoute(chatKey, target, selector, display = "") {
  const routes = loadChatRoutes();
  const prev = routes[chatKey] || {};
  routes[chatKey] = {
    ...prev,
    target,
    selector: selector || "",
    display,
    updatedAt: new Date().toISOString(),
  };
  saveChatRoutes(routes);
}

function saveLastList(chatKey, items) {
  const routes = loadChatRoutes();
  const prev = routes[chatKey] || {};
  routes[chatKey] = {
    ...prev,
    lastList: items,
    listUpdatedAt: new Date().toISOString(),
  };
  saveChatRoutes(routes);
}

function getLastList(chatKey) {
  const routes = loadChatRoutes();
  return Array.isArray(routes[chatKey]?.lastList) ? routes[chatKey].lastList : [];
}

function getActiveRoute(chatKey) {
  const routes = loadChatRoutes();
  const saved = routes[chatKey];
  if (saved && (saved.target === "agy" || saved.target === "codex")) {
    return { target: saved.target, selector: saved.selector || "", display: saved.display || "" };
  }
  return {
    target: DEFAULT_TARGET === "agy" ? "agy" : "codex",
    selector: DEFAULT_TARGET === "agy" ? DEFAULT_AGY_TARGET : DEFAULT_CODEX_THREAD,
  };
}

const HELP_TEXT = [
  "### 钉钉 AI 桥接指令",
  "- `/list` 或 `/status`：查看编号会话列表与当前锁定目标",
  "- `/list full`：查看离线会话、完整路径与 ID",
  "- `/use a1` 切换到 Antigravity，`/use c1` 切换到 Codex，可附带问题",
  "- `/codex [#项目或ID]`：切换到 Codex（可带问题，切换后直接发消息即可持续对话）",
  "- `/agy [#标签或ID]`：切换到 Antigravity 会话（可带问题）",
  "- 直接发消息（无前缀）：继续与当前锁定的 Agent 和会话对话",
].join("\n");

let cachedToken = { token: "", expiresAt: 0 };

async function getOpenApiAccessToken() {
  if (cachedToken.token && Date.now() < cachedToken.expiresAt) {
    return cachedToken.token;
  }
  const res = await fetch("https://api.dingtalk.com/v1.0/oauth2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ appKey: CLIENT_ID, appSecret: CLIENT_SECRET }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.accessToken) {
    throw new Error(`获取钉钉 accessToken 失败 (${res.status}): ${JSON.stringify(data)}`);
  }
  const expireSec = Number(data.expireIn || 7200);
  cachedToken = {
    token: data.accessToken,
    expiresAt: Date.now() + Math.max(60, expireSec - 120) * 1000,
  };
  return cachedToken.token;
}

async function sendRobotMessage(ctx, msgKey, params) {
  const token = await getOpenApiAccessToken();
  const robotCode = ctx.robotCode || CLIENT_ID;
  const isGroup = ctx.conversationType === "2" && ctx.conversationId;
  const url = isGroup
    ? "https://api.dingtalk.com/v1.0/robot/groupMessages/send"
    : "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend";
  const body = {
    robotCode,
    ...(isGroup ? { openConversationId: ctx.conversationId } : { userIds: [ctx.senderStaffId] }),
    msgKey,
    msgParam: JSON.stringify(params),
  };

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-acs-dingtalk-access-token": token,
    },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify(body),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || result.errcode || result.invalidStaffIdList?.length || result.flowControlledStaffIdList?.length) {
    throw new Error("发送失败 " + (result.code || result.errcode || (res.ok ? "接收人无效或限流" : res.status)));
  }
}

async function sendInteractiveCard(ctx, title, content) {
  const token = await getOpenApiAccessToken();
  const robotCode = ctx.robotCode || CLIENT_ID;
  const isGroup = ctx.conversationType === "2" && ctx.conversationId;
  const openSpaceId = isGroup
    ? `dtv1.card//im_group.${ctx.conversationId}`
    : `dtv1.card//im_robot.${ctx.senderStaffId}`;
  const body = {
    cardTemplateId: CARD_TEMPLATE_ID,
    outTrackId: `card_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
    callbackType: "STREAM",
    cardData: {
      cardParamMap: {
        title: String(title),
        content: String(content),
        markdown: String(content),
        msgContent: String(content),
        text: String(content),
        sys_full_json_obj: JSON.stringify({ config: { autoLayout: true } }),
        [CARD_TITLE_KEY]: String(title),
        [CARD_CONTENT_KEY]: String(content),
      },
    },
    openSpaceId,
    ...(isGroup
      ? {
          imGroupOpenSpaceModel: { supportForward: true, lastMessageI18n: { ZH_CN: String(title) } },
          imGroupOpenDeliverModel: { robotCode },
        }
      : {
          userId: ctx.senderStaffId,
          userIdType: 1,
          imRobotOpenSpaceModel: { supportForward: true, lastMessageI18n: { ZH_CN: String(title) } },
          imRobotOpenDeliverModel: { spaceType: "IM_ROBOT", robotCode },
        }),
  };

  const res = await fetch("https://api.dingtalk.com/v1.0/card/instances/createAndDeliver", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-acs-dingtalk-access-token": token,
    },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify(body),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || result.errcode || result.code) {
    throw new Error(`卡片投放失败 (${res.status}): ${JSON.stringify(result)}`);
  }
}

async function sendAttachment(ctx, { file, name, image, type }) {
  const token = await getOpenApiAccessToken();
  const data = await fs.promises.readFile(file);
  if (data.length > MAX_REPLY_BYTES) throw new Error("超过 20 MB");
  const form = new FormData();
  const mime = image ? "image/" + (type === "jpg" ? "jpeg" : type) : "application/octet-stream";
  form.append("media", new Blob([data], { type: mime }), name);
  const url = new URL("https://oapi.dingtalk.com/media/upload");
  url.searchParams.set("access_token", token);
  url.searchParams.set("type", image ? "image" : "file");
  const res = await fetch(url, { method: "POST", body: form, signal: AbortSignal.timeout(30000) });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || result.errcode || !result.media_id) {
    throw new Error("上传失败 " + (result.errcode || res.status));
  }
  const mediaId = result.media_id;
  if (image) await sendRobotMessage(ctx, "sampleImageMsg", { photoURL: mediaId });
  else await sendRobotMessage(ctx, "sampleFile", { mediaId, fileName: name, fileType: type });
}

async function replyWithAttachments(ctx, title, reply) {
  const { text, files, skipped } = parseReplyAttachments(reply);
  for (const file of files) {
    try {
      await sendAttachment(ctx, file);
    } catch (err) {
      const reason = /^(上传失败|发送失败|超过 20 MB)/.test(err.message)
        ? err.message : "读取、鉴权或网络请求失败";
      skipped.push(file.name + "（" + reason + "）");
    }
  }
  const note = skipped.length ? "\n\n未发送：" + skipped.join("、").slice(0, 3000) : "";
  await replyMessage(ctx, title, text, note);
}

async function downloadDingTalkImage(downloadCode, robotCode) {
  const token = await getOpenApiAccessToken();
  const dlRes = await fetch("https://api.dingtalk.com/v1.0/robot/messageFiles/download", {
    signal: AbortSignal.timeout(15000),
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-acs-dingtalk-access-token": token,
    },
    body: JSON.stringify({ downloadCode, robotCode: robotCode || CLIENT_ID }),
  });
  const dlData = await dlRes.json().catch(() => ({}));
  if (!dlRes.ok || !dlData?.downloadUrl) {
    throw new Error(`获取钉钉图片下载链接失败 (${dlRes.status}): ${JSON.stringify(dlData)}`);
  }

  const fileRes = await fetch(dlData.downloadUrl, { signal: AbortSignal.timeout(30000) });
  if (!fileRes.ok) {
    throw new Error(`下载钉钉图片失败 (${fileRes.status})`);
  }
  const buf = Buffer.from(await fileRes.arrayBuffer());
  const ext = extensionFromContentType(fileRes.headers.get("content-type"));
  const uploadDir = path.join(ROOT, "uploads");
  fs.mkdirSync(uploadDir, { recursive: true });
  const filePath = path.join(uploadDir, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}${ext}`);
  fs.writeFileSync(filePath, buf);
  cleanUploads(uploadDir);
  return filePath;
}

async function replyMessage(ctx, title, markdownText, note = "") {
  const sanitized = sanitizeDingTalkMarkdown(markdownText);
  const maxLen = 15000 - note.length - 20;
  const text = (
    sanitized.length > maxLen
      ? sanitized.slice(0, maxLen) + "\n\n...(内容过长已截断)"
      : sanitized) + note;

  if (CARD_TEMPLATE_ID) {
    try {
      await sendInteractiveCard(ctx, title, text);
      return;
    } catch (err) {
      console.warn(`[dingtalk-bridge] 互动卡片发送失败，降级普通回复: ${err.message}`);
    }
  }

  if (ctx.webhook && !isWebhookExpired(ctx.webhookExpiredTime)) {
    try {
      const res = await fetch(ctx.webhook, {
        signal: AbortSignal.timeout(15000),
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          msgtype: "markdown",
          markdown: { title, text },
        }),
      });
      if (res.ok) return;
      const errText = await res.text().catch(() => "");
      console.warn(`[dingtalk-bridge] sessionWebhook 回复失败 (${res.status})，切换 OpenAPI 兜底: ${errText}`);
    } catch (err) {
      console.warn(`[dingtalk-bridge] sessionWebhook 异常，切换 OpenAPI 兜底: ${err.message}`);
    }
  } else {
    console.log("[dingtalk-bridge] sessionWebhook 已过期或缺失，使用 OpenAPI 主动推送回复...");
  }

  await sendRobotMessage(ctx, "sampleMarkdown", { title, text });
}

function routeDisplay(route, items, full = false) {
  const saved = route.display || items.find(x =>
    x.target === route.target && x.selector === route.selector)?.display;
  if (saved) return compactName(saved);
  const selector = route.selector || "";
  return full ? selector : compactName(path.win32.basename(selector));
}

async function formatListSummary(activeRoute, { full = false } = {}) {
  const targetName = activeRoute?.target === "agy" ? "Antigravity (/agy)" : "Codex Desktop (/codex)";

  const [agy, codex] = await Promise.allSettled([
    callMcpTool(AGY_BRIDGE_MCP, "agy_list_sessions", {}, 15000),
    callMcpTool(CODEX_BRIDGE_MCP, "codex_list_threads", { limit: 15 }, 15000),
  ]);
  const agyErr = agy.reason?.message;
  const codexErr = codex.reason?.message;
  const agyRes = agy.value;
  const codexRes = codex.value;

  const { items, agyLines, codexBoundLines, codexRecentLines } = buildIndexedList(agyRes, codexRes, { full });
  const display = routeDisplay(activeRoute, items, full) || "默认/自动";
  const lines = [
    "### 当前可用会话",
    `- **当前锁定目标**: \`${targetName}\` (\`${display}\`)`,
  ];

  lines.push("", "**Antigravity (`/agy`)**:");
  if (agyErr) {
    lines.push(`- 查询失败 (${agyErr})`);
  } else if (agyLines.length === 0) {
    lines.push("- （暂无，请检查 Antigravity Sidecar）");
  } else {
    lines.push(...agyLines);
  }

  lines.push("", "**Codex (`/codex`)**:");
  if (codexErr) {
    lines.push(`- 查询失败 (${codexErr})`);
  } else if (codexBoundLines.length === 0 && codexRecentLines.length === 0) {
    lines.push("- （未发现活跃会话）");
  } else if (!full) {
    lines.push(...codexBoundLines, ...codexRecentLines);
  } else {
    if (codexBoundLines.length > 0) {
      lines.push("已绑定项目:", ...codexBoundLines);
    }
    if (codexRecentLines.length > 0) {
      lines.push("近期会话:", ...codexRecentLines);
    }
  }

  if (items.length > 0) {
    lines.push("", "发送 `/use a1` 或 `/use c1` 切换（`/list full` 查看完整路径与 ID）");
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
  const downloadCodes = extractImageDownloadCodes(data);
  const msgtype = data?.msgtype || "unknown";
  const senderStaffId = data?.senderStaffId || "";
  const senderNick = data?.senderNick || "";
  const chatKey = data?.conversationId || senderStaffId || "default";
  const ctx = {
    webhook: data?.sessionWebhook || "",
    webhookExpiredTime: Number(data?.sessionWebhookExpiredTime || 0),
    conversationType: String(data?.conversationType || "1"),
    conversationId: data?.conversationId || "",
    senderStaffId,
    robotCode: data?.robotCode || CLIENT_ID,
  };

  console.log(
    `[DingTalk] msgtype=${msgtype} images=${downloadCodes.length} senderStaffId=${senderStaffId} nick=${senderNick} text=${JSON.stringify(rawText.slice(0, 80))}`
  );

  try {
    if (ALLOWED_SENDERS.size ? !ALLOWED_SENDERS.has(senderStaffId) : !ALLOW_ALL_SENDERS) {
      console.warn(`[dingtalk-bridge] 拒绝访问 senderStaffId=${senderStaffId}`);
      await replyMessage(ctx, "无权限", "请管理员将 senderStaffId 加入 .env 的 ALLOWED_SENDER_STAFF_IDS 并重启网关。");
      return;
    }

    const activeRoute = getActiveRoute(chatKey);
    const effectiveText = rawText || (downloadCodes.length > 0 ? "请查看并分析这些图片" : "");
    const cmd = parseCommand(effectiveText, activeRoute);
    if (cmd.kind === "help") {
      await replyMessage(ctx, "帮助", HELP_TEXT);
      return;
    }

    if (cmd.kind === "list") {
      const { summary, items } = await formatListSummary(activeRoute, { full: cmd.full });
      saveLastList(chatKey, items);
      await replyMessage(ctx, "会话列表", summary);
      return;
    }

    if (cmd.kind === "cardtest") {
      if (!CARD_TEMPLATE_ID) {
        await replyMessage(ctx, "未配置卡片模板", "请先在 `dingtalk/.env` 中设置 `DINGTALK_CARD_TEMPLATE_ID`。");
        return;
      }
      try {
        await sendInteractiveCard(
          ctx,
          "Codex · Agent-bridge",
          "互动卡片测试成功。\n\n- **状态**：已连通 `createAndDeliver`\n- **排版**：支持列表与表格对比\n\n| 文件 | 说明 |\n|---|---|\n| `router.mjs` | 路由与精简列表 |\n| `index.mjs` | 钉钉网关与卡片 |"
        );
      } catch (err) {
        await replyMessage(ctx, "卡片测试失败", `❌ ${err.message || String(err)}`);
      }
      return;
    }

    if (cmd.kind === "use") {
      const list = getLastList(chatKey);
      const item = list.find((x) => String(x.index).toLowerCase() === String(cmd.index).toLowerCase());
      if (!item) {
        await replyMessage(
          ctx,
          "未找到编号",
          `未找到编号 \`${cmd.index}\`，请先发送 \`/list\` 获取最新编号列表。`
        );
        return;
      }
      saveChatRoute(chatKey, item.target, item.selector, item.display);
      const name = item.target === "agy" ? "Antigravity" : "Codex Desktop";
      if (!cmd.message && downloadCodes.length) cmd.message = "请查看并分析这些图片";
      if (!cmd.message) {
        await replyMessage(
          ctx,
          "已切换会话",
          `✅ 已切换到 **[${item.index}] ${name}** · \`${item.display}\``
        );
        return;
      }
      cmd.target = item.target;
      cmd.selector = item.selector;
      cmd.display = item.display;
    } else if (cmd.target === activeRoute.target && cmd.selector === activeRoute.selector) {
      cmd.display = activeRoute.display;
    }

    if (cmd.kind === "switch") {
      saveChatRoute(chatKey, cmd.target, cmd.selector, cmd.display);
      const name = cmd.target === "agy" ? "Antigravity" : "Codex Desktop";
      await replyMessage(
        ctx,
        "已切换会话",
        `✅ 已切换到 **${name}**${cmd.selector ? ` · \`${cmd.selector}\`` : ""}`
      );
      return;
    }

    if (cmd.updateRoute) {
      saveChatRoute(chatKey, cmd.target, cmd.selector, cmd.display);
    }

    const routeVersion = loadChatRoutes()[chatKey]?.updatedAt;
    const imagePaths = [];
    for (const code of downloadCodes.slice(0, 10)) {
      imagePaths.push(await downloadDingTalkImage(code, ctx.robotCode));
    }
    const message = appendImagePathsToMessage(cmd.message, imagePaths) +
      "\n钉钉回传仅限用户要求的本机附件，图片用 ![说明](<绝对路径>)，文件用 [[file:绝对路径]]。";
    const agy = cmd.target === "agy";
    const name = agy ? "Antigravity" : "Codex Desktop";
    const targetSelector = cmd.selector || (agy ? DEFAULT_AGY_TARGET : DEFAULT_CODEX_THREAD);
    const display = routeDisplay({ ...cmd, selector: targetSelector }, getLastList(chatKey));
    const displayTarget = display ? `${name} · ${display}` : name;
    await replyMessage(ctx, "处理中", `⏳ 已转发给 **${displayTarget}**，等待回复...`);
    const ask = agy ? askAntigravity : askCodex;
    const result = await ask(agy ? AGY_BRIDGE_MCP : CODEX_BRIDGE_MCP, {
      targetSelector,
      message,
      maxWaitSeconds: MAX_WAIT_SECONDS,
    });
    const resolved = agy ? result?.sessionId : result?.thread_id;
    if (resolved && !cmd.selector && loadChatRoutes()[chatKey]?.updatedAt === routeVersion) {
      saveChatRoute(chatKey, cmd.target, resolved, display);
    }
    const title = agy ? "Antigravity" : "Codex";
    if (result?.status === "completed") {
      await replyWithAttachments(ctx, title + " 回复", result.reply || "（空回复）");
    } else {
      const status = result?.status || "unknown";
      const hint = status === "offline"
        ? "Sidecar 已离线，消息可能已送达，请检查原会话，勿重复发送。"
        : status === "in_flight"
          ? "⚠️ 上一条任务尚未完成，本条消息未发送，请稍后重发。"
          : ["pending", "queued", "timeout"].includes(status)
            ? `⏳ 仍在处理中（状态：\`${status}\`），请稍后再问。`
            : `未能完成请求（状态：\`${status}\`），请检查目标会话。`;
      await replyMessage(ctx, title + " 状态", hint);
    }
  } catch (err) {
    console.error("[dingtalk-bridge] 处理消息失败:", err);
    try {
      await replyMessage(ctx, "执行出错", `❌ ${err.message || String(err)}`);
    } catch (replyErr) {
      console.error("[dingtalk-bridge] 发送错误提示失败:", replyErr);
    }
  }
});

console.log("[dingtalk-bridge] 正在连接钉钉 Stream 网关...");
await client.connect();
console.log("[dingtalk-bridge] 已连接钉钉 Stream 网关，等待消息中（Ctrl+C 退出）。");
