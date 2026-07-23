export function resolveServerHost(configuredHost: string | undefined): string {
  return configuredHost || "127.0.0.1";
}
