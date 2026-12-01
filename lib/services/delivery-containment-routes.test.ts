import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
const touches = vi.hoisted(() => ({ principal: vi.fn(), trusted: vi.fn(), db: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { $transaction: touches.db } }));
vi.mock("@/lib/services/staff-http-auth", () => ({ getVerifiedStaffPrincipal: touches.principal, hasTrustedRequestOrigin: touches.trusted, resolveSignedClientIp: vi.fn() }));
import { POST as job } from "../../app/api/staff/deliveries/jobs/route";
import { GET as drivers } from "../../app/api/staff/deliveries/[deliveryId]/drivers/route";
import { POST as offer } from "../../app/api/staff/deliveries/[deliveryId]/offers/route";
import { POST as transition } from "../../app/api/staff/deliveries/[deliveryId]/transition/route";
import { POST as availability } from "../../app/api/staff/delivery-drivers/[driverId]/availability/route";
import { POST as grants } from "../../app/api/staff/delivery-grants/route";
import { POST as respond } from "../../app/api/delivery-sandbox/assignments/[assignmentId]/respond/route";
it("blocks every delivery route in production before auth, body, or database work", async () => {
  enableDeliveryTestEnvironment({ mocked: true }); Object.assign(process.env, { NODE_ENV: "production" });
  const request = new NextRequest("https://example.invalid/", { method: "POST", body: "{}" });
  const d = { params: Promise.resolve({ deliveryId: "delivery" }) };
  const result = await Promise.all([job(request), drivers(request, d), offer(request, d), transition(request, d),
    availability(request, { params: Promise.resolve({ driverId: "driver" }) }), grants(request),
    respond(request, { params: Promise.resolve({ assignmentId: "assignment" }) })]);
  expect(result.map((r) => r.status)).toEqual(Array(7).fill(404));
  expect(touches.principal).not.toHaveBeenCalled(); expect(touches.trusted).not.toHaveBeenCalled(); expect(touches.db).not.toHaveBeenCalled();
});
