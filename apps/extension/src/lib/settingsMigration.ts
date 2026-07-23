interface SelfHostSettings {
  selfHostMode: boolean;
  selfHostServerUrl: string;
  selfHostAuthToken: string;
}

const LEGACY_WORKTREE_TOKEN_PATTERN = /^tabber-dev-token-\d+$/;

export function migrateLegacyWorktreeToken<T extends SelfHostSettings>(
  settings: T,
  worktreeDefaults: SelfHostSettings
): { settings: T; migrated: boolean } {
  const shouldMigrate =
    worktreeDefaults.selfHostMode &&
    worktreeDefaults.selfHostAuthToken.length > 0 &&
    settings.selfHostServerUrl === worktreeDefaults.selfHostServerUrl &&
    LEGACY_WORKTREE_TOKEN_PATTERN.test(settings.selfHostAuthToken);

  if (!shouldMigrate) {
    return { settings, migrated: false };
  }

  return {
    settings: {
      ...settings,
      selfHostAuthToken: worktreeDefaults.selfHostAuthToken,
    },
    migrated: true,
  };
}
