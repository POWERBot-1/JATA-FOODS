import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { transitionDelivery } from "./transition-delivery";

const now = new Date("2026-11-28T12:00:00Z");
const input = { deliveryId: "delivery", tenantId: "tenant", assignmentId: "assignment", actorStaffUserId: "staff", staffSessionId: "session", mfaVerifiedAt: now, now, action: "PICK_UP" as const };

describe("delivery transition retry bounds", () => {
  it("stops after three definitely aborted serialization conflicts", async () => {
  enableDeliveryTestEnvironment({ mocked: true });
    const conflict = new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2034", clientVersion: "test" });
    const transaction = vi.fn().mockRejectedValue(conflict);
    await expect(transitionDelivery({ $transaction: transaction } as unknown as PrismaClient, input)).rejects.toBe(conflict);
    expect(transaction).toHaveBeenCalledTimes(3);
  });
  it("does not retry an ambiguous database outage", async () => {
    const outage = new Error("synthetic timeout with unknown commit outcome");
    const transaction = vi.fn().mockRejectedValue(outage);
    await expect(transitionDelivery({ $transaction: transaction } as unknown as PrismaClient, input)).rejects.toBe(outage);
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
