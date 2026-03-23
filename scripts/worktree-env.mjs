#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_FILE = path.join(ROOT_DIR, ".worktree.env");
const DEFAULT_SERVER_PORT = 3000;
const DEFAULT_WXT_PORT = 3001;
const PORT_STEP = 10;
const MAX_SLOT = 999;
const PNPM_VERSION = "10.26.2";

function main() {
  const command = process.argv[2] ?? "help";

  switch (command) {
    case "init":
      initCommand();
      break;
    case "env":
      envCommand();
      break;
    case "doctor":
      void doctorCommand();
      break;
    case "run-server":
      runPnpmCommand(["turbo", "run", "dev", "--filter", "@tabber/server"]);
      break;
    case "run-extension":
      runPnpmCommand(["turbo", "run", "dev", "--filter", "@tabber/extension"]);
      break;
    case "run-dev":
      runPnpmCommand(["turbo", "run", "dev", "--filter", "@tabber/server", "--filter", "@tabber/extension"]);
      break;
    case "help":
    default:
      printHelp(command === "help" ? undefined : command);
      process.exit(command === "help" ? 0 : 1);
  }
}

function initCommand() {
  const info = ensureWorktreeEnv();

  console.log(`Initialized ${path.relative(ROOT_DIR, ENV_FILE) || ".worktree.env"} for ${info.worktreeName}.`);
  console.log(`Server URL: ${info.serverUrl}`);
  console.log(`Extension origin: ${info.wxtOrigin}`);
  console.log("Sync token source: generated in .worktree.env");
}

function envCommand() {
  ensureWorktreeEnv();
  process.stdout.write(fs.readFileSync(ENV_FILE, "utf8"));
}

async function doctorCommand() {
  const info = ensureWorktreeEnv();
  const env = loadEnvFile(ENV_FILE);
  const serverPortState = await checkPort(env.PORT);
  const extensionPortState = await checkPort(env.WXT_DEV_PORT);

  console.log(`Worktree: ${info.worktreeName}`);
  console.log(`Type: ${info.isPrimary ? "primary" : "linked"}`);
  console.log(`Slot: ${env.TABBER_WORKTREE_SLOT}`);
  console.log(`Env file: ${path.relative(ROOT_DIR, ENV_FILE) || ".worktree.env"}`);
  console.log(`Server URL: ${env.TABBER_SERVER_URL}`);
  console.log(`Extension origin: ${env.WXT_DEV_ORIGIN}`);
  console.log(`Sync token: ${env.TABBER_SYNC_TOKEN}`);
  console.log("Sync token source: generated in .worktree.env");
  console.log(`Server port ${env.PORT}: ${serverPortState}`);
  console.log(`Extension port ${env.WXT_DEV_PORT}: ${extensionPortState}`);
}

function runPnpmCommand(args) {
  const info = ensureWorktreeEnv();
  const env = {
    ...process.env,
    ...loadEnvFile(ENV_FILE),
  };

  console.log(`Using ${info.worktreeName} on ${env.TABBER_SERVER_URL} and ${env.WXT_DEV_ORIGIN}.`);

  const child = spawn(getPnpmCommand(), args, {
    cwd: ROOT_DIR,
    env,
    stdio: "inherit",
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }

    process.exit(code ?? 0);
  });

  child.on("error", (error) => {
    console.error("Failed to start pnpm:", error);
    process.exit(1);
  });
}

function ensureWorktreeEnv() {
  const info = getCurrentWorktreeInfo();
  const content = renderEnvFile(info);
  const current = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : null;

  if (current !== content) {
    fs.writeFileSync(ENV_FILE, content, "utf8");
  }

  return info;
}

function getCurrentWorktreeInfo() {
  const currentPath = fs.realpathSync(ROOT_DIR);
  const worktrees = getGitWorktrees();
  const slotMap = assignSlots(worktrees);
  const current = worktrees.find((worktree) => worktree.path === currentPath);

  if (!current) {
    throw new Error(`Unable to locate the current worktree in git worktree list: ${currentPath}`);
  }

  const slot = slotMap.get(current.path);
  if (slot === undefined) {
    throw new Error(`Unable to derive a worktree slot for ${current.path}`);
  }

  const worktreeName = sanitizeWorktreeName(
    current.isPrimary ? path.basename(ROOT_DIR) : path.basename(current.path)
  );
  const serverPort = DEFAULT_SERVER_PORT + slot * PORT_STEP;
  const wxtPort = DEFAULT_WXT_PORT + slot * PORT_STEP;
  const serverUrl = `http://localhost:${serverPort}`;
  const wxtOrigin = `http://localhost:${wxtPort}`;

  return {
    isPrimary: current.isPrimary,
    slot,
    worktreeName,
    serverPort,
    serverUrl,
    syncToken: `tabber-dev-token-${slot}`,
    wxtOrigin,
    wxtPort,
  };
}

function getGitWorktrees() {
  const output = execGit(["worktree", "list", "--porcelain"]);
  const records = output.trim().split(/\n(?=worktree )/);

  return records
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const lines = record.split("\n");
      const values = {};

      for (const line of lines) {
        const spaceIndex = line.indexOf(" ");
        if (spaceIndex === -1) {
          values[line] = true;
          continue;
        }

        const key = line.slice(0, spaceIndex);
        const value = line.slice(spaceIndex + 1);
        values[key] = value;
      }

      const worktreePath = fs.realpathSync(values.worktree);
      const gitPath = path.join(worktreePath, ".git");
      const isPrimary = fs.existsSync(gitPath) && fs.lstatSync(gitPath).isDirectory();

      return {
        branch: values.branch ? values.branch.replace("refs/heads/", "") : null,
        isPrimary,
        path: worktreePath,
      };
    });
}

function assignSlots(worktrees) {
  const slotMap = new Map();
  const usedSlots = new Set();

  const primary = worktrees.find((worktree) => worktree.isPrimary) ?? worktrees[0];
  if (!primary) {
    return slotMap;
  }

  slotMap.set(primary.path, 0);
  usedSlots.add(0);

  const linkedWorktrees = worktrees
    .filter((worktree) => worktree.path !== primary.path)
    .sort((left, right) => left.path.localeCompare(right.path));

  for (const worktree of linkedWorktrees) {
    const stableKey = `${worktree.path}|${worktree.branch ?? ""}`;
    let slot = 1 + (hashString(stableKey) % MAX_SLOT);

    while (usedSlots.has(slot)) {
      slot += 1;
      if (slot > MAX_SLOT) slot = 1;
    }

    slotMap.set(worktree.path, slot);
    usedSlots.add(slot);
  }

  return slotMap;
}

function renderEnvFile(info) {
  return [
    "# Generated by scripts/worktree-env.mjs. Safe to regenerate.",
    `TABBER_WORKTREE_NAME=${info.worktreeName}`,
    `TABBER_WORKTREE_SLOT=${info.slot}`,
    `PORT=${info.serverPort}`,
    `WXT_DEV_PORT=${info.wxtPort}`,
    `WXT_DEV_ORIGIN=${info.wxtOrigin}`,
    `TABBER_SYNC_TOKEN=${info.syncToken}`,
    `TABBER_SERVER_URL=${info.serverUrl}`,
    "",
  ].join("\n");
}

function loadEnvFile(filePath) {
  const content = fs.readFileSync(filePath, "utf8");
  const env = {};

  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const separatorIndex = line.indexOf("=");
    if (separatorIndex === -1) continue;

    const key = line.slice(0, separatorIndex);
    let value = line.slice(separatorIndex + 1);

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    env[key] = value;
  }

  return env;
}

function sanitizeWorktreeName(value) {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return normalized || "tabber";
}

function hashString(value) {
  let hash = 2166136261;

  for (const character of value) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }

  return hash >>> 0;
}

function execGit(args) {
  return execFileSync("git", args, {
    cwd: ROOT_DIR,
    encoding: "utf8",
  });
}

function getPnpmCommand() {
  return process.platform === "win32" ? "pnpm.cmd" : "pnpm";
}

function checkPort(portValue) {
  const port = parseInt(portValue, 10);

  return new Promise((resolve) => {
    const server = net.createServer();

    server.once("error", (error) => {
      if (error && typeof error === "object" && "code" in error && error.code === "EADDRINUSE") {
        resolve("busy");
        return;
      }

      resolve("unavailable");
    });

    server.once("listening", () => {
      server.close(() => resolve("available"));
    });

    server.listen(port, "127.0.0.1");
  });
}

function printHelp(invalidCommand) {
  if (invalidCommand) {
    console.error(`Unknown command: ${invalidCommand}`);
  }

  console.log("Usage: node scripts/worktree-env.mjs <init|env|doctor|run-server|run-extension|run-dev>");
  console.log(`pnpm is expected via Corepack using packageManager pnpm@${PNPM_VERSION}.`);
}

main();
