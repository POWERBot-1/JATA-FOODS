import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { provisionDeliveryGrant, DeliveryGrantRejectedError } from "./provision-delivery-grant";

it("retries only a definitely aborted transaction and rechecks grant authorization", async () => {
  enableDeliveryTestEnvironment({ mocked: true });
  const now = new Date("2026-11-28T12:00:00Z");
  const conflict = new Error("synthetic", { cause: { kind: "TransactionWriteConflict", originalCode: "40001" } });
  conflict.name = "DriverAdapterError";
  const denied = new DeliveryGrantRejectedError();
  const tx = vi.fn().mockRejectedValueOnce(conflict).mockRejectedValueOnce(denied);
  const db = { $transaction: tx } as unknown as PrismaClient;
  await expect(provisionDeliveryGrant(db, { tenantId: "tenant", actorStaffUserId: "actor", staffSessionId: "session", mfaVerifiedAt: now,
    subjectId: "driver", kind: "DRIVER", action: "REVOKE", expectedVersion: 1, reasonCode: "ACCESS_REMOVED", now })).rejects.toBe(denied);
  expect(tx).toHaveBeenCalledTimes(2);
  const ambiguous = new Error("timeout"); tx.mockReset().mockRejectedValue(ambiguous);
  await expect(provisionDeliveryGrant(db, { tenantId: "tenant", actorStaffUserId: "actor", staffSessionId: "session", mfaVerifiedAt: now,
    subjectId: "driver", kind: "DRIVER", action: "REVOKE", expectedVersion: 1, reasonCode: "ACCESS_REMOVED", now })).rejects.toBe(ambiguous);
  expect(tx).toHaveBeenCalledTimes(1);
});
