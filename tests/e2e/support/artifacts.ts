import fs from "node:fs";
import path from "node:path";
import type { TestInfo } from "@playwright/test";
import type { TabberPhase4BRunArtifact } from "@tabber/shared";

const ROOT_DIR = process.cwd();

export async function writePhase4bArtifact(testInfo: TestInfo, artifact: TabberPhase4BRunArtifact): Promise<void> {
  const outputDir = path.join(ROOT_DIR, "artifacts", "phase4b", "runs");
  fs.mkdirSync(outputDir, { recursive: true });

  const fileName = `${testInfo.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.json`;
  const target = path.join(outputDir, fileName);
  fs.writeFileSync(target, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
}
