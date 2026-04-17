import type { BrowserContext, Page, Worker } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

const ROOT_DIR = process.cwd();

type ManagedProcess = {
  child: ChildProcess;
  useProcessGroup: boolean;
  label: string;
  stdout: string[];
  stderr: string[];
  exited: Promise<never>;
};

type ManagedProcessCleanup = {
  ports: number[];
  records: ManagedProcess[];
};

type BrowserHandle = {
  context: BrowserContext;
  worker: Worker;
  page: Page;
  extensionId: string;
  close: () => Promise<void>;
};

type Phase4bHarness = {
  runId: string;
  worktreeName: string;
  serverUrl: string;
  token: string;
  openSide: (
    side: "left" | "right",
    testName: string,
    options?: { copyProfileFromTestName?: string; resetProfile?: boolean }
  ) => Promise<BrowserHandle>;
  withBrowsers: (
    testName: string
  ) => Promise<{
    left: BrowserHandle;
    right: BrowserHandle;
    close: () => Promise<void>;
  }>;
  fetchServerMetrics: () => Promise<any>;
};

const activeManagedProcessCleanups = new Set<ManagedProcessCleanup>();
let cleanupHooksInstalled = false;

function sanitize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function removePathIfExists(targetPath: string): void {
  fs.rmSync(targetPath, { recursive: true, force: true });
}

async function waitForPortsToBeFree(
  checkPort: (portValue: string) => Promise<string>,
  ports: number[],
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const checks = await Promise.all(ports.map(async (port) => [port, await checkPort(String(port))] as const));
    const busyPorts = checks.filter(([, status]) => status !== "available").map(([port]) => port);
    if (busyPorts.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const checks = await Promise.all(ports.map(async (port) => [port, await checkPort(String(port))] as const));
  const busyPorts = checks.filter(([, status]) => status !== "available").map(([port]) => port);
  if (busyPorts.length > 0) {
    throw new Error(
      `Timed out waiting for harness ports to clear: ${busyPorts.join(", ")}. ` +
        `Close the existing process using those ports and retry.`
    );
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
  void exited.catch(() => undefined);

  return { child, useProcessGroup, label, stdout, stderr, exited };
}

function signalManagedProcesses(processes: ManagedProcess[], signal: NodeJS.Signals): void {
  for (const record of processes) {
    try {
      if (record.useProcessGroup && record.child.pid) {
        process.kill(-record.child.pid, signal);
      } else {
        record.child.kill(signal);
      }
    } catch {
      // ignore
    }
  }
}

function stopManaged(processes: ManagedProcess[]): void {
  signalManagedProcesses(processes, "SIGTERM");
}

function forceStopManaged(processes: ManagedProcess[]): void {
  signalManagedProcesses(processes, "SIGKILL");
}

function installCleanupHooks(): void {
  if (cleanupHooksInstalled) return;
  cleanupHooksInstalled = true;

  const cleanupAllManagedProcesses = () => {
    for (const cleanup of activeManagedProcessCleanups) {
      const records = [...cleanup.records].reverse();
      stopManaged(records);
      forceStopManaged(records);
    }
  };

  process.on("exit", cleanupAllManagedProcesses);
  process.on("SIGINT", () => {
    cleanupAllManagedProcesses();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanupAllManagedProcesses();
    process.exit(143);
  });
}

async function stopManagedAndWait(
  processes: ManagedProcess[],
  options?: {
    timeoutMs?: number;
    checkPort?: (portValue: string) => Promise<string>;
    ports?: number[];
  }
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? 5_000;
  stopManaged(processes);

  await Promise.all(
    processes.map(
      (record) =>
        new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const onExit = () => {
            if (timer !== undefined) clearTimeout(timer);
            resolve();
          };

          record.child.once("exit", onExit);

          if (record.child.exitCode !== null || record.child.signalCode !== null) {
            record.child.off("exit", onExit);
            resolve();
            return;
          }

          timer = setTimeout(() => {
            try {
              forceStopManaged([record]);
            } catch {
              // ignore
            }
          }, timeoutMs);
        })
    )
  );

  if (options?.checkPort && options.ports && options.ports.length > 0) {
    await waitForPortsToBeFree(options.checkPort, options.ports, timeoutMs);
  }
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

async function initializeDashboardBridge(page: Page): Promise<void> {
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
}

async function openDashboardPage(context: BrowserContext, extensionId: string): Promise<Page> {
  const dashboardUrl = `chrome-extension://${extensionId}/dashboard.html`;
  const extensionBaseUrl = `chrome-extension://${extensionId}/`;
  const existingPages = context.pages();
  const candidatePages = [
    ...existingPages.filter((page) => page.url() === dashboardUrl),
    ...existingPages.filter((page) => page.url() === "chrome-error://chromewebdata/"),
    ...existingPages.filter((page) => page.url() === "about:blank"),
    ...existingPages.filter((page) => {
      const url = page.url();
      return url.startsWith(extensionBaseUrl) && url !== dashboardUrl;
    }),
  ];

  let lastError: unknown;
  for (const page of candidatePages) {
    try {
      if (page.url() !== dashboardUrl) {
        await page.goto(dashboardUrl);
      }
      await initializeDashboardBridge(page);
      return page;
    } catch (error) {
      lastError = error;
    }
  }

  const page = await context.newPage();
  try {
    await page.goto(dashboardUrl);
    await initializeDashboardBridge(page);
    return page;
  } catch (error) {
    await page.close().catch(() => {});
    throw lastError ?? error;
  }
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

function isRetryablePersistentProfileLaunchError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("Target page, context or browser has been closed") ||
    message.includes("SingletonLock") ||
    message.includes("File exists")
  );
}

async function createBrowserWithRetry(buildDir: string, profileDir: string, label: string): Promise<{
  context: BrowserContext;
  extensionId: string;
  worker: Worker;
}> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      return await createBrowser(buildDir, profileDir, label);
    } catch (error) {
      lastError = error;
      if (attempt === 5 || !isRetryablePersistentProfileLaunchError(error)) {
        throw error;
      }

      // Reusing a persistent Chromium profile can briefly fail while lock files are
      // still being released from the previous session.
      await new Promise((resolve) => setTimeout(resolve, attempt * 250));
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function scrubCopiedProfile(profileDir: string): void {
  const transientPaths = [
    path.join(profileDir, "SingletonLock"),
    path.join(profileDir, "SingletonSocket"),
    path.join(profileDir, "SingletonCookie"),
    path.join(profileDir, "GrShaderCache"),
    path.join(profileDir, "GraphiteDawnCache"),
    path.join(profileDir, "ShaderCache"),
    path.join(profileDir, "Default", "LOCK"),
    path.join(profileDir, "Default", "LOG"),
    path.join(profileDir, "Default", "LOG.old"),
    path.join(profileDir, "Default", "Cache"),
    path.join(profileDir, "Default", "Code Cache"),
    path.join(profileDir, "Default", "DawnGraphiteCache"),
    path.join(profileDir, "Default", "DawnWebGPUCache"),
    path.join(profileDir, "Default", "GPUCache"),
    path.join(profileDir, "Default", "Service Worker"),
    path.join(profileDir, "Default", "Session Storage"),
    path.join(profileDir, "Default", "Sessions"),
  ];

  for (const transientPath of transientPaths) {
    removePathIfExists(transientPath);
  }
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

  await waitForPortsToBeFree(runtime.checkPort, [pairPlan.info.serverPort, pairPlan.primary.port, pairPlan.secondary.port]);
  fs.rmSync(pairPlan.primary.buildDir, { recursive: true, force: true });
  fs.rmSync(pairPlan.secondary.buildDir, { recursive: true, force: true });

  const processes: ManagedProcess[] = [];
  const cleanup: ManagedProcessCleanup = {
    ports: [pairPlan.info.serverPort, pairPlan.primary.port, pairPlan.secondary.port],
    records: processes,
  };
  activeManagedProcessCleanups.add(cleanup);
  installCleanupHooks();

  try {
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
    await stopManagedAndWait([...processes].reverse(), {
      checkPort: runtime.checkPort,
      ports: cleanup.ports,
    });
    activeManagedProcessCleanups.delete(cleanup);
    const logs = processes
      .slice()
      .reverse()
      .map((record) => formatManagedProcess(record))
      .join("\n\n");
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n\nAll process logs:\n${logs}`);
  }

  async function openSide(
    side: "left" | "right",
    testName: string,
    options?: { copyProfileFromTestName?: string; resetProfile?: boolean }
  ) {
    const safeName = sanitize(testName);
    const profileDir = path.join(runtimeDir, "profiles", `${safeName}-${side}`);
    if (options?.resetProfile !== false) {
      removePathIfExists(profileDir);
    }

    if (options?.copyProfileFromTestName) {
      const sourceSafeName = sanitize(options.copyProfileFromTestName);
      const sourceProfileDir = path.join(runtimeDir, "profiles", `${sourceSafeName}-${side}`);
      fs.cpSync(sourceProfileDir, profileDir, { recursive: true });
      scrubCopiedProfile(profileDir);
    } else {
      fs.mkdirSync(profileDir, { recursive: true });
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      let selected:
        | {
            context: BrowserContext;
            extensionId: string;
            worker: Worker;
          }
        | undefined;
      try {
        selected =
          side === "left"
            ? await createBrowserWithRetry(pairPlan.primary.buildDir, profileDir, `${safeName}-left`)
            : await createBrowserWithRetry(pairPlan.secondary.buildDir, profileDir, `${safeName}-right`);
        const page = await openDashboardPage(selected.context, selected.extensionId);
        return {
          ...selected,
          page,
          close: async () => {
            await selected.context.close();
          },
        };
      } catch (error) {
        lastError = error;
        await selected?.context.close().catch(() => {});
        if (attempt === 5 || !isRetryablePersistentProfileLaunchError(error)) {
          throw error;
        }

        await new Promise((resolve) => setTimeout(resolve, attempt * 250));
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  return {
    runId,
    worktreeName: pairPlan.info.worktreeName,
    serverUrl: pairPlan.info.serverUrl,
    token: pairPlan.info.syncToken,
    openSide,
    async withBrowsers(testName: string) {
      const [leftResult, rightResult] = await Promise.allSettled([
        openSide("left", testName),
        openSide("right", testName),
      ]);

      if (leftResult.status === "fulfilled" && rightResult.status === "fulfilled") {
        return {
          left: leftResult.value,
          right: rightResult.value,
          close: async () => {
            await Promise.allSettled([leftResult.value.context.close(), rightResult.value.context.close()]);
          },
        };
      }

      const openedBrowsers = [leftResult, rightResult]
        .filter((result): result is PromiseFulfilledResult<BrowserHandle> => result.status === "fulfilled")
        .map((result) => result.value);

      await Promise.allSettled(openedBrowsers.map((browser) => browser.close()));

      throw leftResult.status === "rejected" ? leftResult.reason : rightResult.reason;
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
      try {
        await stopManagedAndWait([...processes].reverse(), {
          checkPort: runtime.checkPort,
          ports: cleanup.ports,
        });
      } finally {
        activeManagedProcessCleanups.delete(cleanup);
      }
    },
  };
}
