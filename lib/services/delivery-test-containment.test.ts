import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient, Prisma } from "@/generated/prisma/client";
import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { isIsolatedDeliveryTest } from "./delivery-test-containment";
import { createDeliveryJob } from "./create-delivery-job";
import { rankEligibleDeliveryDrivers } from "./rank-eligible-delivery-drivers";
import { offerDeliveryAssignment } from "./offer-delivery-assignment";
import { respondToDeliveryAssignment } from "./respond-to-delivery-assignment";
import { transitionDelivery } from "./transition-delivery";
import { confirmDeliveryAvailability } from "./confirm-delivery-availability";
import { reviewDeliveryDriver } from "./review-delivery-driver";
import { provisionDeliveryGrant } from "./provision-delivery-grant";
import { expireDeliveryAssignment, sweepExpiredDeliveryAssignments } from "./expire-delivery-assignments";
import { submitDeliveryEvidence } from "./delivery-evidence";
import { MockDeliveryEvidenceStore } from "./delivery-evidence-storage";
const saved = { ...process.env };
afterEach(() => { for (const key of ["NODE_ENV", "JATA_FOODS_ENV", "JATA_FOODS_INTEGRATION", "ENABLE_DELIVERY_ISOLATED_TESTS", "DELIVERY_PROVIDER", "DATABASE_URL"]) {
  if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
} });
describe("delivery test containment", () => {
  it("requires every test-only condition; flags do not activate production", () => {
    enableDeliveryTestEnvironment({ mocked: true }); expect(isIsolatedDeliveryTest()).toBe(true);
    for (const [key, value] of [["NODE_ENV", "production"], ["NODE_ENV", "development"], ["JATA_FOODS_ENV", "staging"],
      ["JATA_FOODS_INTEGRATION", "0"], ["ENABLE_DELIVERY_ISOLATED_TESTS", "false"], ["DELIVERY_PROVIDER", "live"],
      ["DATABASE_URL", "postgresql://user:secret@production.invalid/db"]]) {
      const old = process.env[key]; process.env[key] = value; expect(isIsolatedDeliveryTest()).toBe(false); process.env[key] = old;
    }
  });
  it("rejects each direct mutation, match audit and expiry helper before any database access", async () => {
    enableDeliveryTestEnvironment({ mocked: true }); Object.assign(process.env, { NODE_ENV: "production" });
    const transaction = vi.fn(), findMany = vi.fn(), findUnique = vi.fn();
    const db = { $transaction: transaction, deliveryAssignment: { findMany, findUnique } } as unknown as PrismaClient;
    const tx = { deliveryAssignment: { findUnique } } as unknown as Prisma.TransactionClient;
    const now = new Date(), common = { tenantId: "tenant", actorStaffUserId: "staff", staffSessionId: "session", mfaVerifiedAt: now, now };
    const calls = [
      () => createDeliveryJob(db, { ...common, orderId: "order" }),
      () => rankEligibleDeliveryDrivers(db, { ...common, deliveryId: "delivery" }),
      () => offerDeliveryAssignment(db, { ...common, deliveryId: "delivery", driverId: "driver" }),
      () => respondToDeliveryAssignment(db, { assignmentId: "assignment", responseToken: "a".repeat(32), decision: "ACCEPT" }),
      () => transitionDelivery(db, { ...common, deliveryId: "delivery", assignmentId: "assignment", action: "PICK_UP" }),
      () => confirmDeliveryAvailability(db, { ...common, driverId: "driver", driverConfirmed: true, idempotencyKey: "key" }),
      () => reviewDeliveryDriver(db, { ...common, driverId: "driver", action: "START_REVIEW" }),
      () => provisionDeliveryGrant(db, { ...common, kind: "DRIVER", subjectId: "driver", action: "REVOKE", expectedVersion: 1, reasonCode: "OTHER" }),
      () => expireDeliveryAssignment(tx, "assignment", now),
      () => sweepExpiredDeliveryAssignments(db, { limit: 1, now }),
      () => submitDeliveryEvidence(db, new MockDeliveryEvidenceStore(), { ...common, deliveryId: "delivery", correlationId: "a".repeat(16), assignmentId: "assignment", kind: "PHOTO", bytes: new Uint8Array([1]) }),
    ];
    for (const call of calls) await expect(call()).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled(); expect(findMany).not.toHaveBeenCalled(); expect(findUnique).not.toHaveBeenCalled();
  });
});
