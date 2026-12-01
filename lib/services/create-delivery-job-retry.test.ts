import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { createDeliveryJob, DeliveryJobRejectedError } from "./create-delivery-job";

it("rechecks authorization after a uniqueness conflict instead of returning an unscoped replay", async () => {
  enableDeliveryTestEnvironment({ mocked: true });
  const conflict = new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2002", clientVersion: "test" });
  const transaction = vi.fn().mockRejectedValueOnce(conflict).mockRejectedValueOnce(new DeliveryJobRejectedError());
  const unscopedLookup = vi.fn();
  const db = { $transaction: transaction, delivery: { findUnique: unscopedLookup } } as unknown as PrismaClient;
  const now = new Date("2026-11-28T12:00:00Z");
  await expect(createDeliveryJob(db, { tenantId: "tenant", orderId: "order", actorStaffUserId: "staff", staffSessionId: "session", mfaVerifiedAt: now, now })).rejects.toBeInstanceOf(DeliveryJobRejectedError);
  expect(transaction).toHaveBeenCalledTimes(2);
  expect(unscopedLookup).not.toHaveBeenCalled();
});
