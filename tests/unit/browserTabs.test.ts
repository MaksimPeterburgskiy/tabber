import { describe, expect, it } from "vitest";
import { getTabNavigationUrl } from "../../apps/extension/src/lib/browserTabs";

describe("getTabNavigationUrl", () => {
  it("prefers a pending navigation url over the last committed url", () => {
    expect(
      getTabNavigationUrl({
        id: 1,
        url: "https://example.com/committed",
        pendingUrl: "https://www.netflix.com/browse",
      } as Browser.tabs.Tab)
    ).toBe("https://www.netflix.com/browse");
  });

  it("falls back to the committed url when there is no pending navigation", () => {
    expect(
      getTabNavigationUrl({
        id: 1,
        url: "https://example.com/committed",
      } as Browser.tabs.Tab)
    ).toBe("https://example.com/committed");
  });
});
