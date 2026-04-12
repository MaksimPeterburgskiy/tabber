import type { BrowserContext, Page, Worker } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";

const ROOT_DIR = process.cwd();

type ManagedProcess = {
  child: ChildProcess;
  useProcessGroup: boolean;
  label: string;
  stdout: string[];
  stderr: string[];
  exited: Promise<never>;
};

type Phase4bHarness = {
  runId: string;
  serverUrl: string;
  token: string;
  openSide: (
    side: "left" | "right",
    testName: string
  ) => Promise<{ context: BrowserContext; worker: Worker; page: Page; extensionId: string; close: () => Promise<void> }>;
  withBrowsers: (
    testName: string
  ) => Promise<{
    left: { context: BrowserContext; worker: Worker; page: Page; extensionId: string };
    right: { context: BrowserContext; worker: Worker; page: Page; extensionId: string };
    close: () => Promise<void>;
  }>;
  fetchServerMetrics: () => Promise<any>;
};

function sanitize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function tryListPortPids(port: number): number[] {
  try {
    const output = execFileSync("lsof", ["-ti", `tcp:${port}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output
      .split(/\s+/)
      .map((value) => Number.parseInt(value, 10))
      .filter((value) => Number.isInteger(value) && value > 0);
  } catch {
    return [];
  }
}

async function ensurePortsReleased(ports: number[], timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  for (const port of ports) {
    const pids = tryListPortPids(port);
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // ignore
      }
    }
  }

  while (Date.now() < deadline) {
    const busyPorts = ports.filter((port) => tryListPortPids(port).length > 0);
    if (busyPorts.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  for (const port of ports) {
    const pids = tryListPortPids(port);
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }

  const finalDeadline = Date.now() + timeoutMs;
  while (Date.now() < finalDeadline) {
    const busyPorts = ports.filter((port) => tryListPortPids(port).length > 0);
    if (busyPorts.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const busyPorts = ports.filter((port) => tryListPortPids(port).length > 0);
  if (busyPorts.length > 0) {
    throw new Error(`Timed out waiting for ports to clear: ${busyPorts.join(", ")}`);
  }
}

function spawnManaged(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  label: string
): ManagedProcess {
  const useProcessGroup = process.platform !== "win32";
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    detached: useProcessGroup,
    stdio: "pipe",
  });

  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout?.on("data", (chunk) => {
    stdout.push(String(chunk));
  });
  child.stderr?.on("data", (chunk) => {
    stderr.push(String(chunk));
  });

  const exited = new Promise<never>((_, reject) => {
    child.once("exit", (code, signal) => {
      reject(
        new Error(
          `${label} exited before becoming ready (code=${code ?? "null"}, signal=${signal ?? "null"})\n` +
            `stdout:\n${stdout.join("")}\n` +
            `stderr:\n${stderr.join("")}`
        )
      );
    });
    child.once("error", (error) => {
      reject(
        new Error(
          `${label} failed to start: ${error instanceof Error ? error.message : String(error)}\n` +
            `stdout:\n${stdout.join("")}\n` +
            `stderr:\n${stderr.join("")}`
        )
      );
    });
  });

  return { child, useProcessGroup, label, stdout, stderr, exited };
}

function stopManaged(processes: ManagedProcess[]): void {
  for (const record of processes) {
    try {
      if (record.useProcessGroup && record.child.pid) {
        process.kill(-record.child.pid, "SIGTERM");
      } else {
        record.child.kill("SIGTERM");
      }
    } catch {
      // ignore
    }
  }
}

async function stopManagedAndWait(processes: ManagedProcess[], timeoutMs = 5_000): Promise<void> {
  stopManaged(processes);

  await Promise.all(
    processes.map(
      (record) =>
        new Promise<void>((resolve) => {
          if (record.child.exitCode !== null || record.child.signalCode !== null) {
            resolve();
            return;
          }

          const onExit = () => {
            clearTimeout(timer);
            resolve();
          };

          const timer = setTimeout(() => {
            try {
              if (record.useProcessGroup && record.child.pid) {
                process.kill(-record.child.pid, "SIGKILL");
              } else {
                record.child.kill("SIGKILL");
              }
            } catch {
              // ignore
            }
          }, timeoutMs);

          record.child.once("exit", onExit);
        })
    )
  );
}

function formatManagedProcess(record: ManagedProcess): string {
  return `${record.label}\nstdout:\n${record.stdout.join("")}\nstderr:\n${record.stderr.join("")}`;
}

async function awaitReady(label: string, readiness: Promise<unknown>, record: ManagedProcess): Promise<void> {
  try {
    await Promise.race([readiness, record.exited]);
  } catch (error) {
    throw new Error(
      `${label} failed to become ready: ${error instanceof Error ? error.message : String(error)}\n\n` +
        formatManagedProcess(record)
    );
  }
}

async function openDashboardPage(context: BrowserContext, extensionId: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/dashboard.html`);
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(
    () =>
      typeof (globalThis as typeof globalThis & {
        chrome?: { runtime?: { sendMessage?: unknown; lastError?: { message?: string } } };
      }).chrome?.runtime?.sendMessage === "function",
    undefined,
    { timeout: 15_000 }
  );
  await page.evaluate(() => {
    (
      globalThis as typeof globalThis & {
        __tabberTestSendMessage?: (message: unknown) => Promise<unknown>;
      }
    ).__tabberTestSendMessage = (message: unknown) =>
      new Promise((resolve, reject) => {
        (
          globalThis as typeof globalThis & {
            chrome: {
              runtime: {
                lastError?: { message?: string };
                sendMessage: (
                  payload: unknown,
                  callback?: (response: unknown) => void
                ) => void;
              };
            };
          }
        ).chrome.runtime.sendMessage(message, (response: unknown) => {
          const runtimeError = (
            globalThis as typeof globalThis & {
              chrome: { runtime: { lastError?: { message?: string } } };
            }
          ).chrome.runtime.lastError;
          if (runtimeError) {
            reject(new Error(runtimeError.message ?? "chrome.runtime.sendMessage failed"));
            return;
          }
          resolve(response);
        });
      });
  });
  return page;
}

export async function sendRuntimeMessage<T>(page: Page, message: unknown): Promise<T> {
  let lastErrorMessage = "Unknown runtime message failure";

  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const response = await page.evaluate(
        async (payload) => {
          const bridge = (globalThis as typeof globalThis & {
            __tabberTestSendMessage?: (message: unknown) => Promise<unknown>;
          }).__tabberTestSendMessage;

          if (typeof bridge !== "function") {
            throw new Error("Test runtime bridge is unavailable");
          }

          return bridge(payload);
        },
        message
      );

      if (response !== undefined) {
        if (
          response &&
          typeof response === "object" &&
          "__tabberTestError" in (response as Record<string, unknown>)
        ) {
          throw new Error(String((response as Record<string, unknown>).__tabberTestError));
        }
        return response as T;
      }
      lastErrorMessage = "Received undefined response from runtime message";
    } catch (error) {
      lastErrorMessage = error instanceof Error ? error.message : String(error);
    }

    await page.waitForTimeout(250);
  }

  throw new Error(lastErrorMessage);
}

async function createBrowser(buildDir: string, profileDir: string, label: string): Promise<{
  context: BrowserContext;
  extensionId: string;
  worker: Worker;
}> {
  const { launchPlaywrightBrowser } = await import("../../../scripts/worktree-runtime.mjs");
  const launched = await launchPlaywrightBrowser({
    buildDir,
    profileDir,
    label,
    headless: true,
  });

  if (!launched.extensionId) {
    throw new Error(`Extension id unavailable for ${label}`);
  }
  if (!launched.serviceWorker) {
    throw new Error(`Service worker unavailable for ${label}`);
  }

  return {
    context: launched.context,
    extensionId: launched.extensionId,
    worker: launched.serviceWorker,
  };
}

export async function startHarness(): Promise<Phase4bHarness & { close: () => Promise<void> }> {
  const runtime = await import("../../../scripts/worktree-runtime.mjs");
  const runId = `sync-baselines-${Date.now()}`;
  const runtimeDir = path.join(ROOT_DIR, "artifacts", "sync-baselines", "runtime", runId);
  const serverDataDir = path.join(runtimeDir, "server-data");
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.mkdirSync(runtimeDir, { recursive: true });

  const pairPlan = runtime.createPairRuntimePlan({
    browserDisabled: true,
    extraEnv: {
      TABBER_ENABLE_TEST_HOOKS: "1",
      TABBER_DIAGNOSTICS_RUN_ID: runId,
      TABBER_DATA_DIR: serverDataDir,
      VITE_TABBER_ENABLE_TEST_HOOKS: "1",
    },
  });

  await ensurePortsReleased([pairPlan.info.serverPort, pairPlan.primary.port, pairPlan.secondary.port]);
  fs.rmSync(pairPlan.primary.buildDir, { recursive: true, force: true });
  fs.rmSync(pairPlan.secondary.buildDir, { recursive: true, force: true });

  const processes: ManagedProcess[] = [];
  const serverProcess = spawnManaged(
    runtime.getPnpmCommand(),
    ["exec", "tsx", "src/index.ts"],
    {
      cwd: path.join(ROOT_DIR, "apps/server"),
      env: pairPlan.env,
    },
    "server"
  );
  processes.push(serverProcess);
  const primaryProcess = spawnManaged(
    runtime.getPnpmCommand(),
    ["dev", "--", "--port", String(pairPlan.primary.port)],
    {
      cwd: path.join(ROOT_DIR, "apps/extension"),
      env: pairPlan.primary.env,
    },
    "extension-a"
  );
  processes.push(primaryProcess);
  const secondaryProcess = spawnManaged(
    runtime.getPnpmCommand(),
    ["dev", "--", "--port", String(pairPlan.secondary.port)],
    {
      cwd: path.join(ROOT_DIR, "apps/extension"),
      env: pairPlan.secondary.env,
    },
    "extension-b"
  );
  processes.push(secondaryProcess);

  try {
    await awaitReady("server port", runtime.waitForPort(String(pairPlan.info.serverPort), 20_000), serverProcess);
    await awaitReady("extension-a port", runtime.waitForPort(String(pairPlan.primary.port), 20_000), primaryProcess);
    await awaitReady("extension-b port", runtime.waitForPort(String(pairPlan.secondary.port), 20_000), secondaryProcess);
    await awaitReady(
      "extension-a manifest",
      runtime.waitForFile(path.join(pairPlan.primary.buildDir, "manifest.json"), 20_000),
      primaryProcess
    );
    await awaitReady(
      "extension-b manifest",
      runtime.waitForFile(path.join(pairPlan.secondary.buildDir, "manifest.json"), 20_000),
      secondaryProcess
    );
  } catch (error) {
    await stopManagedAndWait([...processes].reverse());
    const logs = processes
      .slice()
      .reverse()
      .map((record) => formatManagedProcess(record))
      .join("\n\n");
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n\nAll process logs:\n${logs}`);
  }

  async function openSide(side: "left" | "right", testName: string) {
    const safeName = sanitize(testName);
    const profileDir = path.join(runtimeDir, "profiles", `${safeName}-${side}`);
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.mkdirSync(profileDir, { recursive: true });

    const selected =
      side === "left"
        ? await createBrowser(pairPlan.primary.buildDir, profileDir, `${safeName}-left`)
        : await createBrowser(pairPlan.secondary.buildDir, profileDir, `${safeName}-right`);
    const page = await openDashboardPage(selected.context, selected.extensionId);
    return {
      ...selected,
      page,
      close: async () => {
        await selected.context.close();
      },
    };
  }

  return {
    runId,
    serverUrl: pairPlan.info.serverUrl,
    token: pairPlan.info.syncToken,
    openSide,
    async withBrowsers(testName: string) {
      const [left, right] = await Promise.all([openSide("left", testName), openSide("right", testName)]);

      return {
        left,
        right,
        close: async () => {
          await Promise.allSettled([left.context.close(), right.context.close()]);
        },
      };
    },
    async fetchServerMetrics() {
      const response = await fetch(`${pairPlan.info.serverUrl}/healthz?metrics=1`, {
        headers: {
          Authorization: `Bearer ${pairPlan.info.syncToken}`,
        },
      });
      if (!response.ok) {
        throw new Error(`Failed to fetch server metrics (${response.status})`);
      }
      return response.json();
    },
    async close() {
      await stopManagedAndWait([...processes].reverse());
    },
  };
}
