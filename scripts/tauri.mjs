import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const args = process.argv.slice(2);
const env = { ...process.env };

if (args[0] === "build" || args[0] === "bundle") {
  const defaultKey = path.join(os.homedir(), ".tauri", "wallsong.key");
  if (!env.TAURI_SIGNING_PRIVATE_KEY) {
    if (fs.existsSync(defaultKey)) {
      env.TAURI_SIGNING_PRIVATE_KEY = defaultKey;
    } else if (!args.includes("--no-bundle")) {
      const nosign = path.join(root, "src-tauri", "tauri.nosign.conf.json");
      const sep = args.indexOf("--");
      const extra = ["--config", nosign];
      if (sep === -1) args.push(...extra);
      else args.splice(sep, 0, ...extra);
    }
  }
  if (env.TAURI_SIGNING_PRIVATE_KEY === defaultKey && env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === undefined) {
    env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "";
  }
}

const result = spawnSync(process.execPath, [cli, ...args], {
  cwd: root,
  env,
  stdio: "inherit",
});

process.exit(result.status ?? 1);
