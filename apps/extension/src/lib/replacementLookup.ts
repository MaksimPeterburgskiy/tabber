import { getReplacementBrowserTabIdsByOriginalId } from "./tabReplacements";

export async function getReplacementBrowserTabIdsByOriginalIdBestEffort(
  browserTabIds: readonly number[]
): Promise<Map<number, number>> {
  try {
    return await getReplacementBrowserTabIdsByOriginalId(browserTabIds);
  } catch (error) {
    console.warn("[Tabber] Failed to load recent tab replacements:", error);
    return new Map();
  }
}
