import { recordRecentTabReplacement } from "./tabReplacements";

interface HandleTabReplacedDependencies {
  getTab: (tabId: number) => Promise<Pick<Browser.tabs.Tab, "windowId">>;
  recordReplacement: (addedTabId: number, removedTabId: number) => Promise<void>;
  scheduleReconcile: (windowId: number, reason: string) => void;
  warn: (message: string, error: unknown) => void;
}

const defaultDependencies: HandleTabReplacedDependencies = {
  getTab: (tabId) => browser.tabs.get(tabId),
  recordReplacement: recordRecentTabReplacement,
  scheduleReconcile: () => undefined,
  warn: (message, error) => {
    console.warn(message, error);
  },
};

export async function handleTabReplaced(
  addedTabId: number,
  removedTabId: number,
  dependencies: Partial<HandleTabReplacedDependencies> & Pick<HandleTabReplacedDependencies, "scheduleReconcile">,
): Promise<void> {
  const { getTab, recordReplacement, scheduleReconcile, warn } = {
    ...defaultDependencies,
    ...dependencies,
  };

  try {
    await recordReplacement(addedTabId, removedTabId);
  } catch (error) {
    warn("[Tabber] Failed to persist recent tab replacement:", error);
  }

  try {
    const tab = await getTab(addedTabId);
    if (tab.windowId !== undefined) {
      scheduleReconcile(tab.windowId, "tab-replaced");
    }
  } catch (error) {
    warn("[Tabber] Failed to handle tab replacement:", error);
  }
}
