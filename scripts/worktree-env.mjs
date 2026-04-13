#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createPairRuntimePlan,
  launchPlaywrightBrowser as launchPlaywrightBrowserShared,
  resetPairProfileDir as resetPairProfileDirShared,
  waitForFile as waitForFileShared,
  waitForPort as waitForPortShared,
} from "./worktree-runtime.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const EXTENSION_DIR = path.join(ROOT_DIR, "apps/extension");
const ENV_FILE = path.join(ROOT_DIR, ".worktree.env");
const PAIR_PROFILE_A_DIR = path.join(ROOT_DIR, "apps/extension/.wxt/chrome-data/profile-a");
const PAIR_PROFILE_B_DIR = path.join(ROOT_DIR, "apps/extension/.wxt/chrome-data/profile-b");
const DEFAULT_SERVER_PORT = 3000;
const DEFAULT_WXT_PORT = 3001;
const PORT_STEP = 10;
const MAX_SLOT = 999;
const PNPM_VERSION = "10.26.2";
let activeProcesses = [];
let activePlaywrightContexts = [];
let forwardedSignal = false;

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
    case "run-pair":
      void runExtensionPair();
      break;
    case "run-pair-pw":
      void runExtensionPairWithPlaywright();
      break;
    case "run-dev":
      runPnpmCommand(["turbo", "run", "dev", "--filter", "@tabber/server", "--filter", "@tabber/extension"]);
      break;
    case "run-dev-pw":
      void runWorktreeDevWithPlaywright();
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
  const isWindows = process.platform === "win32";

  console.log(`Using ${info.worktreeName} on ${env.TABBER_SERVER_URL} and ${env.WXT_DEV_ORIGIN}.`);

  const child = spawn(getPnpmCommand(), args, {
    cwd: ROOT_DIR,
    detached: !isWindows,
    env,
    stdio: "inherit",
  });
  activeProcesses = [];
  trackProcess(child, !isWindows);
  forwardedSignal = false;

  const cleanupSignals = registerSignalForwarding();

  child.on("exit", (code, signal) => {
    cleanupSignals();
    activeProcesses = [];

    if (signal) {
      process.kill(process.pid, signal);
      return;
    }

    process.exit(code ?? 0);
  });

  child.on("error", (error) => {
    cleanupSignals();
    activeProcesses = [];
    console.error("Failed to start pnpm:", error);
    process.exit(1);
  });
}

async function runExtensionPair() {
  const pairPlan = createPairRuntimePlan();
  const { info, env } = pairPlan;
  const isWindows = process.platform === "win32";

  console.log(`Using ${info.worktreeName} on ${env.TABBER_SERVER_URL} and ${env.WXT_DEV_ORIGIN}.`);
  console.log("Starting two WXT browser sessions with isolated Chrome profiles for sync testing.");

  resetPairProfileDirShared(pairPlan.primary.profileDir);
  resetPairProfileDirShared(pairPlan.secondary.profileDir);

  activeProcesses = [];
  forwardedSignal = false;
  const cleanupSignals = registerSignalForwarding();
  let failed = false;

  const fail = (message, error) => {
    if (failed) return;
    failed = true;
    console.error(message, error ?? "");
    shutdownActiveProcesses("SIGTERM");
    setTimeout(() => process.exit(1), 100);
  };

  startExtensionDevSession(
    pairPlan.primary.env,
    pairPlan.primary.port,
    isWindows,
    pairPlan.primary.label,
    cleanupSignals,
    fail
  );

  try {
    await waitForPortShared(String(pairPlan.primary.port), 15000);
    await waitForFileShared(path.join(pairPlan.primary.buildDir, "manifest.json"), 15000);
    console.log("Opened Chrome profile A through WXT.");

    startExtensionDevSession(
      pairPlan.secondary.env,
      pairPlan.secondary.port,
      isWindows,
      pairPlan.secondary.label,
      cleanupSignals,
      fail
    );

    await waitForPortShared(String(pairPlan.secondary.port), 15000);
    await waitForFileShared(path.join(pairPlan.secondary.buildDir, "manifest.json"), 15000);
    console.log("Opened Chrome sync pair through WXT.");
  } catch (error) {
    fail("Failed to start the Chrome sync pair.", error);
  }
}

async function runExtensionPairWithPlaywright() {
  const pairPlan = createPairRuntimePlan({ browserDisabled: true });
  const { info, env } = pairPlan;
  const isWindows = process.platform === "win32";

  console.log(`Using ${info.worktreeName} on ${env.TABBER_SERVER_URL} and ${env.WXT_DEV_ORIGIN}.`);
  console.log("Starting two Playwright Chromium sessions with isolated profiles for sync testing.");

  resetPairProfileDirShared(pairPlan.primary.profileDir);
  resetPairProfileDirShared(pairPlan.secondary.profileDir);

  activeProcesses = [];
  activePlaywrightContexts = [];
  forwardedSignal = false;
  const cleanupSignals = registerSignalForwarding();
  let failed = false;

  const fail = (message, error) => {
    if (failed) return;
    failed = true;
    console.error(message, error ?? "");
    shutdownAuxiliaryProcesses();
    void shutdownPlaywrightContexts();
    shutdownActiveProcesses("SIGTERM");
    setTimeout(() => process.exit(1), 100);
  };

  startExtensionDevSession(
    pairPlan.primary.env,
    pairPlan.primary.port,
    isWindows,
    pairPlan.primary.label,
    cleanupSignals,
    fail
  );

  try {
    await waitForPortShared(String(pairPlan.primary.port), 15000);
    await waitForFileShared(path.join(pairPlan.primary.buildDir, "manifest.json"), 15000);
    const primaryBrowser = await launchPlaywrightBrowserShared({
      buildDir: pairPlan.primary.buildDir,
      label: pairPlan.primary.label,
      profileDir: pairPlan.primary.profileDir,
    });
    activePlaywrightContexts.push(primaryBrowser.context);
    console.log("Opened Playwright Chromium profile A.");

    startExtensionDevSession(
      pairPlan.secondary.env,
      pairPlan.secondary.port,
      isWindows,
      pairPlan.secondary.label,
      cleanupSignals,
      fail
    );

    await waitForPortShared(String(pairPlan.secondary.port), 15000);
    await waitForFileShared(path.join(pairPlan.secondary.buildDir, "manifest.json"), 15000);
    const secondaryBrowser = await launchPlaywrightBrowserShared({
      buildDir: pairPlan.secondary.buildDir,
      label: pairPlan.secondary.label,
      profileDir: pairPlan.secondary.profileDir,
    });
    activePlaywrightContexts.push(secondaryBrowser.context);
    console.log("Opened Playwright Chromium sync pair.");
  } catch (error) {
    fail("Failed to start the Playwright Chromium sync pair.", error);
  }
}

async function runWorktreeDevWithPlaywright() {
  const info = ensureWorktreeEnv();
  const env = {
    ...process.env,
    ...loadEnvFile(ENV_FILE),
  };
  const isWindows = process.platform === "win32";

  console.log(`Using ${info.worktreeName} on ${env.TABBER_SERVER_URL} and ${env.WXT_DEV_ORIGIN}.`);
  console.log("Starting server + WXT dev, then launching a Playwright-owned Chromium session.");

  activeProcesses = [];
  activePlaywrightContexts = [];
  forwardedSignal = false;
  const cleanupSignals = registerSignalForwarding();
  let failed = false;

  const fail = (message, error) => {
    if (failed) return;
    failed = true;
    console.error(message, error ?? "");
    shutdownAuxiliaryProcesses();
    void shutdownPlaywrightContexts();
    shutdownActiveProcesses("SIGTERM");
    setTimeout(() => process.exit(1), 100);
  };

  startManagedProcess(
    getPnpmCommand(),
    ["dev"],
    {
      cwd: path.join(ROOT_DIR, "apps/server"),
      detached: !isWindows,
      env,
      stdio: "inherit",
    },
    "server dev session",
    cleanupSignals,
    fail
  );

  startExtensionDevSession(
    {
      ...env,
      TABBER_CHROME_PROFILE_DIR: "./.wxt/chrome-data-playwright",
      TABBER_WXT_DISABLE_BROWSER: "1",
    },
    info.wxtPort,
    isWindows,
    "extension",
    cleanupSignals,
    fail
  );

  try {
    await waitForPort(String(info.wxtPort), 15000);
    await waitForFile(path.join(getExtensionBuildDir(env), "manifest.json"), 15000);
    await launchPlaywrightBrowser({
      buildDir: getExtensionBuildDir(env),
      label: info.worktreeName,
      profileDir: getChromeProfileDir({
        ...env,
        TABBER_CHROME_PROFILE_DIR: "./.wxt/chrome-data-playwright",
      }),
    });
    console.log("Opened Playwright Chromium worktree browser.");
  } catch (error) {
    fail("Failed to start the Playwright Chromium worktree browser.", error);
  }
}

function registerSignalForwarding() {
  const forward = (signal) => {
    if (activeProcesses.length === 0) return;
    if (forwardedSignal) return;

    forwardedSignal = true;
    void shutdownPlaywrightContexts();
    shutdownActiveProcesses(signal);
  };

  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];

  for (const signal of signals) {
    process.on(signal, forward);
  }

  return () => {
    for (const signal of signals) {
      process.off(signal, forward);
    }
  };
}

function trackProcess(child, useProcessGroup) {
  const record = { child, useProcessGroup };
  activeProcesses.push(record);

  child.on("exit", () => {
    activeProcesses = activeProcesses.filter((entry) => entry !== record);
  });

  return record;
}

function shutdownActiveProcesses(signal) {
  for (const record of [...activeProcesses]) {
    terminateProcess(record, signal);
  }
}

function shutdownAuxiliaryProcesses() {
  for (const record of [...activeProcesses].slice(1)) {
    terminateProcess(record, "SIGTERM");
  }
}

async function shutdownPlaywrightContexts() {
  const contexts = [...activePlaywrightContexts];
  activePlaywrightContexts = [];
  await Promise.all(
    contexts.map(async (context) => {
      try {
        await context.close();
      } catch {
        // Ignore shutdown races.
      }
    })
  );
}

function startManagedProcess(command, args, options, label, cleanupSignals, fail) {
  const child = spawn(command, args, options);
  trackProcess(child, options.detached === true);

  child.on("exit", (code, signal) => {
    if (forwardedSignal) return;

    cleanupSignals();
    shutdownActiveProcesses("SIGTERM");
    void shutdownPlaywrightContexts();

    if (signal) {
      process.kill(process.pid, signal);
      return;
    }

    if ((code ?? 0) !== 0) {
      fail(`${label} exited unexpectedly.`, code);
      return;
    }

    process.exit(code ?? 0);
  });

  child.on("error", (error) => {
    cleanupSignals();
    shutdownActiveProcesses("SIGTERM");
    void shutdownPlaywrightContexts();
    fail(`Failed to start ${label}.`, error);
  });

  return child;
}

function startExtensionDevSession(env, port, isWindows, label, cleanupSignals, fail) {
  return startManagedProcess(
    getPnpmCommand(),
    ["dev", "--", "--port", String(port)],
    {
      cwd: EXTENSION_DIR,
      detached: !isWindows,
      env,
      stdio: "inherit",
    },
    `WXT session ${label}`,
    cleanupSignals,
    fail
  );
}

function terminateProcess(record, signal) {
  const { child, useProcessGroup } = record;
  if (!child || child.killed) return;

  try {
    if (useProcessGroup && process.platform !== "win32") {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Ignore shutdown races.
    }
  }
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
    "VITE_TABBER_DEFAULT_SELF_HOST_MODE=1",
    `VITE_TABBER_DEFAULT_SELF_HOST_SERVER_URL=${info.serverUrl}`,
    `VITE_TABBER_DEFAULT_SELF_HOST_AUTH_TOKEN=${info.syncToken}`,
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

function waitForPort(portValue, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const port = parseInt(portValue, 10);
  const hosts = ["127.0.0.1", "localhost", "::1"];

  return new Promise((resolve, reject) => {
    const check = () => {
      let pending = hosts.length;
      let settled = false;

      const retry = () => {
        if (settled) return;
        if (Date.now() >= deadline) {
          reject(new Error(`Timed out waiting for port ${portValue}`));
          return;
        }
        setTimeout(check, 200);
      };

      for (const host of hosts) {
        const socket = net.createConnection({ host, port });
        const onFailure = () => {
          socket.destroy();
          pending -= 1;
          if (pending === 0) retry();
        };

        socket.once("connect", () => {
          if (settled) {
            socket.end();
            return;
          }
          settled = true;
          socket.end();
          resolve();
        });
        socket.once("error", onFailure);
        socket.setTimeout(1_000, onFailure);
      }
    };

    check();
  });
}

function waitForFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolve, reject) => {
    const check = () => {
      if (fs.existsSync(filePath)) {
        resolve();
        return;
      }

      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for ${path.relative(ROOT_DIR, filePath)}`));
        return;
      }

      setTimeout(check, 200);
    };

    check();
  });
}

function resetPairProfileDir(profileDir) {
  fs.rmSync(profileDir, { force: true, recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
}

function resolveExtensionPath(value) {
  if (path.isAbsolute(value)) return value;
  return path.join(EXTENSION_DIR, value);
}

function getChromeProfileDir(env) {
  return resolveExtensionPath(env.TABBER_CHROME_PROFILE_DIR ?? "./.wxt/chrome-data");
}

function getExtensionBuildDir(env) {
  return path.join(resolveExtensionPath(env.TABBER_WXT_OUT_DIR ?? ".output"), "chrome-mv3-dev");
}

async function launchPlaywrightBrowser({ buildDir, label, profileDir }) {
  const { chromium } = await import("playwright");
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    args: [
      `--disable-extensions-except=${buildDir}`,
      `--load-extension=${buildDir}`,
    ],
  });

  activePlaywrightContexts.push(context);

  if (context.pages().length === 0) {
    const page = await context.newPage();
    await page.goto("about:blank");
  }

  let serviceWorker = context.serviceWorkers()[0];
  if (!serviceWorker) {
    try {
      serviceWorker = await context.waitForEvent("serviceworker", { timeout: 15000 });
    } catch {
      await context.close().catch(() => {});
      throw new Error(
        `[Tabber] Playwright profile ${label} never exposed an extension service worker. ` +
          `The extension id could not be resolved from ${buildDir}.`
      );
    }
  }

  const extensionId = new URL(serviceWorker.url()).host;
  if (!extensionId) {
    await context.close().catch(() => {});
    throw new Error(
      `[Tabber] Playwright profile ${label} exposed a service worker, but the extension id could not be resolved.`
    );
  }
  console.log(`[Tabber] Playwright profile ${label} dashboard URL: chrome-extension://${extensionId}/dashboard.html`);

  return context;
}

function printHelp(invalidCommand) {
  if (invalidCommand) {
    console.error(`Unknown command: ${invalidCommand}`);
  }

  console.log(
    "Usage: node scripts/worktree-env.mjs <init|env|doctor|run-server|run-extension|run-pair|run-pair-pw|run-dev|run-dev-pw>"
  );
  console.log(`pnpm is expected via Corepack using packageManager pnpm@${PNPM_VERSION}.`);
}

main();
