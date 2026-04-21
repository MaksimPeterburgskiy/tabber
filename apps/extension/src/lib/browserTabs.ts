export function getTabNavigationUrl(tab: Browser.tabs.Tab): string | undefined {
  const pendingUrl = (tab as Browser.tabs.Tab & { pendingUrl?: string }).pendingUrl;
  return pendingUrl ?? tab.url;
}
