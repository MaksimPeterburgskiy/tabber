import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, "..");
export const EXTENSION_DIR = path.join(ROOT_DIR, "apps/extension");
export const ENV_FILE = path.join(ROOT_DIR, ".worktree.env");
export const PAIR_PROFILE_A_DIR = path.join(ROOT_DIR, "apps/extension/.wxt/chrome-data/profile-a");
export const PAIR_PROFILE_B_DIR = path.join(ROOT_DIR, "apps/extension/.wxt/chrome-data/profile-b");
const DEFAULT_SERVER_PORT = 3000;
const DEFAULT_WXT_PORT = 3001;
const PORT_STEP = 10;
const MAX_SLOT = 999;
const ENV_LOCK_RETRY_MS = 20;
const ENV_LOCK_STALE_MS = 30_000;
const ENV_LOCK_TIMEOUT_MS = 5_000;

export function ensureWorktreeEnv(options = {}) {
  const envFile = options.envFile ?? ENV_FILE;
  const releaseLock = acquireEnvFileLock(envFile);

  try {
    const info = getCurrentWorktreeInfo(envFile);
    const content = renderEnvFile(info);
    const current = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : null;

    if (current !== content) {
      fs.writeFileSync(envFile, content, { encoding: "utf8", mode: 0o600 });
    }

    return info;
  } finally {
    releaseLock();
  }
}

export function loadEnvFile(filePath = ENV_FILE) {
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

export function getWorktreeRuntimeEnv(extraEnv = {}) {
  ensureWorktreeEnv();
  return {
    ...process.env,
    ...loadEnvFile(ENV_FILE),
    ...extraEnv,
  };
}

export function createPairRuntimePlan(options = {}) {
  const info = ensureWorktreeEnv();
  const env = getWorktreeRuntimeEnv(options.extraEnv);
  const secondaryWxtPort = info.wxtPort + 1;
  const secondaryWxtOrigin = `http://localhost:${secondaryWxtPort}`;
  const browserDisabled = options.browserDisabled === true;

  return {
    info,
    env,
    primary: {
      label: "A",
      port: info.wxtPort,
      profileDir: PAIR_PROFILE_A_DIR,
      buildDir: getExtensionBuildDir({
        TABBER_WXT_OUT_DIR: "./.output-pair-a",
      }),
      env: {
        ...env,
        TABBER_CHROME_PROFILE_DIR: "./.wxt/chrome-data/profile-a",
        TABBER_WXT_OUT_DIR: "./.output-pair-a",
        ...(browserDisabled ? { TABBER_WXT_DISABLE_BROWSER: "1" } : {}),
        WXT_DEV_PORT: String(info.wxtPort),
      },
    },
    secondary: {
      label: "B",
      port: secondaryWxtPort,
      profileDir: PAIR_PROFILE_B_DIR,
      buildDir: getExtensionBuildDir({
        TABBER_WXT_OUT_DIR: "./.output-pair-b",
      }),
      env: {
        ...env,
        TABBER_CHROME_PROFILE_DIR: "./.wxt/chrome-data/profile-b",
        TABBER_WXT_OUT_DIR: "./.output-pair-b",
        ...(browserDisabled ? { TABBER_WXT_DISABLE_BROWSER: "1" } : {}),
        WXT_DEV_ORIGIN: secondaryWxtOrigin,
        WXT_DEV_PORT: String(secondaryWxtPort),
      },
    },
  };
}

export function getCurrentWorktreeInfo(envFile = ENV_FILE) {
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
    syncToken: resolveSyncToken(readPersistedSyncToken(envFile)),
    wxtOrigin,
    wxtPort,
  };
}

export function resolveSyncToken(existingToken) {
  const token = typeof existingToken === "string" ? existingToken.trim() : "";
  if (token && !/^tabber-dev-token-\d+$/.test(token)) {
    return token;
  }

  return randomBytes(24).toString("base64url");
}

function readPersistedSyncToken(envFile) {
  if (!fs.existsSync(envFile)) return undefined;

  try {
    return loadEnvFile(envFile).TABBER_SYNC_TOKEN;
  } catch {
    return undefined;
  }
}

function acquireEnvFileLock(envFile) {
  const lockFile = `${envFile}.lock`;
  const deadline = Date.now() + ENV_LOCK_TIMEOUT_MS;
  let descriptor;

  while (descriptor === undefined) {
    try {
      const candidate = fs.openSync(lockFile, "wx", 0o600);
      try {
        fs.writeFileSync(candidate, String(process.pid), "utf8");
        descriptor = candidate;
      } catch (error) {
        fs.closeSync(candidate);
        fs.unlinkSync(lockFile);
        throw error;
      }
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") {
        throw error;
      }

      try {
        const lockAgeMs = Date.now() - fs.statSync(lockFile).mtimeMs;
        if (lockAgeMs > ENV_LOCK_STALE_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch (statError) {
        if (statError && typeof statError === "object" && "code" in statError && statError.code === "ENOENT") {
          continue;
        }
        throw statError;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ${path.basename(lockFile)}`);
      }

      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ENV_LOCK_RETRY_MS);
    }
  }

  return () => {
    fs.closeSync(descriptor);
    try {
      fs.unlinkSync(lockFile);
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
        throw error;
      }
    }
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

export function getPnpmCommand() {
  return process.platform === "win32" ? "pnpm.cmd" : "pnpm";
}

export function checkPort(portValue) {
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

export function waitForPort(portValue, timeoutMs) {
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

export function waitForFile(filePath, timeoutMs) {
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

export function resetPairProfileDir(profileDir) {
  fs.rmSync(profileDir, { force: true, recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
}

function resolveExtensionPath(value) {
  if (path.isAbsolute(value)) return value;
  return path.join(EXTENSION_DIR, value);
}

export function getChromeProfileDir(env) {
  return resolveExtensionPath(env.TABBER_CHROME_PROFILE_DIR ?? "./.wxt/chrome-data");
}

export function getExtensionBuildDir(env) {
  return path.join(resolveExtensionPath(env.TABBER_WXT_OUT_DIR ?? ".output"), "chrome-mv3-dev");
}

export async function launchPlaywrightBrowser({ buildDir, label, profileDir, headless = false }) {
  const { chromium } = await import("playwright");
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: "chromium",
    headless,
    args: [
      `--disable-extensions-except=${buildDir}`,
      `--load-extension=${buildDir}`,
    ],
  });

  if (context.pages().length === 0) {
    const page = await context.newPage();
    await page.goto("about:blank");
  }

  let serviceWorker = context.serviceWorkers()[0];
  if (!serviceWorker) {
    try {
      serviceWorker = await context.waitForEvent("serviceworker", { timeout: 15_000 });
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

  return { context, extensionId, serviceWorker };
}
