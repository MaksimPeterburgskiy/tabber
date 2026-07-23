import { describe, expect, it } from "vitest";
import { resolveServerHost } from "../../apps/server/src/config";

describe("server host configuration", () => {
  it("binds to loopback by default", () => {
    expect(resolveServerHost(undefined)).toBe("127.0.0.1");
  });

  it("preserves an explicit remote bind", () => {
    expect(resolveServerHost("0.0.0.0")).toBe("0.0.0.0");
  });
});
