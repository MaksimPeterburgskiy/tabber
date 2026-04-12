import fs from "node:fs";
import path from "node:path";
import type { TestInfo } from "@playwright/test";
import type { TabberSyncBaselineRunArtifact } from "@tabber/shared";

const ROOT_DIR = process.cwd();

export async function writeSyncBaselineArtifact(
  testInfo: TestInfo,
  artifact: TabberSyncBaselineRunArtifact,
  options?: { fileNameSuffix?: string }
): Promise<void> {
  const outputDir = path.join(ROOT_DIR, "artifacts", "sync-baselines", "runs");
  fs.mkdirSync(outputDir, { recursive: true });

  const baseName = testInfo.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const suffix = options?.fileNameSuffix ? `-${options.fileNameSuffix.toLowerCase().replace(/[^a-z0-9]+/g, "-")}` : "";
  const fileName = `${baseName}${suffix}.json`;
  const target = path.join(outputDir, fileName);
  fs.writeFileSync(target, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
}
