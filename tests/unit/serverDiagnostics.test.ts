import { describe, expect, it } from "vitest";
import { profileServerDiagnosticStep } from "../../apps/server/src/diagnostics";

describe("profileServerDiagnosticStep", () => {
  it("returns a rejected promise when run throws synchronously", async () => {
    await expect(
      profileServerDiagnosticStep(
        {
          operation: "test.operation",
        },
        () => {
          throw new Error("boom");
        }
      )
    ).rejects.toThrow("boom");
  });
});
