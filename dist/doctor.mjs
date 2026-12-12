import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCodexHome, installedCodexExe, resolveCodexExe } from "./shared.mjs";
import { walkJsonlFiles, loadBindings, THREADS_FILE } from "./mcp-server.mjs";
import { getSessionsDir, listSessionsWithStatus } from "./agy-mcp-server.mjs";
import { loadDotEnv } from "../dingtalk/src/router.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const home = getCodexHome();
const ok = msg => console.log("✅", msg);
const warn = msg => console.log("⚠️", msg);
function fail(msg) {
  console.log("❌", msg);
  process.exitCode = 1;
}

if (Number(process.versions.node.split(".")[0]) >= 20) ok("Node " + process.version);
else fail("Node " + process.version + "，请安装 Node.js 20 或更高版本。");

try {
  const exe = await resolveCodexExe();
  if (!fs.statSync(exe).isFile()) throw new Error("路径不是文件");
  if (/[\\/]WindowsApps[\\/]/i.test(exe)) warn(exe + "，SSH 场景请运行 setup.ps1 -CopyCodexExe 复制到 " + path.join(home, "bin"));
  else ok("Codex " + exe);
} catch {
  fail("未找到 codex.exe，请安装 Codex Desktop 或设置 CODEX_EXE。");
}

const localExe = path.join(home, "bin", "codex.exe");
if (process.platform === "win32" && fs.existsSync(localExe)) {
  try {
    const installed = fs.statSync(await installedCodexExe());
    const local = fs.statSync(localExe);
    if (local.size !== installed.size || local.mtimeMs !== installed.mtimeMs) {
      warn("Codex 已更新，请重新运行 setup.ps1 -CopyCodexExe");
    } else {
      ok("codex.exe 副本与安装版一致");
    }
  } catch {
    warn("无法核对 codex.exe 副本，请检查 WindowsApps 安装版。");
  }
}

const dir = path.join(home, "sessions");
const files = await walkJsonlFiles(dir);
const threads = new Set();
for (const file of files) {
  const id = path.basename(file).match(/(?:^|-)([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:_[^.]+)?\.jsonl$/i);
  if (id) threads.add(id[1].toLowerCase());
}
if (threads.size) ok(dir + "，会话数 " + threads.size);
else warn(dir + (fs.existsSync(dir) ? "，会话数 0" : " 不存在，会话数 0") + "，请在 Codex Desktop 创建会话。");

try {
  const entries = Object.entries(await loadBindings());
  console.log("绑定文件 " + THREADS_FILE);
  if (!entries.length) warn("threads.json 暂无绑定，可用 codex_bind_thread 绑定项目。");
  for (const [cwd, item] of entries) {
    const id = String(item?.threadId || "");
    const label = cwd + " → " + id;
    if (threads.has(id.toLowerCase())) ok(label + " 会话文件存在");
    else warn(label + " 缺少会话文件，请检查 CODEX_HOME 或重新绑定。");
  }
} catch {
  fail("无法读取 " + THREADS_FILE + "，请检查权限和 JSON 格式。");
}

const sessions = listSessionsWithStatus();
if (!sessions.length) warn("Antigravity 暂无收件箱，请运行 /agy-inbox。");
else ok("Antigravity " + getSessionsDir() + "，含旧版会话共 " + sessions.length + " 个");
for (const s of sessions) {
  const label = "Antigravity " + (s.label || s.sessionId) + " " + s.effectiveStatus;
  if (s.effectiveStatus === "offline") warn(label + "，请重新运行 /agy-inbox。");
  else ok(label);
}

const config = path.join(home, "config.toml");
try {
  const toml = fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "";
  const section = toml.split(/^[ \t]*\[/m).slice(1).find(s => /^mcp_servers\.agy_bridge\]/.test(s));
  const cmd = section?.match(/^[ \t]*command\s*=\s*('([^']*)'|"(?:\\.|[^"\\])*")/m);
  const exe = cmd && (cmd[2] ?? JSON.parse(cmd[1]));
  if (!section) warn(config + " 未注册 agy_bridge，请运行 setup.ps1 -RegisterAgyBridge。");
  else if (exe && path.isAbsolute(exe) && fs.statSync(exe, { throwIfNoEntry: false })?.isFile()) ok("agy_bridge " + exe);
  else if (exe === "ssh" || exe === "node") warn("agy_bridge 已注册，请手动核实 " + exe + " 及 args 中的路径。");
  else warn("agy_bridge 已注册，请修正 " + config + " 中的 command 路径。");
} catch {
  fail("请检查 " + config + " 的权限和 agy_bridge 配置。");
}

const dt = path.join(root, "dingtalk");
const envFile = path.join(dt, ".env");
try {
  if (fs.existsSync(envFile)) {
    loadDotEnv(envFile);
    ok("钉钉 .env 存在");
  } else warn("可选钉钉网关未配置，请复制 dingtalk/.env.example 为 .env。");
  for (const key of ["DINGTALK_CLIENT_ID", "DINGTALK_CLIENT_SECRET"]) {
    if (process.env[key]?.trim()) ok(key + " 已填写");
    else warn("启用钉钉请填写 " + key);
  }
  if (process.env.ALLOWED_SENDER_STAFF_IDS?.split(",").some(x => x.trim())) ok("钉钉白名单已配置");
  else if (process.env.ALLOW_ALL_SENDERS?.trim().toLowerCase() === "true") warn("ALLOW_ALL_SENDERS=true，所有人可用，建议配置白名单。");
  else warn("钉钉默认拒绝所有人，请设置 ALLOWED_SENDER_STAFF_IDS。");
} catch {
  warn("请检查 dingtalk/.env 读取权限。");
}
if (fs.existsSync(path.join(dt, "node_modules/dingtalk-stream/package.json"))) ok("钉钉依赖已安装");
else warn("钉钉依赖未安装，启用时运行 setup.ps1 -SetupDingTalk。");
