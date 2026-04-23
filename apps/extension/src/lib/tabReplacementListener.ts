import { handleTabReplaced } from "./tabReplacementHandler";

export interface BrowserTabsOnReplacedEvent {
  addListener(listener: (addedTabId: number, removedTabId: number) => void): void;
}

export function registerTabReplacementListener(params: {
  onReplaced?: BrowserTabsOnReplacedEvent;
  scheduleReconcile: (windowId: number, reason: string) => void;
  handleReplacement?: typeof handleTabReplaced;
}): boolean {
  if (!params.onReplaced) {
    return false;
  }

  const handleReplacement = params.handleReplacement ?? handleTabReplaced;
  params.onReplaced.addListener((addedTabId, removedTabId) => {
    void handleReplacement(addedTabId, removedTabId, {
      scheduleReconcile: params.scheduleReconcile,
    });
  });
  return true;
}
