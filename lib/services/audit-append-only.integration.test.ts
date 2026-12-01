import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createDbClient, db as applicationDb } from "../db";

// Deliberately never clean up these synthetic records: the database is destroyed by CI.
// The fixture installer separately refuses any database other than the exact CI service.
const enabled = process.env.JATA_AUDIT_GUARD_INTEGRATION === "1" &&
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.DATABASE_URL === "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const db = createDbClient();
const tag = randomUUID();

describe.skipIf(!enabled)("review-only audit guard on disposable PostgreSQL", () => {
  afterAll(async () => { await db.$disconnect(); await applicationDb.$disconnect(); });

  it("rejects ORM, raw SQL, nested mutations and truncation without deleting the audit", async () => {
    const staff = await db.staffUser.create({ data: { email: `audit-${tag}@example.invalid`, displayName: "Synthetic", role: "OPERATIONS", status: "ACTIVE" } });
    const event = await db.auditEvent.create({ data: { actorId: staff.id, action: "DELIVERY_GUARD_TEST", entityType: "Delivery", entityId: tag } });
    await expect(db.auditEvent.update({ where: { id: event.id }, data: { action: "FORGED" } })).rejects.toThrow();
    await expect(db.auditEvent.delete({ where: { id: event.id } })).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE "AuditEvent" SET action = 'FORGED' WHERE id = ${event.id}`).rejects.toThrow();
    await expect(db.$executeRaw`TRUNCATE TABLE "AuditEvent"`).rejects.toThrow();
    await expect(db.staffUser.update({ where: { id: staff.id }, data: { auditEvents: { updateMany: { where: { id: event.id }, data: { action: "FORGED" } } } } })).rejects.toThrow();
    expect((await db.auditEvent.findUniqueOrThrow({ where: { id: event.id } })).action).toBe("DELIVERY_GUARD_TEST");
  });

  it("rolls back other transaction writes when tampering is attempted", async () => {
    const original = await db.auditEvent.create({ data: { action: "DELIVERY_ORIGINAL", entityType: "Delivery", entityId: tag } });
    await expect(db.$transaction(async (tx) => {
      await tx.auditEvent.create({ data: { action: "DELIVERY_ROLLED_BACK", entityType: "Delivery", entityId: tag } });
      await tx.auditEvent.delete({ where: { id: original.id } });
    })).rejects.toThrow();
    expect(await db.auditEvent.count({ where: { entityId: tag, action: "DELIVERY_ROLLED_BACK" } })).toBe(0);
    expect(await db.auditEvent.count({ where: { id: original.id } })).toBe(1);
  });

  it("allows concurrent appends without losing audit records", async () => {
    const ids = Array.from({ length: 8 }, () => randomUUID());
    await Promise.all(ids.map((id) => db.auditEvent.create({ data: { action: "DELIVERY_CONCURRENT", entityType: "Delivery", entityId: id } })));
    expect(await db.auditEvent.count({ where: { entityId: { in: ids }, action: "DELIVERY_CONCURRENT" } })).toBe(ids.length);
  });
});
