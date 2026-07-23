import { describe, expect, it } from "vitest";
import { migrateLegacyWorktreeToken } from "../../apps/extension/src/lib/settingsMigration";

const worktreeDefaults = {
  selfHostMode: true,
  selfHostServerUrl: "http://localhost:3000",
  selfHostAuthToken: "new-random-token",
  historyRetentionDays: 30,
};

describe("legacy worktree settings migration", () => {
  it("moves a generated local profile to the rotated token", () => {
    const result = migrateLegacyWorktreeToken(
      {
        ...worktreeDefaults,
        selfHostAuthToken: "tabber-dev-token-0",
      },
      worktreeDefaults
    );

    expect(result.migrated).toBe(true);
    expect(result.settings.selfHostAuthToken).toBe("new-random-token");
  });

  it("migrates the local token while self-host mode is disabled", () => {
    const result = migrateLegacyWorktreeToken(
      {
        ...worktreeDefaults,
        selfHostMode: false,
        selfHostAuthToken: "tabber-dev-token-0",
      },
      worktreeDefaults
    );

    expect(result.migrated).toBe(true);
    expect(result.settings.selfHostAuthToken).toBe("new-random-token");
    expect(result.settings.selfHostMode).toBe(false);
  });

  it("does not change a user-configured server", () => {
    const settings = {
      ...worktreeDefaults,
      selfHostServerUrl: "https://sync.example.test",
      selfHostAuthToken: "tabber-dev-token-0",
    };

    expect(migrateLegacyWorktreeToken(settings, worktreeDefaults)).toEqual({
      settings,
      migrated: false,
    });
  });

  it("does not overwrite an existing non-legacy token", () => {
    const settings = {
      ...worktreeDefaults,
      selfHostAuthToken: "user-configured-token",
    };

    expect(migrateLegacyWorktreeToken(settings, worktreeDefaults)).toEqual({
      settings,
      migrated: false,
    });
  });
});
