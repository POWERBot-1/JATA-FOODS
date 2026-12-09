import { describe, expect, it, vi } from "vitest";
import { lockStaffAuthorization, StaffAuthorizationRejectedError } from "./staff-authorization-transaction";

const now = new Date("2026-12-02T12:00:00.000Z");
const authorization = {
  sessionToken: "A".repeat(43),
  sessionId: "staff-session-1",
  staffUserId: "staff-owner-1",
  staffVersion: 7,
};

function transaction(options: {
  role?: string;
  status?: string;
  capabilities?: string[];
  mfaEnforced?: boolean;
  revokedAt?: Date | null;
  mfaVerifiedAt?: Date;
} = {}) {
  const results: unknown[][] = [
    [{ id: authorization.sessionId, staffUserId: authorization.staffUserId,
      mfaVerifiedAt: options.mfaVerifiedAt ?? new Date(now.getTime() - 60_000),
      expiresAt: new Date(now.getTime() + 60 * 60_000), revokedAt: options.revokedAt ?? null }],
    [{ id: authorization.staffUserId, status: options.status ?? "ACTIVE", role: options.role ?? "OWNER",
      commerceVersion: authorization.staffVersion, mfaEnforced: options.mfaEnforced ?? true,
      capabilities: options.capabilities ?? [] }],
    [{ verifiedAt: new Date(now.getTime() - 24 * 60 * 60_000), enabledAt: new Date(now.getTime() - 24 * 60 * 60_000) }],
    [{ now }],
  ];
  const queryRaw = vi.fn(async () => results.shift() ?? []);
  const tx = { $queryRaw: queryRaw };
  return { tx, queryRaw, results };
}

describe("transactional staff authorization policy", () => {
  it("authorizes a current active OWNER for OWNER_ONLY without a commerce-capability grant", async () => {
    const { tx, queryRaw } = transaction();
    const actor = await lockStaffAuthorization(tx as never, authorization, "OWNER_ONLY");

    expect(actor).toMatchObject({
      sessionId: authorization.sessionId,
      staffUserId: authorization.staffUserId,
      staffVersion: authorization.staffVersion,
      role: "OWNER",
    });
    expect(queryRaw).toHaveBeenCalledTimes(4);
  });

  it("does not let a non-OWNER role use OWNER_ONLY, even with another commerce capability", async () => {
    const { tx } = transaction({ role: "PROCUREMENT", capabilities: ["PROCUREMENT_REVIEW"] });

    await expect(lockStaffAuthorization(tx as never, authorization, "OWNER_ONLY"))
      .rejects.toBeInstanceOf(StaffAuthorizationRejectedError);
  });

  it("does not let the OWNER role bypass a different explicit commerce capability policy", async () => {
    const { tx } = transaction({ role: "OWNER" });

    await expect(lockStaffAuthorization(tx as never, authorization, "PROCUREMENT_DRAFT"))
      .rejects.toBeInstanceOf(StaffAuthorizationRejectedError);
  });
});
