import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("Windows setup backs up only changes and limits uninstall to this checkout", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge setup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(root, "home");
  const config = path.join(home, "config.toml");
  const state = path.join(root, "state");
  const inbox = path.join(root, "inbox");
  const uploads = path.join(home, "bridge-uploads");
  for (const dir of [state, inbox, uploads, path.join(root, "dist"), path.join(home, "bin")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.copyFileSync(new URL("../setup.ps1", import.meta.url), path.join(root, "setup.ps1"));
  const launcher = path.join(root, "dist/agy-run.cmd");
  const local = path.join(home, "bin/codex.exe");
  for (const file of [launcher, local, path.join(root, "dist/doctor.mjs")]) fs.writeFileSync(file, "");
  const source = path.join(root, "WindowsApps", "stub", "codex.exe");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, "new version");
  const before = "[other]\nx = 1\n";
  const after = "[mcp_servers.agy_bridge_remote]\ncommand = 'ssh'\n";
  const original = before + "[mcp_servers.agy_bridge]\ncommand = 'old.cmd'\nargs = []\n" + after;
  fs.writeFileSync(config, original);
  // Simulate the process inventory. No real process is enumerated or stopped.
  const mock = String.raw`
    function Get-CimInstance {
      $i = 0
      foreach ($suffix in @('\dist\mcp-server.mjs" --wait',
        '\dingtalk\src\index.mjs"', '-other\dist\mcp-server.mjs" --wait', '\dist\agy-mcp-server.mjs"')) {
        [pscustomobject]@{ ProcessId = ++$i; CommandLine = 'node "' + $env:TEST_ROOT + $suffix }
      }
    }
    function Stop-Process { param($Id) Write-Host "mock-stop=$Id" }
    & .\setup.ps1 `;
  const run = flags => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", mock + flags], {
    cwd: root, encoding: "utf8", windowsHide: true,
    env: { ...process.env, TEST_ROOT: root, CODEX_EXE: source, CODEX_HOME: home, AGY_BRIDGE_DIR: inbox, CODEX_BRIDGE_STATE_DIR: state },
  });
  assert.match(run("-RegisterAgyBridge"), /Expected/);
  assert.equal(fs.readFileSync(config, "utf8"), original);
  run("-RegisterAgyBridge -Force");
  const updated = fs.readFileSync(config, "utf8");
  assert.equal(updated, original.replace("'old.cmd'", JSON.stringify(launcher)));
  assert.equal(fs.statSync(local).size, 0);
  run("-RegisterAgyBridge -CopyCodexExe");
  assert.equal(fs.readFileSync(local, "utf8"), "new version");
  assert.equal(fs.statSync(local).mtimeMs, fs.statSync(source).mtimeMs);
  const output = run("-Uninstall");
  assert.deepEqual(output.match(/mock-stop=\d/g), ["mock-stop=1", "mock-stop=2"]);
  assert.equal(fs.readFileSync(config, "utf8"), before + after);
  const backups = fs.readdirSync(home).filter(x => x.endsWith(".bak")).sort();
  assert.deepEqual(backups.map(x => fs.readFileSync(path.join(home, x), "utf8")), [original, updated]);
  for (const dir of [state, inbox, uploads]) assert.ok(fs.existsSync(dir));
  fs.mkdirSync(path.join(inbox, "sidecar", "requests"), { recursive: true });
  run("-Uninstall -PurgeState");
  for (const dir of [state, inbox, uploads]) assert.ok(!fs.existsSync(dir));
  assert.ok(fs.existsSync(local));
});
