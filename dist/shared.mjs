import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

let cachedCodexExe = null;

export function getCodexHome() {
  return process.env.CODEX_HOME
    ? path.resolve(process.env.CODEX_HOME)
    : path.join(os.homedir(), ".codex");
}

export async function installedCodexExe() {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation",
    ],
    { windowsHide: true, timeout: 15000 }
  );
  const installLoc = stdout.trim();
  if (!installLoc) {
    throw new Error("Codex Desktop app package (OpenAI.Codex) was not found.");
  }
  const exePath = path.join(installLoc, "app", "resources", "codex.exe");
  if (!fs.existsSync(exePath)) {
    throw new Error(`Codex executable not found at: ${exePath}`);
  }
  return exePath;
}

export async function resolveCodexExe(forceRefresh = false) {
  if (process.env.CODEX_EXE) {
    if (fs.existsSync(process.env.CODEX_EXE)) return process.env.CODEX_EXE;
    throw new Error(`CODEX_EXE not found: ${process.env.CODEX_EXE}`);
  }
  if (!forceRefresh && cachedCodexExe && fs.existsSync(cachedCodexExe)) {
    return cachedCodexExe;
  }

  if (process.platform === "win32") {
    // Prefer user-writable copy (~/.codex/bin/codex.exe) so OpenSSH sessions avoid WindowsApps spawn EPERM
    const localCopy = path.join(getCodexHome(), "bin", "codex.exe");
    if (fs.existsSync(localCopy)) {
      cachedCodexExe = localCopy;
      return localCopy;
    }

    const exePath = await installedCodexExe();
    cachedCodexExe = exePath;
    return exePath;
  }

  // Fallback for non-Windows
  cachedCodexExe = "codex";
  return cachedCodexExe;
}

export async function queueCodexMessage(threadId, markedMessage) {
  const run = async (exe) => {
    const args = ["queue", "--thread", threadId, "--message", markedMessage];
    const script = /\.m?js$/i.test(exe);
    const res = await execFileAsync(script ? process.execPath : exe, script ? [exe, ...args] : args,
      { windowsHide: true, timeout: 30000 });
    return (res.stdout || res.stderr || "").trim();
  };
  const exe = await resolveCodexExe();
  try {
    return await run(exe);
  } catch (err) {
    if (err.code === "ENOENT") return run(await resolveCodexExe(true));
    const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join(" | ").trim();
    const hint =
      err.code === "EPERM" && exe.toLowerCase().includes("windowsapps")
        ? " (OpenSSH cannot spawn WindowsApps directly; copy codex.exe to ~/.codex/bin/codex.exe or set CODEX_EXE)"
        : "";
    throw new Error(`codex.exe queue failed: ${detail}${hint}`);
  }
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);

export function cleanUploads(dir) {
  const cutoff = Date.now() - 7 * 86400000;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      try {
        const file = path.join(dir, entry.name);
        const stat = fs.lstatSync(file);
        if (stat.isFile() && stat.mtimeMs < cutoff) fs.unlinkSync(file);
      } catch {
        // A locked or vanished file must not block a new upload.
      }
    }
  } catch {
    // Cleanup is best effort.
  }
}

function imageExtension(buf) {
  const header = buf.toString("hex", 0, 12);
  if (header.startsWith("89504e470d0a1a0a")) return ".png";
  if (header.startsWith("ffd8ff")) return ".jpg";
  if (header.startsWith("474946383761") || header.startsWith("474946383961")) return ".gif";
  if (/^52494646.{8}57454250/.test(header)) return ".webp";
  if (header.startsWith("424d")) return ".bmp";
  throw new Error("Unsupported image signature");
}

export function materializeImages(images, uploadDir) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const savedPaths = [];
  let cleanedUploads = false;
  for (const item of images.slice(0, 10)) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.dataBase64 === "string" && item.dataBase64.trim()) {
      const cleaned = item.dataBase64.trim().replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
      const buf = Buffer.from(cleaned, "base64");
      if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
        throw new Error(`Image size out of range (1B..10MiB): got ${buf.length} bytes`);
      }
      const rawName = path.basename(String(item.name || "image.png")).replace(/[^A-Za-z0-9._-]+/g, "_");
      const ext = imageExtension(buf);
      const safeName = (path.parse(rawName).name || "image") + ext;
      fs.mkdirSync(uploadDir, { recursive: true });
      const outPath = path.join(uploadDir, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${safeName}`);
      fs.writeFileSync(outPath, buf);
      if (!cleanedUploads) cleanUploads(uploadDir);
      cleanedUploads = true;
      savedPaths.push(outPath);
    } else if (typeof item.path === "string" && item.path.trim() && fs.existsSync(item.path.trim())) {
      const imagePath = path.resolve(item.path.trim());
      if (!ALLOWED_IMAGE_EXTS.has(path.extname(imagePath).toLowerCase())) {
        throw new Error("Unsupported image file extension");
      }
      savedPaths.push(imagePath);
    }
  }
  return savedPaths;
}

export function appendImagePathsToMessage(message, imagePaths) {
  if (!imagePaths || imagePaths.length === 0) return message;
  const block = [
    "[Attached image files (saved locally on this machine; inspect them directly)]",
    ...imagePaths.map((p) => `- ${p}`),
  ].join("\n");
  return `${message}\n\n${block}`;
}

export function startMcpServer(name, tools, callTool) {
  const { version } = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
  let buffer = Buffer.alloc(0);

  async function dispatch({ id, method, params }, framed) {
    if (id == null) return;
    const response = { jsonrpc: "2.0", id };
    try {
      if (method === "initialize") {
        const requested = params?.protocolVersion;
        response.result = {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version },
        };
      } else if (method === "ping") {
        response.result = {};
      } else if (method === "tools/list") {
        response.result = { tools };
      } else if (method === "tools/call") {
        response.result = await callTool(params?.name, params?.arguments || {});
      } else {
        response.error = { code: -32601, message: "Method not found: " + method };
      }
    } catch (err) {
      response.result = toolResult({ status: "error", error: err.message }, true);
    }
    const json = JSON.stringify(response);
    process.stdout.write(framed ? `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}` : json + "\n");
  }

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length) {
      const newline = buffer.indexOf(10);
      if (newline < 0) return;
      const first = buffer.toString("utf8", 0, newline).trim();
      if (!first) {
        buffer = buffer.subarray(newline + 1);
        continue;
      }
      const framed = /^content-(length|type):/i.test(first);
      let body = first;
      if (framed) {
        const end = buffer.indexOf("\r\n\r\n");
        const lf = buffer.indexOf("\n\n");
        const crlf = end >= 0 && (lf < 0 || end < lf);
        const headerEnd = crlf ? end : lf;
        if (headerEnd < 0) return;
        const header = buffer.toString("ascii", 0, headerEnd);
        const length = /^content-length:\s*(\d+)/im.exec(header);
        const start = headerEnd + (crlf ? 4 : 2);
        const stop = start + Number(length?.[1] || 0);
        if (buffer.length < stop) return;
        body = buffer.toString("utf8", start, stop);
        buffer = buffer.subarray(stop);
      } else {
        buffer = buffer.subarray(newline + 1);
      }
      try {
        const msg = JSON.parse(body);
        if (msg && typeof msg === "object") void dispatch(msg, framed);
      } catch (err) {
        console.error(`[${name}] Invalid JSON: ${err.message}`);
      }
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

export function toolResult(value, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], isError };
}
