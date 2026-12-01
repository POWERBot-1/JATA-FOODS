import { describe, expect, it, vi } from "vitest";
import { acceptBuyerInvitation, createBuyerInvitation } from "./buyer-memberships";

// Real token, version, revocation and transaction behavior is exercised by the
// PostgreSQL integration tests. These checks cover denial before a DB write.
describe("buyer membership invalid inputs", () => {
  it("rejects malformed invitation credentials before opening a transaction", async () => {
    const transaction = vi.fn();
    await expect(acceptBuyerInvitation({ $transaction: transaction } as never, "invalid", "A".repeat(43))).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("rejects unsupported roles and capabilities before opening a transaction", async () => {
    const transaction = vi.fn();
    const db = { $transaction: transaction } as never;
    await expect(createBuyerInvitation(db, {} as never, { tenantId: "tenant", role: "OWNER" as never, capabilities: [] })).rejects.toThrow();
    await expect(createBuyerInvitation(db, {} as never, { tenantId: "tenant", role: "BUYER_BUYER", capabilities: ["ADMIN" as never] })).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled();
  });
});
