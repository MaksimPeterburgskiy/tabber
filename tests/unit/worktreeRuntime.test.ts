import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ensureWorktreeEnv,
  loadEnvFile,
  resolveSyncToken,
} from "../../scripts/worktree-runtime.mjs";

const execFileAsync = promisify(execFile);
const runtimeModuleUrl = pathToFileURL(path.resolve("scripts/worktree-runtime.mjs")).href;

describe("worktree sync tokens", () => {
  it("preserves an existing non-legacy token", () => {
    expect(resolveSyncToken("existing-random-token")).toBe("existing-random-token");
  });

  it("replaces a legacy predictable token", () => {
    const token = resolveSyncToken("tabber-dev-token-42");

    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(token).not.toBe("tabber-dev-token-42");
  });

  it("generates a random token for a fresh worktree", () => {
    const first = resolveSyncToken(undefined);
    const second = resolveSyncToken(undefined);

    expect(first).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(second).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(first).not.toBe(second);
  });

  it("keeps server and extension tokens stable across initialization", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tabber-worktree-"));
    const envFile = path.join(tempDir, ".worktree.env");

    try {
      const first = ensureWorktreeEnv({ envFile });
      const second = ensureWorktreeEnv({ envFile });
      const env = loadEnvFile(envFile);

      expect(second.syncToken).toBe(first.syncToken);
      expect(env.TABBER_SYNC_TOKEN).toBe(first.syncToken);
      expect(env.VITE_TABBER_DEFAULT_SELF_HOST_AUTH_TOKEN).toBe(first.syncToken);
      expect(fs.existsSync(`${envFile}.lock`)).toBe(false);
    } finally {
      fs.rmSync(tempDir, { force: true, recursive: true });
    }
  });

  it("serializes concurrent legacy-token rotation", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tabber-worktree-"));
    const envFile = path.join(tempDir, ".worktree.env");
    fs.writeFileSync(envFile, "TABBER_SYNC_TOKEN=tabber-dev-token-42\n", "utf8");

    const script = `
      import { ensureWorktreeEnv, loadEnvFile } from ${JSON.stringify(runtimeModuleUrl)};
      const info = ensureWorktreeEnv({ envFile: process.env.TABBER_TEST_ENV_FILE });
      const env = loadEnvFile(process.env.TABBER_TEST_ENV_FILE);
      process.stdout.write(JSON.stringify({ infoToken: info.syncToken, envToken: env.TABBER_SYNC_TOKEN }));
    `;

    try {
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          execFileAsync(process.execPath, ["--input-type=module", "--eval", script], {
            env: {
              ...process.env,
              TABBER_TEST_ENV_FILE: envFile,
            },
          })
        )
      );
      const finalEnv = loadEnvFile(envFile);

      for (const result of results) {
        expect(JSON.parse(result.stdout)).toEqual({
          infoToken: finalEnv.TABBER_SYNC_TOKEN,
          envToken: finalEnv.TABBER_SYNC_TOKEN,
        });
      }
      expect(finalEnv.TABBER_SYNC_TOKEN).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(finalEnv.VITE_TABBER_DEFAULT_SELF_HOST_AUTH_TOKEN).toBe(finalEnv.TABBER_SYNC_TOKEN);
      expect(fs.existsSync(`${envFile}.lock`)).toBe(false);
    } finally {
      fs.rmSync(tempDir, { force: true, recursive: true });
    }
  });
});
