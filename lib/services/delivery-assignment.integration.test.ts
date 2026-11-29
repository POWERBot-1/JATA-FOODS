import { enableDeliveryTestEnvironment } from "./delivery-test-environment.test-support";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as grantRoute } from "../../app/api/staff/delivery-grants/route";
import { POST as offerRoute } from "../../app/api/staff/deliveries/[deliveryId]/offers/route";
import { POST as responseRoute } from "../../app/api/delivery-sandbox/assignments/[assignmentId]/respond/route";
import { POST as transitionRoute } from "../../app/api/staff/deliveries/[deliveryId]/transition/route";
import { GET as driverSearchRoute } from "../../app/api/staff/deliveries/[deliveryId]/drivers/route";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient, db as applicationDb } from "../db";
import { previewSyntheticDeliveryGrants } from "./delivery-grant-preview.test-support";
import { provisionDeliveryGrant, DeliveryGrantRejectedError } from "./provision-delivery-grant";
import { createDeliveryJob, DeliveryJobRejectedError } from "./create-delivery-job";
import { offerDeliveryAssignment, DeliveryAssignmentRejectedError } from "./offer-delivery-assignment";
import { rankEligibleDeliveryDrivers, DeliveryMatchingRequestError } from "./rank-eligible-delivery-drivers";
import { reviewDeliveryDriver, DeliveryDriverReviewRejectedError } from "./review-delivery-driver";
import { DeliveryAssignmentResponseRejectedError, respondToDeliveryAssignment } from "./respond-to-delivery-assignment";
import { DeliveryTransitionRejectedError, transitionDelivery } from "./transition-delivery";
import { sweepExpiredDeliveryAssignments } from "./expire-delivery-assignments";
import { confirmDeliveryAvailability, DeliveryAvailabilityRejectedError } from "./confirm-delivery-availability";
import type { PrismaClient } from "@/generated/prisma/client";

const db = createDbClient();
const enabled = process.env.JATA_FOODS_INTEGRATION === "1";
const tag = randomUUID();
const now = new Date("2026-11-28T12:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);
const orders: string[] = [];
const drivers: string[] = [];
const partners: string[] = [];
const proofNonces: string[] = [];
const proofKey = "synthetic_sandbox_proof_key_12345678901234567890";
function mockProof(deliveryId: string, assignmentId: string, buyerId: string, nonce = randomBytes(24).toString("base64url")) {
  proofNonces.push(nonce);
  const payload = Buffer.from(JSON.stringify({ version: 1, deliveryId, assignmentId, buyerId, nonce, evidenceDigest: "a".repeat(64), expiresAt: later(60000).getTime() })).toString("base64url");
  return `${payload}.${createHmac("sha256", proofKey).update(payload).digest("base64url")}`;
}
let buyerId = "", tenantId = "", siteId = "", productId = "", categoryId = "", staffId = "", sessionId = "";
const savedProofEnv = { ...process.env };

// These tests require a disposable PostgreSQL database. They create only namespaced synthetic records.
describe.skipIf(!enabled)("PostgreSQL delivery jobs and assignment responses", () => {
  const actor = () => ({ tenantId, actorStaffUserId: staffId, staffSessionId: sessionId, mfaVerifiedAt: now, now });
  beforeAll(async () => {
    enableDeliveryTestEnvironment();
    Object.assign(process.env, { ENABLE_DELIVERY_PROOF_SANDBOX: "true", DELIVERY_PROOF_SANDBOX_KEY: proofKey, DELIVERY_PROVIDER: "mock", JATA_FOODS_ENV: "test" });
    const staff = await db.staffUser.create({ data: {
      email: `delivery-${tag}@example.invalid`, displayName: "Test operator", role: "OPERATIONS", status: "ACTIVE", mfaEnforced: true,
      mfaCredential: { create: { encryptedSecret: "test", encryptionKeyVersion: "test", verifiedAt: now, enabledAt: now } },
    } });
    staffId = staff.id;
    sessionId = (await db.staffSession.create({ data: {
      staffUserId: staffId, tokenHash: randomBytes(32).toString("hex"), mfaVerifiedAt: now, expiresAt: later(3600000),
    } })).id;
    buyerId = (await db.buyer.create({ data: { legalName: "Delivery test buyer", businessType: "TEST", status: "ACTIVE" } })).id;
    tenantId = (await db.deliveryEvidenceTenant.create({ data: { buyerId } })).id;
    await db.deliveryEvidenceMembership.create({ data: { tenantId, staffId, active: true, canManageDelivery: true, deliveryGrantExpiresAt: later(86400000) } });
    siteId = (await db.deliverySite.create({ data: { buyerId, label: "Test", county: "Nairobi", locality: "Westlands", addressText: "Test" } })).id;
    categoryId = (await db.productCategory.create({ data: { name: `Delivery ${tag}`, slug: `delivery-${tag}` } })).id;
    productId = (await db.product.create({ data: {
      categoryId, sku: `DEL-${tag}`, name: "Test chilled food", baseUnit: "kg", storageType: "CHILLED",
      status: "ACTIVE", unitWeightKg: "2", requiresColdChain: true,
    } })).id;
  });

  afterAll(async () => {
    const deliveries = await db.delivery.findMany({ where: { orderId: { in: orders } }, select: { id: true } });
    const deliveryIds = deliveries.map((d) => d.id);
    const assignments = await db.deliveryAssignment.findMany({ where: { deliveryId: { in: deliveryIds } }, select: { id: true } });
    await db.auditEvent.deleteMany({ where: { OR: [
      { entityType: "Delivery", entityId: { in: deliveryIds } },
      { entityType: "DeliveryAssignment", entityId: { in: assignments.map((a) => a.id) } },
      { entityType: "DeliveryDriver", entityId: { in: drivers } },
    ] } });
    await db.idempotencyRecord.deleteMany({ where: { OR: [
      { scope: { in: drivers.map((id) => `delivery-availability:${id}`) } },
      { scope: "delivery-proof-attestation", key: { in: proofNonces } },
    ] } });
    await db.deliveryTrackingEvent.deleteMany({ where: { deliveryId: { in: deliveryIds } } });
    await db.deliveryAssignment.deleteMany({ where: { deliveryId: { in: deliveryIds } } });
    await db.delivery.deleteMany({ where: { id: { in: deliveryIds } } });
    await db.customerOrder.deleteMany({ where: { id: { in: orders } } });
    await db.deliveryTenantDriver.deleteMany({ where: { driverId: { in: drivers } } });
    await db.deliveryTenantPartner.deleteMany({ where: { partnerId: { in: partners } } });
    await db.deliveryEvidenceMembership.deleteMany({ where: { tenantId } });
    await db.deliveryEvidenceTenant.deleteMany({ where: { id: tenantId } });
    await db.deliveryDriver.deleteMany({ where: { id: { in: drivers } } });
    await db.deliveryPartner.deleteMany({ where: { id: { in: partners } } });
    await db.product.deleteMany({ where: { id: productId } });
    await db.productCategory.deleteMany({ where: { id: categoryId } });
    await db.deliverySite.deleteMany({ where: { id: siteId } });
    await db.buyer.deleteMany({ where: { id: buyerId } });
    await db.staffUser.deleteMany({ where: { id: staffId } });
    await db.$disconnect();
    await applicationDb.$disconnect();
    for (const name of ["ENABLE_DELIVERY_PROOF_SANDBOX", "DELIVERY_PROOF_SANDBOX_KEY", "DELIVERY_PROVIDER", "JATA_FOODS_ENV"]) {
      if (savedProofEnv[name] === undefined) delete process.env[name]; else process.env[name] = savedProofEnv[name];
    }
  });

  async function order() {
    const value = await db.customerOrder.create({ data: {
      orderNumber: `DEL-${randomUUID()}`, buyerId, deliverySiteId: siteId, status: "READY_FOR_DISPATCH",
      subtotal: "20", total: "20", lines: { create: { productId, quantity: "2", unitPrice: "10", lineTotal: "20", fulfilmentMode: "JATA_STOCK" } },
    } });
    orders.push(value.id);
    return value.id;
  }
  async function job() { return (await createDeliveryJob(db, { orderId: await order(), ...actor() })).deliveryId; }
  async function driver() {
    const value = await db.deliveryDriver.create({ data: {
      fullName: "Synthetic driver", phoneE164: `+254${randomBytes(6).toString("hex")}`, county: "Nairobi", locality: "Westlands",
      status: "APPROVED", vehicleType: "VAN", vehicleRegistration: randomUUID(), capacityKg: "10", coldChainCapable: true,
      availabilityStatus: "AVAILABLE", availabilityConfirmedAt: now, licenceValidUntil: later(86400000),
      insuranceValidUntil: later(86400000), foodHandlingValidUntil: later(86400000),
      serviceAreas: { create: { county: "Nairobi", locality: "Westlands" } },
    } });
    drivers.push(value.id);
    await db.deliveryTenantDriver.create({ data: { tenantId, driverId: value.id, active: true, expiresAt: later(86400000) } });
    return value.id;
  }
  async function offer(deliveryId: string, driverId: string, at = now) {
    return offerDeliveryAssignment(db, { deliveryId, driverId, ...actor(), now: at });
  }
  const respond = (assignmentId: string, responseToken: string, decision: "ACCEPT" | "DECLINE", at = now) =>
    respondToDeliveryAssignment(db, { assignmentId, responseToken, decision, now: at });

  it("blocks production-mode direct transitions, expiry and job replay without changing PostgreSQL state", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const before = await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } });
    const audits = await db.auditEvent.count({ where: { entityId: issued.assignmentId } });
    const orderId = before.orderId, old = process.env.NODE_ENV;
    try {
      Object.assign(process.env, { NODE_ENV: "production" });
      await expect(createDeliveryJob(db, { ...actor(), orderId })).rejects.toBeInstanceOf(DeliveryJobRejectedError);
      await expect(transitionDelivery(db, { ...actor(), deliveryId, assignmentId: issued.assignmentId, action: "PICK_UP" })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
      await expect(sweepExpiredDeliveryAssignments(db, { limit: 50, now: later(600000) })).rejects.toThrow("unavailable");
      expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe(before.status);
      expect((await db.customerOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("READY_FOR_DISPATCH");
      expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId } })).toBe(audits);
    } finally { Object.assign(process.env, { NODE_ENV: old }); }
  });

  it("scopes job, driver matching, offers, availability and review to membership, buyer, driver and partner", async () => {
    const otherBuyer = await db.buyer.create({ data: { legalName: "Other synthetic buyer", businessType: "TEST", status: "ACTIVE" } });
    const otherTenant = await db.deliveryEvidenceTenant.create({ data: { buyerId: otherBuyer.id } });
    await db.deliveryEvidenceMembership.create({ data: { tenantId: otherTenant.id, staffId, active: true, canManageDelivery: true, deliveryGrantExpiresAt: later(86400000) } });
    const deliveryId = await job(), orderId = (await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).orderId;
    const driverA = await driver(), driverB = await driver();
    await db.deliveryTenantDriver.delete({ where: { tenantId_driverId: { tenantId, driverId: driverB } } });
    await db.deliveryTenantDriver.create({ data: { tenantId: otherTenant.id, driverId: driverB, active: true, expiresAt: later(86400000) } });
    const partner = await db.deliveryPartner.create({ data: { legalName: "Other synthetic partner", phoneE164: `+254${randomBytes(6).toString("hex")}`, county: "Nairobi", locality: "Westlands", status: "APPROVED", foodHandlingVerified: true, foodHandlingValidUntil: later(86400000) } });
    partners.push(partner.id);
    await db.deliveryTenantPartner.create({ data: { tenantId: otherTenant.id, partnerId: partner.id, active: true, expiresAt: later(86400000) } });
    try {
      await expect(createDeliveryJob(db, { orderId, ...actor(), tenantId: otherTenant.id })).rejects.toBeInstanceOf(DeliveryJobRejectedError);
      await expect(createDeliveryJob(db, { orderId, ...actor(), tenantId: "" })).rejects.toBeInstanceOf(DeliveryJobRejectedError);
      await expect(rankEligibleDeliveryDrivers(db, { deliveryId, ...actor(), tenantId: otherTenant.id })).rejects.toBeInstanceOf(DeliveryMatchingRequestError);
      const matched = await rankEligibleDeliveryDrivers(db, { deliveryId, ...actor() });
      expect(matched.some((item) => item.driverId === driverA)).toBe(true);
      expect(matched.some((item) => item.driverId === driverB)).toBe(false);
      await expect(offerDeliveryAssignment(db, { deliveryId, driverId: driverB, ...actor() })).rejects.toBeInstanceOf(DeliveryAssignmentRejectedError);
      await expect(confirmDeliveryAvailability(db, { driverId: driverB, ...actor(), driverConfirmed: true, idempotencyKey: randomUUID() })).rejects.toBeInstanceOf(DeliveryAvailabilityRejectedError);
      await expect(reviewDeliveryDriver(db, { driverId: driverA, ...actor(), tenantId: otherTenant.id, action: "SUSPEND", reasonCode: "OTHER" })).rejects.toBeInstanceOf(DeliveryDriverReviewRejectedError);
      await db.deliveryDriver.update({ where: { id: driverA }, data: { partnerId: partner.id } });
      await expect(offerDeliveryAssignment(db, { deliveryId, driverId: driverA, ...actor() })).rejects.toBeInstanceOf(DeliveryAssignmentRejectedError);
      expect((await rankEligibleDeliveryDrivers(db, { deliveryId, ...actor() })).some((item) => item.driverId === driverA)).toBe(false);
      expect(await db.deliveryAssignment.count({ where: { deliveryId } })).toBe(0);
      await db.deliveryDriver.update({ where: { id: driverA }, data: { partnerId: null } });
      const issued = await offer(deliveryId, driverA);
      await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
      const common = { deliveryId, assignmentId: issued.assignmentId, ...actor() };
      await expect(transitionDelivery(db, { ...common, tenantId: otherTenant.id, action: "CANCEL", reasonCode: "OTHER" })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
      await transitionDelivery(db, { ...common, action: "PICK_UP" });
      await transitionDelivery(db, { ...common, action: "IN_TRANSIT" });
      await expect(transitionDelivery(db, { ...common, tenantId: otherTenant.id, action: "COMPLETE", proofOfDeliveryRef: mockProof(deliveryId, issued.assignmentId, buyerId), recipientAcknowledged: true })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
      expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("IN_TRANSIT");
      expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverA } })).availabilityStatus).toBe("BUSY");
      expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: { in: ["DELIVERY_CANCEL", "DELIVERY_COMPLETE"] } } })).toBe(0);
    } finally {
      await db.deliveryDriver.update({ where: { id: driverA }, data: { partnerId: null } });
      await db.deliveryTenantDriver.deleteMany({ where: { tenantId: otherTenant.id } });
      await db.deliveryTenantDriver.create({ data: { tenantId, driverId: driverB, active: true, expiresAt: later(86400000) } });
      await db.deliveryTenantPartner.deleteMany({ where: { tenantId: otherTenant.id } });
      await db.deliveryEvidenceMembership.deleteMany({ where: { tenantId: otherTenant.id } });
      await db.deliveryEvidenceTenant.delete({ where: { id: otherTenant.id } });
      await db.buyer.delete({ where: { id: otherBuyer.id } });
    }
  });

  it("provisions scoped grants with explicit authority, expiry, conflict detection and atomic audit", async () => {
    const owner = await db.staffUser.create({ data: { email: `grant-owner-${randomUUID()}@example.invalid`, displayName: "Synthetic owner", role: "OWNER", status: "ACTIVE", mfaEnforced: true,
      mfaCredential: { create: { encryptedSecret: "test", encryptionKeyVersion: "test", verifiedAt: now, enabledAt: now } } } });
    const target = await db.staffUser.create({ data: { email: `grant-target-${randomUUID()}@example.invalid`, displayName: "New synthetic operator", role: "OPERATIONS", status: "ACTIVE", mfaEnforced: true,
      mfaCredential: { create: { encryptedSecret: "test", encryptionKeyVersion: "test", verifiedAt: now, enabledAt: now } } } });
    const targetSession = await db.staffSession.create({ data: { staffUserId: target.id, tokenHash: randomBytes(32).toString("hex"), mfaVerifiedAt: now, expiresAt: later(3600000) } });
    const session = await db.staffSession.create({ data: { staffUserId: owner.id, tokenHash: randomBytes(32).toString("hex"), mfaVerifiedAt: now, expiresAt: later(3600000) } });
    await db.deliveryEvidenceMembership.create({ data: { tenantId, staffId: owner.id, active: true, canProvisionDelivery: true, provisionExpiresAt: later(86400000) } });
    const admin = { tenantId, actorStaffUserId: owner.id, staffSessionId: session.id, mfaVerifiedAt: now, now };
    const base = { ...admin, kind: "STAFF" as const, subjectId: target.id, action: "SET" as const, expectedVersion: null, expiresAt: later(3600000), reasonCode: "ONBOARDING" as const };
    const driverId = await driver();
    const partner = await db.deliveryPartner.create({ data: { legalName: "Synthetic scoped partner", phoneE164: `+254${randomBytes(6).toString("hex")}`, county: "Nairobi", locality: "Westlands" } });
    partners.push(partner.id);
    const orderId = await order();
    const targetActor = { tenantId, actorStaffUserId: target.id, staffSessionId: targetSession.id, mfaVerifiedAt: now, now };
    try {
      await expect(createDeliveryJob(db, { orderId, ...targetActor })).rejects.toBeInstanceOf(DeliveryJobRejectedError);
      await expect(provisionDeliveryGrant(db, { ...base, tenantId: "other-tenant" })).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
      await expect(provisionDeliveryGrant(db, { ...base, subjectId: owner.id })).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
      await expect(provisionDeliveryGrant(db, { ...base, actorStaffUserId: staffId, staffSessionId: sessionId })).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
      await expect(provisionDeliveryGrant(db, { ...base, expiresAt: now })).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
      await expect(provisionDeliveryGrant(db, { ...base, expiresAt: later(2 * 86400000) })).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
      const failing = db.$extends({ query: { auditEvent: { async create({ args, query }) {
        if (args.data.entityId === target.id) throw new Error("synthetic grant audit outage"); return query(args);
      } } } }) as unknown as PrismaClient;
      await expect(provisionDeliveryGrant(failing, base)).rejects.toThrow("synthetic grant audit outage");
      expect(await db.deliveryEvidenceMembership.findUnique({ where: { tenantId_staffId: { tenantId, staffId: target.id } } })).toBeNull();
      expect(await provisionDeliveryGrant(db, base)).toEqual({ version: 1, active: true });
      const member = await db.deliveryEvidenceMembership.findUniqueOrThrow({ where: { tenantId_staffId: { tenantId, staffId: target.id } } });
      expect(member).toMatchObject({ canManageDelivery: true, canSubmit: false, canReview: false, canProvisionDelivery: false });
      const created = await createDeliveryJob(db, { orderId, ...targetActor });
      expect(created.replayed).toBe(false);
      await expect(provisionDeliveryGrant(db, base)).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
      const revoke = { ...admin, kind: "STAFF" as const, subjectId: target.id, action: "REVOKE" as const, expectedVersion: 1, reasonCode: "ACCESS_REMOVED" as const };
      expect(await provisionDeliveryGrant(db, revoke)).toEqual({ version: 2, active: false });
      await expect(createDeliveryJob(db, { orderId, ...targetActor })).rejects.toBeInstanceOf(DeliveryJobRejectedError);
      await expect(provisionDeliveryGrant(db, revoke)).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
      const change = { ...admin, kind: "DRIVER" as const, subjectId: driverId, action: "SET" as const, expectedVersion: 0, expiresAt: later(3600000), reasonCode: "RENEWAL" as const };
      const races = await Promise.allSettled([provisionDeliveryGrant(db, change), provisionDeliveryGrant(db, change)]);
      expect(races.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const partnerGrant = { ...admin, kind: "PARTNER" as const, subjectId: partner.id, action: "SET" as const, expectedVersion: null, expiresAt: later(3600000), reasonCode: "ONBOARDING" as const };
      expect(await provisionDeliveryGrant(db, partnerGrant)).toEqual({ version: 1, active: true });
      expect(await provisionDeliveryGrant(db, { ...admin, kind: "PARTNER", subjectId: partner.id, action: "REVOKE", expectedVersion: 1, reasonCode: "ACCESS_REMOVED" })).toEqual({ version: 2, active: false });
      const audit = await db.auditEvent.findMany({ where: { entityType: "DeliveryGrant", entityId: { in: [target.id, driverId, partner.id] } }, orderBy: { createdAt: "asc" } });
      expect(audit).toHaveLength(5);
      expect(audit.every((event) => event.actorId === owner.id && (event.metadata as { tenantId: string }).tenantId === tenantId)).toBe(true);
      await db.deliveryEvidenceMembership.update({ where: { tenantId_staffId: { tenantId, staffId: owner.id } }, data: { provisionExpiresAt: now } });
      await expect(provisionDeliveryGrant(db, { ...change, expectedVersion: 1 })).rejects.toBeInstanceOf(DeliveryGrantRejectedError);
    } finally {
      await db.auditEvent.deleteMany({ where: { entityType: "DeliveryGrant", entityId: { in: [target.id, driverId, partner.id] } } });
      await db.auditEvent.deleteMany({ where: { actorId: target.id } });
      await db.deliveryEvidenceMembership.deleteMany({ where: { tenantId, staffId: { in: [owner.id, target.id] } } });
      await db.staffUser.deleteMany({ where: { id: { in: [owner.id, target.id] } } });
    }
  });

  it("requires a real tenant delegator session at the grant HTTP route", async () => {
    const realNow = new Date(), token = randomBytes(32).toString("base64url");
    const owner = await db.staffUser.create({ data: { email: `route-owner-${randomUUID()}@example.invalid`, displayName: "Synthetic owner", role: "OWNER", status: "ACTIVE", mfaEnforced: true,
      mfaCredential: { create: { encryptedSecret: "test", encryptionKeyVersion: "test", verifiedAt: realNow, enabledAt: realNow } } } });
    await db.staffSession.create({ data: { staffUserId: owner.id, tokenHash: createHash("sha256").update(token).digest("hex"), mfaVerifiedAt: realNow, expiresAt: new Date(realNow.getTime() + 3600000) } });
    await db.deliveryEvidenceMembership.create({ data: { tenantId, staffId: owner.id, active: true, canProvisionDelivery: true, provisionExpiresAt: new Date(realNow.getTime() + 7200000) } });
    const driverId = await driver();
    const previous = process.env.PUBLIC_BASE_URL; process.env.PUBLIC_BASE_URL = "https://example.invalid";
    const request = (tenant: string, body: unknown = { kind: "DRIVER", subjectId: driverId, action: "REVOKE", expectedVersion: 0, reasonCode: "ACCESS_REMOVED" }) => new NextRequest("https://example.invalid/api/staff/delivery-grants", { method: "POST", headers: {
      origin: "https://example.invalid", cookie: `jata_staff_session=${token}`, "content-type": "application/json", "x-jata-delivery-tenant": tenant,
    }, body: JSON.stringify(body) });
    try {
      expect((await grantRoute(request("other-tenant"))).status).toBe(409);
      expect((await grantRoute(request(tenantId))).status).toBe(200);
      expect((await grantRoute(request(tenantId))).status).toBe(409);
      expect((await db.deliveryTenantDriver.findUniqueOrThrow({ where: { tenantId_driverId: { tenantId, driverId } } })).active).toBe(false);
      expect(await db.auditEvent.count({ where: { actorId: owner.id, entityType: "DeliveryGrant", entityId: driverId, action: "DELIVERY_GRANT_REVOKED" } })).toBe(1);
      const evidenceGrant = { kind: "EVIDENCE_SUBMIT", subjectId: staffId, action: "SET", expectedVersion: 0,
        expiresAt: new Date(realNow.getTime() + 3600000).toISOString(), reasonCode: "ONBOARDING" };
      expect((await grantRoute(request("other-tenant", evidenceGrant))).status).toBe(409);
      expect((await grantRoute(request(tenantId, evidenceGrant))).status).toBe(200);
      expect((await db.deliveryEvidenceMembership.findUniqueOrThrow({ where: { tenantId_staffId: { tenantId, staffId } } })).canSubmit).toBe(true);
      expect((await grantRoute(request(tenantId, { kind: "EVIDENCE_SUBMIT", subjectId: staffId, action: "REVOKE", expectedVersion: 1, reasonCode: "ACCESS_REMOVED" }))).status).toBe(200);
      expect((await db.deliveryEvidenceMembership.findUniqueOrThrow({ where: { tenantId_staffId: { tenantId, staffId } } })).canSubmit).toBe(false);
      expect(await db.auditEvent.count({ where: { actorId: owner.id, entityType: "DeliveryGrant", entityId: staffId } })).toBe(2);
    } finally {
      if (previous === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = previous;
      await db.auditEvent.deleteMany({ where: { actorId: owner.id } });
      await db.deliveryEvidenceMembership.deleteMany({ where: { tenantId, staffId: owner.id } });
      await db.staffUser.delete({ where: { id: owner.id } });
    }
  });

  it("denies expired and missing grant dates in actual job, matching, offer and response paths", async () => {
    const orderId = await order(), staffKey = { tenantId_staffId: { tenantId, staffId } };
    await db.deliveryEvidenceMembership.update({ where: staffKey, data: { deliveryGrantExpiresAt: now } });
    try { await expect(createDeliveryJob(db, { orderId, ...actor() })).rejects.toBeInstanceOf(DeliveryJobRejectedError); }
    finally { await db.deliveryEvidenceMembership.update({ where: staffKey, data: { deliveryGrantExpiresAt: later(86400000) } }); }
    const deliveryId = (await createDeliveryJob(db, { orderId, ...actor() })).deliveryId, driverId = await driver();
    const key = { tenantId_driverId: { tenantId, driverId } };
    await db.deliveryTenantDriver.update({ where: key, data: { expiresAt: null } });
    const inventory = await previewSyntheticDeliveryGrants(buyerId, now);
    expect(inventory.grantInventory).toContainEqual({ kind: "DRIVER", subjectId: driverId, version: 0, status: "NULL_EXPIRY" });
    expect((await rankEligibleDeliveryDrivers(db, { deliveryId, ...actor() })).some((row) => row.driverId === driverId)).toBe(false);
    await expect(offer(deliveryId, driverId)).rejects.toBeInstanceOf(DeliveryAssignmentRejectedError);
    await db.deliveryTenantDriver.update({ where: key, data: { expiresAt: later(86400000) } });
    const partner = await db.deliveryPartner.create({ data: { legalName: "Synthetic partner", phoneE164: `+254${randomBytes(6).toString("hex")}`, county: "Nairobi", locality: "Westlands", status: "APPROVED", foodHandlingVerified: true, foodHandlingValidUntil: later(86400000) } });
    partners.push(partner.id);
    await db.deliveryDriver.update({ where: { id: driverId }, data: { partnerId: partner.id } });
    const partnerKey = { tenantId_partnerId: { tenantId, partnerId: partner.id } };
    await db.deliveryTenantPartner.create({ data: { tenantId, partnerId: partner.id, active: true, expiresAt: now } });
    expect((await rankEligibleDeliveryDrivers(db, { deliveryId, ...actor() })).some((row) => row.driverId === driverId)).toBe(false);
    await expect(offer(deliveryId, driverId)).rejects.toBeInstanceOf(DeliveryAssignmentRejectedError);
    await db.deliveryTenantPartner.update({ where: partnerKey, data: { expiresAt: later(86400000) } });
    const issued = await offer(deliveryId, driverId);
    await db.deliveryTenantPartner.update({ where: partnerKey, data: { expiresAt: now } });
    await expect(respond(issued.assignmentId, issued.responseToken, "ACCEPT")).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    await db.deliveryTenantDriver.update({ where: key, data: { expiresAt: now } });
    const preview = await previewSyntheticDeliveryGrants(buyerId, now);
    expect(preview.driversMissingActiveGrant).toContain(driverId);
    expect(preview.partnersMissingActiveGrant).toContain(partner.id);
    expect(preview.staffRequirements).toBe("NOT_INFERRED");
    await expect(respond(issued.assignmentId, issued.responseToken, "ACCEPT")).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    expect((await db.deliveryAssignment.findUniqueOrThrow({ where: { id: issued.assignmentId } })).status).toBe("OFFERED");
  });

  it("rejects unknown driver-review actions and reason codes without changing state or audit", async () => {
    const driverId = await driver();
    const badAction = { driverId, ...actor(), action: "UNKNOWN" } as unknown as Parameters<typeof reviewDeliveryDriver>[1];
    const badReason = { driverId, ...actor(), action: "SUSPEND", reasonCode: "UNCONTROLLED_TEXT" } as unknown as Parameters<typeof reviewDeliveryDriver>[1];
    await expect(reviewDeliveryDriver(db, badAction)).rejects.toBeInstanceOf(DeliveryDriverReviewRejectedError);
    await expect(reviewDeliveryDriver(db, badReason)).rejects.toBeInstanceOf(DeliveryDriverReviewRejectedError);
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).status).toBe("APPROVED");
    expect(await db.auditEvent.count({ where: { entityType: "DeliveryDriver", entityId: driverId } })).toBe(0);
  });

  it("does not approve a driver solely from staff-submitted document references", async () => {
    const driverId = await driver();
    await db.deliveryDriver.update({ where: { id: driverId }, data: { status: "UNDER_REVIEW" } });
    await reviewDeliveryDriver(db, { driverId, ...actor(), action: "VERIFY_DOCUMENTS", licenceEvidenceRef: "docs/licence-123",
      licenceValidUntil: later(86400000), insuranceEvidenceRef: "docs/insurance-123", insuranceValidUntil: later(86400000),
      foodHandlingEvidenceRef: "docs/food-123", foodHandlingValidUntil: later(86400000) });
    expect(await db.auditEvent.count({ where: { entityId: driverId, action: "DELIVERY_DRIVER_DOCUMENTS_STAFF_ATTESTED" } })).toBe(1);
    await expect(reviewDeliveryDriver(db, { driverId, ...actor(), action: "APPROVE" })).rejects.toBeInstanceOf(DeliveryDriverReviewRejectedError);
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).status).toBe("UNDER_REVIEW");
    expect(await db.auditEvent.count({ where: { entityId: driverId, action: { in: ["DELIVERY_DRIVER_APPROVED", "DELIVERY_DRIVER_DOCUMENTS_VERIFIED"] } } })).toBe(0);
  });

  it("denies staff and bearer replays after scope revocation without altering assignments", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    const driverKey = { tenantId_driverId: { tenantId, driverId } };
    const staffKey = { tenantId_staffId: { tenantId, staffId } };
    await db.deliveryTenantDriver.update({ where: driverKey, data: { active: false } });
    try { await expect(respond(issued.assignmentId, issued.responseToken, "ACCEPT")).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError); }
    finally { await db.deliveryTenantDriver.update({ where: driverKey, data: { active: true } }); }
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    await db.deliveryTenantDriver.update({ where: driverKey, data: { active: false } });
    try { await expect(respond(issued.assignmentId, issued.responseToken, "ACCEPT")).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError); }
    finally { await db.deliveryTenantDriver.update({ where: driverKey, data: { active: true } }); }
    await db.deliveryEvidenceMembership.update({ where: staffKey, data: { active: false } });
    try {
      await expect(transitionDelivery(db, { deliveryId, assignmentId: issued.assignmentId, ...actor(), action: "CANCEL", reasonCode: "OTHER" })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
      const orderId = (await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).orderId;
      await expect(createDeliveryJob(db, { orderId, ...actor() })).rejects.toBeInstanceOf(DeliveryJobRejectedError);
      expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("ACCEPTED");
      expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("BUSY");
    } finally { await db.deliveryEvidenceMembership.update({ where: staffKey, data: { active: true } }); }
  });

  it("serializes membership revocation with a transition and denies subsequent actions", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const pickup = { deliveryId, assignmentId: issued.assignmentId, ...actor(), action: "PICK_UP" as const };
    const staffKey = { tenantId_staffId: { tenantId, staffId } };
    const outcomes = await Promise.allSettled([
      db.deliveryEvidenceMembership.update({ where: staffKey, data: { active: false } }), transitionDelivery(db, pickup),
    ]);
    expect(outcomes[0].status).toBe("fulfilled");
    try {
      await expect(transitionDelivery(db, pickup)).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
      const count = await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_PICK_UP" } });
      expect(count).toBe(outcomes[1].status === "fulfilled" ? 1 : 0);
      expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe(outcomes[1].status === "fulfilled" ? "PICKED_UP" : "ACCEPTED");
    } finally { await db.deliveryEvidenceMembership.update({ where: staffKey, data: { active: true } }); }
  });

  it("creates one job and replays a duplicate without another audit event", async () => {
    const orderId = await order();
    const [a, b] = await Promise.all([createDeliveryJob(db, { orderId, ...actor() }), createDeliveryJob(db, { orderId, ...actor() })]);
    expect(a.deliveryId).toBe(b.deliveryId);
    expect(await db.delivery.count({ where: { orderId } })).toBe(1);
    expect(await db.auditEvent.count({ where: { entityType: "Delivery", entityId: a.deliveryId, action: "DELIVERY_JOB_CREATED" } })).toBe(1);
  });

  it.each(["ACCEPT", "DECLINE"] as const)("replays %s only for the same decision within the original token lifetime", async (decision) => {
    const deliveryId = await job(), driverId = await driver();
    const issued = await offer(deliveryId, driverId);
    const result = await respond(issued.assignmentId, issued.responseToken, decision);
    expect(result.status).toBe(decision === "ACCEPT" ? "ACCEPTED" : "DECLINED");
    expect(await respond(issued.assignmentId, issued.responseToken, decision, later(1000))).toEqual(result);
    await expect(respond(issued.assignmentId, issued.responseToken, decision === "ACCEPT" ? "DECLINE" : "ACCEPT")).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    await expect(respond(issued.assignmentId, issued.responseToken, decision, issued.expiresAt)).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    await expect(respond(issued.assignmentId, "x".repeat(32), decision)).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: `DELIVERY_ASSIGNMENT_${decision === "ACCEPT" ? "ACCEPTED" : "DECLINED"}` } })).toBe(1);
    expect(await db.deliveryTrackingEvent.count({ where: { assignmentId: issued.assignmentId } })).toBe(2);
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe(decision === "ACCEPT" ? "BUSY" : "AVAILABLE");
    if (decision === "DECLINE") expect((await offer(deliveryId, await driver())).assignmentId).not.toBe(issued.assignmentId);
  });

  it("expires an offer once and permits reassignment", async () => {
    const deliveryId = await job();
    const issued = await offer(deliveryId, await driver());
    expect((await respond(issued.assignmentId, issued.responseToken, "ACCEPT", issued.expiresAt)).status).toBe("EXPIRED");
    await expect(respond(issued.assignmentId, issued.responseToken, "ACCEPT", issued.expiresAt)).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("PENDING");
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_EXPIRED" } })).toBe(1);
    await offer(deliveryId, await driver(), issued.expiresAt);
  });

  it("sweeps expired offers once under concurrent workers and prunes terminal retry proofs", async () => {
    const deliveryId = await job(), issued = await offer(deliveryId, await driver());
    const otherDelivery = await job(), other = await offer(otherDelivery, await driver());
    await respond(other.assignmentId, other.responseToken, "DECLINE");
    await Promise.all([
      sweepExpiredDeliveryAssignments(db, { limit: 50, now: issued.expiresAt }),
      sweepExpiredDeliveryAssignments(db, { limit: 50, now: issued.expiresAt }),
    ]);
    expect((await db.deliveryAssignment.findUniqueOrThrow({ where: { id: issued.assignmentId } })).status).toBe("EXPIRED");
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_EXPIRED" } })).toBe(1);
    expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("PENDING");
    expect((await db.deliveryAssignment.findUniqueOrThrow({ where: { id: other.assignmentId } })).responseTokenHash).toBeNull();
    await expect(respond(other.assignmentId, other.responseToken, "DECLINE", issued.expiresAt)).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    expect((await sweepExpiredDeliveryAssignments(db, { limit: 50, now: issued.expiresAt })).expired).toBe(0);
  });

  it("recovers a delayed expiry after a worker interruption without duplicating events", async () => {
    const deliveryId = await job(), issued = await offer(deliveryId, await driver());
    await sweepExpiredDeliveryAssignments(db, { limit: 50, now: later(600000) });
    await sweepExpiredDeliveryAssignments(db, { limit: 50, now: later(600001) });
    expect((await db.deliveryAssignment.findUniqueOrThrow({ where: { id: issued.assignmentId } })).status).toBe("EXPIRED");
    expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("PENDING");
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_EXPIRED" } })).toBe(1);
  });

  it("rolls back a failed expiry audit and recovers on the next sweep", async () => {
    const deliveryId = await job(), issued = await offer(deliveryId, await driver());
    const failingDb = db.$extends({ query: { auditEvent: { async create({ args, query }) {
      if (args.data.entityId === issued.assignmentId && args.data.action === "DELIVERY_ASSIGNMENT_EXPIRED") throw new Error("synthetic expiry audit outage");
      return query(args);
    } } } }) as unknown as PrismaClient;
    await expect(sweepExpiredDeliveryAssignments(failingDb, { limit: 50, now: issued.expiresAt })).rejects.toThrow("synthetic expiry audit outage");
    expect((await db.deliveryAssignment.findUniqueOrThrow({ where: { id: issued.assignmentId } })).status).toBe("OFFERED");
    expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("ASSIGNED");
    expect(await db.deliveryTrackingEvent.count({ where: { assignmentId: issued.assignmentId, noteCode: "DRIVER_OFFER_EXPIRED" } })).toBe(0);
    await sweepExpiredDeliveryAssignments(db, { limit: 50, now: issued.expiresAt });
    expect((await db.deliveryAssignment.findUniqueOrThrow({ where: { id: issued.assignmentId } })).status).toBe("EXPIRED");
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_EXPIRED" } })).toBe(1);
  });

  it("sweeping a stale offer does not reset a newer assignment", async () => {
    const deliveryId = await job(), old = await offer(deliveryId, await driver());
    const replacementDriver = await driver(), replacement = await offer(deliveryId, replacementDriver, old.expiresAt);
    await sweepExpiredDeliveryAssignments(db, { limit: 50, now: old.expiresAt });
    expect(await db.delivery.findUniqueOrThrow({ where: { id: deliveryId }, select: { status: true, driverReference: true } })).toEqual({ status: "ASSIGNED", driverReference: replacementDriver });
    expect((await respond(replacement.assignmentId, replacement.responseToken, "ACCEPT", old.expiresAt)).status).toBe("ACCEPTED");
  });

  it("does not let an expired old offer reset a newer assignment", async () => {
    const deliveryId = await job();
    const old = await offer(deliveryId, await driver());
    const replacementDriver = await driver();
    const replacement = await offer(deliveryId, replacementDriver, old.expiresAt);
    expect((await respond(old.assignmentId, old.responseToken, "ACCEPT", old.expiresAt)).status).toBe("EXPIRED");
    expect(await db.delivery.findUniqueOrThrow({ where: { id: deliveryId }, select: { status: true, driverReference: true } })).toEqual({ status: "ASSIGNED", driverReference: replacementDriver });
    expect((await respond(replacement.assignmentId, replacement.responseToken, "ACCEPT", old.expiresAt)).status).toBe("ACCEPTED");
  });

  it("permits only one competing offer per delivery and one per driver", async () => {
    const deliveryId = await job(), first = await driver(), second = await driver();
    const race = await Promise.allSettled([offer(deliveryId, first), offer(deliveryId, second)]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.deliveryAssignment.count({ where: { deliveryId, status: "OFFERED" } })).toBe(1);
    const driverId = await driver();
    // Await both fixture jobs even if one fails so teardown cannot race an in-flight creation.
    const jobs = await Promise.allSettled([job(), job()]);
    if (jobs[0].status === "rejected") throw jobs[0].reason;
    if (jobs[1].status === "rejected") throw jobs[1].reason;
    const secondRace = await Promise.allSettled([offer(jobs[0].value, driverId), offer(jobs[1].value, driverId)]);
    expect(secondRace.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.deliveryAssignment.count({ where: { driverId, status: "OFFERED" } })).toBe(1);
  });

  it("prevents concurrent acceptance by competing drivers even if conflicting offers exist", async () => {
    const deliveryId = await job(), firstDriver = await driver(), secondDriver = await driver();
    const first = await offer(deliveryId, firstDriver);
    // Simulate a legacy/inconsistent row, not an offer created by the service.
    const token = randomBytes(24).toString("base64url");
    const second = await db.deliveryAssignment.create({ data: {
      deliveryId, driverId: secondDriver, status: "OFFERED", offeredAt: now, expiresAt: later(300000),
      responseTokenHash: createHash("sha256").update(token).digest("hex"), responseTokenExpiresAt: later(300000),
    } });
    const results = await Promise.allSettled([
      respond(first.assignmentId, first.responseToken, "ACCEPT"), respond(second.id, token, "ACCEPT"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.deliveryAssignment.count({ where: { deliveryId, status: "ACCEPTED" } })).toBe(1);
    expect(await db.auditEvent.count({ where: { entityId: { in: [first.assignmentId, second.id] }, action: "DELIVERY_ASSIGNMENT_ACCEPTED" } })).toBe(1);
  });

  it("does not accept incompatible simultaneous jobs for one driver", async () => {
    const fixtures = await Promise.allSettled([job(), job(), driver()]);
    if (fixtures[0].status === "rejected") throw fixtures[0].reason;
    if (fixtures[1].status === "rejected") throw fixtures[1].reason;
    if (fixtures[2].status === "rejected") throw fixtures[2].reason;
    const [deliveryA, deliveryB, driverId] = fixtures.map((item) => item.status === "fulfilled" ? item.value : "");
    const first = await offer(deliveryA, driverId);
    const token = randomBytes(24).toString("base64url");
    const second = await db.deliveryAssignment.create({ data: {
      deliveryId: deliveryB, driverId, status: "OFFERED", offeredAt: now, expiresAt: later(300000),
      responseTokenHash: createHash("sha256").update(token).digest("hex"), responseTokenExpiresAt: later(300000),
    } });
    await db.delivery.update({ where: { id: deliveryB }, data: { status: "ASSIGNED", driverReference: driverId } });
    await Promise.allSettled([respond(first.assignmentId, first.responseToken, "ACCEPT"), respond(second.id, token, "ACCEPT")]);
    expect(await db.deliveryAssignment.count({ where: { driverId, status: "ACCEPTED" } })).toBeLessThanOrEqual(1);
    expect(await db.auditEvent.count({ where: { entityId: { in: [first.assignmentId, second.id] }, action: "DELIVERY_ASSIGNMENT_ACCEPTED" } })).toBeLessThanOrEqual(1);
  });

  it("rejects acceptance after the service area is disabled", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await db.deliveryServiceArea.updateMany({ where: { driverId }, data: { isActive: false } });
    await expect(respond(issued.assignmentId, issued.responseToken, "ACCEPT")).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_ACCEPTED" } })).toBe(0);
  });

  it("idempotently handles concurrent same-token acceptance without duplicate audit or tracking", async () => {
    const deliveryId = await job(), driverId = await driver();
    const issued = await offer(deliveryId, driverId);
    const results = await Promise.all([respond(issued.assignmentId, issued.responseToken, "ACCEPT"), respond(issued.assignmentId, issued.responseToken, "ACCEPT")]);
    expect(results[0]).toEqual(results[1]);
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_ACCEPTED" } })).toBe(1);
    expect(await db.deliveryTrackingEvent.count({ where: { assignmentId: issued.assignmentId, noteCode: "DRIVER_ACCEPTED" } })).toBe(1);
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("BUSY");
  });

  it.each([
    ["suspended", { status: "SUSPENDED" as const }],
    ["verification revoked", { foodHandlingVerified: false }],
    ["food handling expired", { foodHandlingValidUntil: now }],
  ])("rejects acceptance when partner is %s after the offer", async (_label, change) => {
    const partner = await db.deliveryPartner.create({ data: {
      legalName: "Synthetic partner", phoneE164: `+254${randomBytes(6).toString("hex")}`,
      county: "Nairobi", locality: "Westlands", status: "APPROVED", foodHandlingVerified: true, foodHandlingValidUntil: later(86400000),
    } });
    partners.push(partner.id);
    await db.deliveryTenantPartner.create({ data: { tenantId, partnerId: partner.id, active: true, expiresAt: later(86400000) } });
    const deliveryId = await job(), driverId = await driver();
    await db.deliveryDriver.update({ where: { id: driverId }, data: { partnerId: partner.id } });
    const issued = await offer(deliveryId, driverId);
    await db.deliveryPartner.update({ where: { id: partner.id }, data: change });
    await expect(respond(issued.assignmentId, issued.responseToken, "ACCEPT")).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_ACCEPTED" } })).toBe(0);
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("AVAILABLE");
  });

  it("tracks pickup, transit and proof-backed completion exactly once and requires renewed availability", async () => {
    const deliveryId = await job(), driverId = await driver();
    const issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const common = { deliveryId, assignmentId: issued.assignmentId, ...actor() };
    await expect(transitionDelivery(db, { ...common, action: "COMPLETE", proofOfDeliveryRef: "proof/test-123", recipientAcknowledged: true })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    const pickup = await Promise.all([transitionDelivery(db, { ...common, action: "PICK_UP" }), transitionDelivery(db, { ...common, action: "PICK_UP" })]);
    expect(pickup.filter((r) => !r.replayed)).toHaveLength(1);
    await transitionDelivery(db, { ...common, action: "IN_TRANSIT" });
    const nonce = randomBytes(24).toString("base64url");
    const complete = { ...common, action: "COMPLETE" as const, proofOfDeliveryRef: mockProof(deliveryId, issued.assignmentId, buyerId, nonce), recipientAcknowledged: true as const };
    await expect(transitionDelivery(db, { ...complete, proofOfDeliveryRef: "proof/test-123" })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    await expect(transitionDelivery(db, { ...complete, proofOfDeliveryRef: mockProof(deliveryId, issued.assignmentId, "other-buyer") })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    await expect(transitionDelivery(db, { ...complete, proofOfDeliveryRef: `${complete.proofOfDeliveryRef}X` })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    await expect(transitionDelivery(db, { ...complete, staffSessionId: "invalid" })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    process.env.JATA_FOODS_ENV = "production";
    try { await expect(transitionDelivery(db, complete)).rejects.toBeInstanceOf(DeliveryTransitionRejectedError); }
    finally { process.env.JATA_FOODS_ENV = "test"; }
    const previousNodeEnv = process.env.NODE_ENV;
    try {
      Object.assign(process.env, { NODE_ENV: "production", JATA_FOODS_ENV: "staging" });
      await expect(transitionDelivery(db, complete)).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
      expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("IN_TRANSIT");
      expect(await db.deliveryTrackingEvent.count({ where: { assignmentId: issued.assignmentId, noteCode: "STAFF_COMPLETE" } })).toBe(0);
      expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_COMPLETE" } })).toBe(0);
      expect(await db.idempotencyRecord.count({ where: { scope: "delivery-proof-attestation", key: nonce } })).toBe(0);
    } finally { Object.assign(process.env, { NODE_ENV: previousNodeEnv, JATA_FOODS_ENV: "test" }); }
    expect((await transitionDelivery(db, complete)).status).toBe("DELIVERED");
    expect((await transitionDelivery(db, complete)).replayed).toBe(true);
    await expect(transitionDelivery(db, { ...complete, proofOfDeliveryRef: mockProof(deliveryId, issued.assignmentId, buyerId) })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    const secondDelivery = await job(), secondDriver = await driver(), second = await offer(secondDelivery, secondDriver);
    await respond(second.assignmentId, second.responseToken, "ACCEPT");
    const secondCommon = { deliveryId: secondDelivery, assignmentId: second.assignmentId, ...actor() };
    await transitionDelivery(db, { ...secondCommon, action: "PICK_UP" });
    await transitionDelivery(db, { ...secondCommon, action: "IN_TRANSIT" });
    await expect(transitionDelivery(db, { ...secondCommon, action: "COMPLETE", proofOfDeliveryRef: complete.proofOfDeliveryRef, recipientAcknowledged: true })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    await expect(transitionDelivery(db, { ...secondCommon, action: "COMPLETE", proofOfDeliveryRef: mockProof(secondDelivery, second.assignmentId, buyerId, nonce), recipientAcknowledged: true })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    expect((await db.delivery.findUniqueOrThrow({ where: { id: secondDelivery } })).status).toBe("IN_TRANSIT");
    const delivery = await db.delivery.findUniqueOrThrow({ where: { id: deliveryId }, include: { order: true } });
    expect(delivery.status).toBe("DELIVERED");
    expect(delivery.order.status).toBe("DELIVERED");
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("UNAVAILABLE");
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_COMPLETE" } })).toBe(1);
    expect(await db.deliveryTrackingEvent.count({ where: { assignmentId: issued.assignmentId, noteCode: "STAFF_COMPLETE", recipientAcknowledged: false } })).toBe(1);
  });

  it("rejects concurrently forged, cross-buyer and unauthorized proof requests without token leakage", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const common = { deliveryId, assignmentId: issued.assignmentId, ...actor() };
    await transitionDelivery(db, { ...common, action: "PICK_UP" });
    await transitionDelivery(db, { ...common, action: "IN_TRANSIT" });
    const token = mockProof(deliveryId, issued.assignmentId, buyerId);
    const valid = { ...common, action: "COMPLETE" as const, proofOfDeliveryRef: token, recipientAcknowledged: true as const };
    const results = await Promise.allSettled([
      transitionDelivery(db, valid),
      transitionDelivery(db, { ...valid, staffSessionId: "invalid" }),
      transitionDelivery(db, { ...valid, proofOfDeliveryRef: mockProof(deliveryId, issued.assignmentId, "other-buyer") }),
      transitionDelivery(db, { ...valid, proofOfDeliveryRef: `${token}X` }),
    ]);
    expect(results[0].status).toBe("fulfilled");
    for (const result of results.slice(1)) expect(result.status).toBe("rejected");
    const audit = await db.auditEvent.findMany({ where: { entityId: issued.assignmentId, action: "DELIVERY_COMPLETE" } });
    const tracking = await db.deliveryTrackingEvent.findMany({ where: { assignmentId: issued.assignmentId } });
    const stored = await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify({ audit, tracking, stored })).not.toContain(token);
    expect(JSON.stringify({ audit, tracking, stored })).not.toContain(issued.responseToken);
    expect(stored.status).toBe("DELIVERED");
  });

  it("serializes conflicting completion proofs and commits only one transition", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const common = { deliveryId, assignmentId: issued.assignmentId, ...actor() };
    await transitionDelivery(db, { ...common, action: "PICK_UP" });
    await transitionDelivery(db, { ...common, action: "IN_TRANSIT" });
    const results = await Promise.allSettled([
      transitionDelivery(db, { ...common, action: "COMPLETE", proofOfDeliveryRef: mockProof(deliveryId, issued.assignmentId, buyerId), recipientAcknowledged: true }),
      transitionDelivery(db, { ...common, action: "COMPLETE", proofOfDeliveryRef: mockProof(deliveryId, issued.assignmentId, buyerId), recipientAcknowledged: true }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_COMPLETE" } })).toBe(1);
    expect(await db.deliveryTrackingEvent.count({ where: { assignmentId: issued.assignmentId, noteCode: "STAFF_COMPLETE" } })).toBe(1);
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("UNAVAILABLE");
  });

  it("rolls back proof consumption, order, delivery and driver when completion audit fails", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const common = { deliveryId, assignmentId: issued.assignmentId, ...actor() };
    await transitionDelivery(db, { ...common, action: "PICK_UP" });
    await transitionDelivery(db, { ...common, action: "IN_TRANSIT" });
    const nonce = randomBytes(24).toString("base64url");
    const complete = { ...common, action: "COMPLETE" as const, proofOfDeliveryRef: mockProof(deliveryId, issued.assignmentId, buyerId, nonce), recipientAcknowledged: true as const };
    const failingDb = db.$extends({ query: { auditEvent: { async create({ args, query }) {
      if (args.data.entityId === issued.assignmentId && args.data.action === "DELIVERY_COMPLETE") throw new Error("synthetic completion audit outage");
      return query(args);
    } } } }) as unknown as PrismaClient;
    await expect(transitionDelivery(failingDb, complete)).rejects.toThrow("synthetic completion audit outage");
    const delivery = await db.delivery.findUniqueOrThrow({ where: { id: deliveryId }, include: { order: true } });
    expect(delivery.status).toBe("IN_TRANSIT"); expect(delivery.order.status).toBe("DISPATCHED");
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("BUSY");
    expect(await db.idempotencyRecord.count({ where: { scope: "delivery-proof-attestation", key: nonce } })).toBe(0);
    expect(await db.deliveryTrackingEvent.count({ where: { assignmentId: issued.assignmentId, noteCode: "STAFF_COMPLETE" } })).toBe(0);
    expect((await transitionDelivery(db, complete)).status).toBe("DELIVERED");
  });

  it("serializes transit and failure updates without releasing the driver", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const common = { deliveryId, assignmentId: issued.assignmentId, ...actor() };
    await transitionDelivery(db, { ...common, action: "PICK_UP" });
    const results = await Promise.allSettled([
      transitionDelivery(db, { ...common, action: "IN_TRANSIT" }),
      transitionDelivery(db, { ...common, action: "FAIL", reasonCode: "OTHER" }),
    ]);
    expect(results.some((item) => item.status === "fulfilled")).toBe(true);
    expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("FAILED");
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("BUSY");
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_FAIL" } })).toBe(1);
  });

  it("rolls back pickup and order changes if tracking persistence fails", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const failingDb = db.$extends({ query: { deliveryTrackingEvent: { async create({ args, query }) {
      if (args.data.assignmentId === issued.assignmentId && args.data.noteCode === "STAFF_PICK_UP") throw new Error("synthetic tracking outage");
      return query(args);
    } } } }) as unknown as PrismaClient;
    const common = { deliveryId, assignmentId: issued.assignmentId, ...actor() };
    await expect(transitionDelivery(failingDb, { ...common, action: "PICK_UP" })).rejects.toThrow("synthetic tracking outage");
    const delivery = await db.delivery.findUniqueOrThrow({ where: { id: deliveryId }, include: { order: true } });
    expect(delivery.status).toBe("ACCEPTED"); expect(delivery.order.status).toBe("READY_FOR_DISPATCH");
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("BUSY");
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_PICK_UP" } })).toBe(0);
    expect((await transitionDelivery(db, { ...common, action: "PICK_UP" })).replayed).toBe(false);
  });

  it("cancels an accepted assignment atomically and permits a different driver to be offered the job", async () => {
    const deliveryId = await job(), driverId = await driver();
    const issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const cancellation = { deliveryId, assignmentId: issued.assignmentId, ...actor(), action: "CANCEL" as const, reasonCode: "DRIVER_UNAVAILABLE" as const };
    const [a, b] = await Promise.all([transitionDelivery(db, cancellation), transitionDelivery(db, cancellation)]);
    expect([a, b].filter((r) => !r.replayed)).toHaveLength(1);
    await expect(transitionDelivery(db, { ...cancellation, reasonCode: "OTHER" })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("UNAVAILABLE");
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_CANCEL" } })).toBe(1);
    await expect(respond(issued.assignmentId, issued.responseToken, "ACCEPT")).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    await offer(deliveryId, await driver());
    expect((await transitionDelivery(db, cancellation)).replayed).toBe(true);
    expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("ASSIGNED");
  });

  it("keeps a failed post-pickup job in custody until staff-attested return", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const common = { deliveryId, assignmentId: issued.assignmentId, ...actor() };
    await transitionDelivery(db, { ...common, action: "PICK_UP" });
    const fail = { ...common, action: "FAIL" as const, reasonCode: "DAMAGED" as const };
    expect((await transitionDelivery(db, fail)).status).toBe("FAILED");
    expect((await transitionDelivery(db, fail)).replayed).toBe(true);
    await expect(transitionDelivery(db, { ...fail, reasonCode: "OTHER" })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("BUSY");
    await expect(offer(deliveryId, await driver())).rejects.toThrow();
    const returned = { ...common, action: "RETURN" as const, returnEvidenceRef: "returns/test-123", goodsReturnedConfirmed: true as const };
    const [a, b] = await Promise.all([transitionDelivery(db, returned), transitionDelivery(db, returned)]);
    expect([a, b].filter((item) => !item.replayed)).toHaveLength(1);
    await expect(transitionDelivery(db, { ...returned, returnEvidenceRef: "returns/other-123" })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    const delivery = await db.delivery.findUniqueOrThrow({ where: { id: deliveryId }, include: { order: true } });
    expect(delivery.status).toBe("RETURNED");
    // Returned goods need separate inventory and customer-service handling; no refund or restock is inferred.
    expect(delivery.order.status).toBe("DISPATCHED");
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("UNAVAILABLE");
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_RETURN" } })).toBe(1);
    expect(await db.deliveryTrackingEvent.count({ where: { assignmentId: issued.assignmentId, noteCode: "STAFF_RETURN" } })).toBe(1);
  });

  it("executes authorized sandbox offer and token replay through HTTP routes against PostgreSQL", async () => {
    const deliveryId = await job(), driverId = await driver();
    const current = new Date(), validUntil = new Date(current.getTime() + 86400000);
    const staffKey = { tenantId_staffId: { tenantId, staffId } }, driverKey = { tenantId_driverId: { tenantId, driverId } };
    // This HTTP route uses the real clock, unlike the fixed-clock integration services above.
    // Keep only these synthetic test grants live for its duration, then restore the fixture.
    const oldStaffGrant = await db.deliveryEvidenceMembership.findUniqueOrThrow({ where: staffKey });
    const oldDriverGrant = await db.deliveryTenantDriver.findUniqueOrThrow({ where: driverKey });
    await db.deliveryEvidenceMembership.update({ where: staffKey, data: { deliveryGrantExpiresAt: validUntil } });
    await db.deliveryTenantDriver.update({ where: driverKey, data: { expiresAt: validUntil } });
    await db.deliveryDriver.update({ where: { id: driverId }, data: { availabilityConfirmedAt: current, licenceValidUntil: validUntil, insuranceValidUntil: validUntil, foodHandlingValidUntil: validUntil } });
    const staffToken = randomBytes(32).toString("base64url");
    const liveSession = await db.staffSession.create({ data: { staffUserId: staffId, tokenHash: createHash("sha256").update(staffToken).digest("hex"), mfaVerifiedAt: current, expiresAt: validUntil } });
    const secret = "synthetic_proxy_secret_12345678901234567890", pepper = "synthetic_rate_pepper_12345678901234567890";
    const saved = { ...process.env };
    const ip = "192.0.2.25";
    const keyHash = createHmac("sha256", pepper).update(`delivery-sandbox-response:${ip}`).digest("hex");
    Object.assign(process.env, { JATA_FOODS_ENV: "test", ENABLE_DELIVERY_SANDBOX_API: "true", DELIVERY_PROVIDER: "mock", PUBLIC_BASE_URL: "https://example.invalid", TRUSTED_PROXY_IP_HMAC_SECRET: secret, AUTH_RATE_LIMIT_PEPPER: pepper });
    const request = (body: unknown, extra: Record<string, string> = {}) => new NextRequest("https://example.invalid/test", {
      method: "POST", headers: { origin: "https://example.invalid", "content-type": "application/json", "x-jata-delivery-tenant": tenantId, ...extra }, body: JSON.stringify(body),
    });
    try {
      const previousNodeEnv = process.env.NODE_ENV;
      try {
        Object.assign(process.env, { NODE_ENV: "production", JATA_FOODS_ENV: "staging" });
        expect((await offerRoute(request({ driverId }, { cookie: `jata_staff_session=${staffToken}` }), { params: Promise.resolve({ deliveryId }) })).status).toBe(404);
        expect(await db.deliveryAssignment.count({ where: { deliveryId } })).toBe(0);
      } finally { Object.assign(process.env, { NODE_ENV: previousNodeEnv, JATA_FOODS_ENV: "test" }); }
      expect((await offerRoute(request({ driverId }), { params: Promise.resolve({ deliveryId }) })).status).toBe(401);
      const search = (tenant: string) => new NextRequest("https://example.invalid/test", { method: "GET", headers: { cookie: `jata_staff_session=${staffToken}`, "x-jata-delivery-tenant": tenant } });
      expect((await driverSearchRoute(search("other-tenant"), { params: Promise.resolve({ deliveryId }) })).status).toBe(409);
      const searchResult = await driverSearchRoute(search(tenantId), { params: Promise.resolve({ deliveryId }) });
      expect(searchResult.status).toBe(200);
      expect((await searchResult.json()).drivers.some((item: { driverId: string }) => item.driverId === driverId)).toBe(true);
      expect((await offerRoute(request({ driverId }, { cookie: `jata_staff_session=${staffToken}`, "x-jata-delivery-tenant": "other-tenant" }), { params: Promise.resolve({ deliveryId }) })).status).toBe(409);
      const offerResponse = await offerRoute(request({ driverId }, { cookie: `jata_staff_session=${staffToken}` }), { params: Promise.resolve({ deliveryId }) });
      expect(offerResponse.status).toBe(201);
      const issued = await offerResponse.json() as { assignmentId: string; responseToken: string };
      const timestamp = String(Math.floor(Date.now() / 1000));
      const headers = { "x-jata-client-ip": ip, "x-jata-client-ip-timestamp": timestamp,
        "x-jata-client-ip-signature": createHmac("sha256", secret).update(`${timestamp}.${ip}`).digest("hex") };
      const context = { params: Promise.resolve({ assignmentId: issued.assignmentId }) };
      const body = { responseToken: issued.responseToken, decision: "ACCEPT" };
      try {
        Object.assign(process.env, { NODE_ENV: "production", JATA_FOODS_ENV: "staging" });
        expect((await responseRoute(request(body, headers), context)).status).toBe(404);
        expect((await db.deliveryAssignment.findUniqueOrThrow({ where: { id: issued.assignmentId } })).status).toBe("OFFERED");
        expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_ACCEPTED" } })).toBe(0);
        expect(await db.publicIntakeRateLimitBucket.count({ where: { keyHash } })).toBe(0);
      } finally { Object.assign(process.env, { NODE_ENV: previousNodeEnv, JATA_FOODS_ENV: "test" }); }
      expect((await responseRoute(request(body, headers), context)).status).toBe(200);
      expect((await responseRoute(request(body, headers), context)).status).toBe(200);
      expect((await responseRoute(request({ ...body, decision: "DECLINE" }, headers), context)).status).toBe(409);
      expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_ACCEPTED" } })).toBe(1);
      const pickup = { assignmentId: issued.assignmentId, action: "PICK_UP" };
      const routeContext = { params: Promise.resolve({ deliveryId }) };
      expect((await transitionRoute(request(pickup, { cookie: `jata_staff_session=${staffToken}`, "x-jata-delivery-tenant": "other-tenant" }), routeContext)).status).toBe(409);
      expect((await transitionRoute(request(pickup, { cookie: `jata_staff_session=${staffToken}` }), routeContext)).status).toBe(200);
      const audit = await db.auditEvent.findFirstOrThrow({ where: { entityId: issued.assignmentId, action: "DELIVERY_PICK_UP" } });
      expect(audit.metadata).toMatchObject({ tenantId, deliveryId, driverId });
    } finally {
      await db.publicIntakeRateLimitBucket.deleteMany({ where: { keyHash } });
      await db.staffSession.deleteMany({ where: { id: liveSession.id } });
      await db.deliveryEvidenceMembership.update({ where: staffKey, data: { deliveryGrantExpiresAt: oldStaffGrant.deliveryGrantExpiresAt } });
      await db.deliveryTenantDriver.update({ where: driverKey, data: { expiresAt: oldDriverGrant.expiresAt } });
      for (const name of ["JATA_FOODS_ENV", "ENABLE_DELIVERY_SANDBOX_API", "DELIVERY_PROVIDER", "PUBLIC_BASE_URL", "TRUSTED_PROXY_IP_HMAC_SECRET", "AUTH_RATE_LIMIT_PEPPER"]) {
        if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
      }
    }
  });

  it("reconfirms an eligible driver's availability exactly once after cancellation", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const input = { driverId, ...actor(), driverConfirmed: true as const, idempotencyKey: randomUUID() };
    await expect(confirmDeliveryAvailability(db, input)).rejects.toBeInstanceOf(DeliveryAvailabilityRejectedError);
    await transitionDelivery(db, { deliveryId, assignmentId: issued.assignmentId, ...actor(), action: "CANCEL", reasonCode: "OTHER" });
    const [a, b] = await Promise.all([confirmDeliveryAvailability(db, input), confirmDeliveryAvailability(db, input)]);
    expect([a, b].filter((r) => !r.replayed)).toHaveLength(1);
    expect(await db.auditEvent.count({ where: { entityId: driverId, action: "DELIVERY_AVAILABILITY_CONFIRMED" } })).toBe(1);
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("AVAILABLE");
    await db.deliveryDriver.update({ where: { id: driverId }, data: { status: "SUSPENDED", availabilityStatus: "UNAVAILABLE" } });
    await expect(confirmDeliveryAvailability(db, { ...input, idempotencyKey: randomUUID() })).rejects.toBeInstanceOf(DeliveryAvailabilityRejectedError);
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("UNAVAILABLE");
  });

  it("rolls back assignment, delivery, driver and tracking changes if the audit write fails", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const failingDb = db.$extends({ query: { auditEvent: { async create({ args, query }) {
      if (args.data.entityId === issued.assignmentId && args.data.action === "DELIVERY_CANCEL") throw new Error("synthetic audit outage");
      return query(args);
    } } } }) as unknown as PrismaClient;
    await expect(transitionDelivery(failingDb, { deliveryId, assignmentId: issued.assignmentId, ...actor(), action: "CANCEL", reasonCode: "OTHER" })).rejects.toThrow("synthetic audit outage");
    expect((await db.deliveryAssignment.findUniqueOrThrow({ where: { id: issued.assignmentId } })).status).toBe("ACCEPTED");
    expect((await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } })).status).toBe("ACCEPTED");
    expect((await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } })).availabilityStatus).toBe("BUSY");
    expect(await db.deliveryTrackingEvent.count({ where: { assignmentId: issued.assignmentId, noteCode: "STAFF_CANCEL" } })).toBe(0);
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_CANCEL" } })).toBe(0);
    expect((await transitionDelivery(db, { deliveryId, assignmentId: issued.assignmentId, ...actor(), action: "CANCEL", reasonCode: "OTHER" })).replayed).toBe(false);
  });

  it("serializes a competing acceptance and cancellation without a duplicate active assignment", async () => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    const cancellation = { deliveryId, assignmentId: issued.assignmentId, ...actor(), action: "CANCEL" as const, reasonCode: "OTHER" as const };
    const results = await Promise.allSettled([respond(issued.assignmentId, issued.responseToken, "ACCEPT"), transitionDelivery(db, cancellation)]);
    const assignment = await db.deliveryAssignment.findUniqueOrThrow({ where: { id: issued.assignmentId } });
    const delivery = await db.delivery.findUniqueOrThrow({ where: { id: deliveryId } });
    const driverState = await db.deliveryDriver.findUniqueOrThrow({ where: { id: driverId } });
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    expect(assignment.status).toBe("CANCELLED");
    expect(delivery.status).toBe("PENDING");
    expect(delivery.driverReference).toBeNull();
    expect(["AVAILABLE", "UNAVAILABLE"]).toContain(driverState.availabilityStatus);
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_CANCEL" } })).toBe(1);
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_ACCEPTED" } })).toBeLessThanOrEqual(1);
  });

  it("rejects unauthorized or post-pickup cancellation without side effects", async () => {
    const deliveryId = await job(), driverId = await driver();
    const issued = await offer(deliveryId, driverId);
    await respond(issued.assignmentId, issued.responseToken, "ACCEPT");
    const common = { deliveryId, assignmentId: issued.assignmentId, ...actor() };
    await expect(transitionDelivery(db, { ...common, staffSessionId: "invalid", action: "PICK_UP" })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    await transitionDelivery(db, { ...common, action: "PICK_UP" });
    await expect(transitionDelivery(db, { ...common, action: "CANCEL", reasonCode: "OTHER" })).rejects.toBeInstanceOf(DeliveryTransitionRejectedError);
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_CANCEL" } })).toBe(0);
  });

  it.each([
    ["suspension", { status: "SUSPENDED" as const }],
    ["capacity", { capacityKg: "1" }],
    ["cold chain", { coldChainCapable: false }],
    ["stale availability", { availabilityConfirmedAt: later(-600001) }],
    ["licence expiry", { licenceValidUntil: now }],
    ["insurance expiry", { insuranceValidUntil: now }],
    ["food handling expiry", { foodHandlingValidUntil: now }],
  ])("rejects acceptance if driver %s changes after offer", async (_label, change) => {
    const deliveryId = await job(), driverId = await driver(), issued = await offer(deliveryId, driverId);
    await db.deliveryDriver.update({ where: { id: driverId }, data: change });
    await expect(respond(issued.assignmentId, issued.responseToken, "ACCEPT")).rejects.toBeInstanceOf(DeliveryAssignmentResponseRejectedError);
    expect((await db.deliveryAssignment.findUniqueOrThrow({ where: { id: issued.assignmentId } })).status).toBe("OFFERED");
    expect(await db.auditEvent.count({ where: { entityId: issued.assignmentId, action: "DELIVERY_ASSIGNMENT_ACCEPTED" } })).toBe(0);
  });
});
