import { expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({ sweep: vi.fn(), count: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { deliveryAssignment: { count: calls.count } } }));
vi.mock("@/lib/services/expire-delivery-assignments", () => ({ sweepExpiredDeliveryAssignments: calls.sweep }));
import { GET, POST } from "../../app/api/internal/delivery-expiry/route";
it("does not expose a global worker or monitor even when secrets and flags are set", async () => {
  process.env.DELIVERY_EXPIRY_WORKER_ENABLED = "true";
  process.env.DELIVERY_EXPIRY_WORKER_TOKEN = "synthetic_worker_token_1234567890123456";
  process.env.DELIVERY_EXPIRY_MONITOR_TOKEN = "synthetic_monitor_token_123456789012345";
  expect((await GET()).status).toBe(404);
  expect((await POST()).status).toBe(404);
  expect(calls.sweep).not.toHaveBeenCalled(); expect(calls.count).not.toHaveBeenCalled();
});
