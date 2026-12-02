import { describe, expect, it, vi } from "vitest";
import {
  approvePendingBuyerOrganization, BuyerOrganizationRejectedError, createPendingBuyerOrganization,
} from "./buyer-organization-onboarding";

describe("buyer organization onboarding input boundaries", () => {
  it("rejects incomplete provisioning before opening a transaction", async () => {
    const transaction = vi.fn();
    const db = { $transaction: transaction } as never;
    await expect(createPendingBuyerOrganization(db, {
      principalId: "", legalName: "Example Ltd", businessType: "HOTEL",
      idempotencyKey: "valid-idempotency-key-123",
      authorization: {} as never,
    })).rejects.toBeInstanceOf(BuyerOrganizationRejectedError);
    await expect(createPendingBuyerOrganization(db, {
      principalId: "principal_1", legalName: "", businessType: "HOTEL",
      idempotencyKey: "valid-idempotency-key-123",
      authorization: {} as never,
    })).rejects.toBeInstanceOf(BuyerOrganizationRejectedError);
    await expect(createPendingBuyerOrganization(db, {
      principalId: "principal_1", legalName: "Example Ltd", businessType: "HOTEL",
      idempotencyKey: "short",
      authorization: {} as never,
    })).rejects.toBeInstanceOf(BuyerOrganizationRejectedError);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("rejects invalid membership capabilities and missing approval reference before a transaction", async () => {
    const transaction = vi.fn();
    const db = { $transaction: transaction } as never;
    const common = {
      buyerId: "buyer_1", tenantId: "tenant_1", membershipId: "membership_1",
      approvalRef: "evidence-ref-001", authorization: {} as never,
    };
    await expect(approvePendingBuyerOrganization(db, { ...common, capabilities: ["OWNER" as never] }))
      .rejects.toBeInstanceOf(BuyerOrganizationRejectedError);
    await expect(approvePendingBuyerOrganization(db, { ...common, approvalRef: "", capabilities: [] }))
      .rejects.toBeInstanceOf(BuyerOrganizationRejectedError);
    await expect(approvePendingBuyerOrganization(db, { ...common, capabilities: ["ORDER_SUBMIT"] }))
      .rejects.toBeInstanceOf(BuyerOrganizationRejectedError);
    expect(transaction).not.toHaveBeenCalled();
  });
});
