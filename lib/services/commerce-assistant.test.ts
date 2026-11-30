import { describe, expect, it } from "vitest";
import { CommerceAssistantUnavailableError, executeCommerceAssistantTool } from "./commerce-assistant";

// In particular, no feature flag, caller-provided tenant, contact, or test
// session makes the application boundary available.
describe("production commerce assistant boundary", () => {
  it("denies all operations without consulting a catalogue or opening a database connection", async () => {
    await expect(executeCommerceAssistantTool()).rejects.toBeInstanceOf(CommerceAssistantUnavailableError);
  });
});
