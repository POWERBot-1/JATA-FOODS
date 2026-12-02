import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createDbClient, db as applicationDb } from "../db";

const expected = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_PROCUREMENT_REVIEW_GUARD_INTEGRATION === "1" &&
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.JATA_FOODS_INTEGRATION === "1" &&
  process.env.DATABASE_URL === expected;
const db = createDbClient();
const id = randomUUID();
const decisionNumber = `PRD-GUARD-${randomUUID()}`;

describe.skipIf(!enabled)("procurement review decision append-only guard on disposable PostgreSQL", () => {
  afterAll(async () => { await db.$disconnect(); await applicationDb.$disconnect(); });

  it("rejects UPDATE, DELETE and TRUNCATE while preserving the decision row", async () => {
    // Bypass foreign keys only for this synthetic fixture row. Restore normal trigger
    // execution before any mutation assertion; all work is isolated to disposable CI.
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET session_replication_role = replica");
      await tx.$executeRaw`INSERT INTO "ProcurementReviewDecision"
        ("id", "decisionNumber", "selectionId", "requestId", "offerId",
         "reviewerStaffUserId", "decision", "reasonCode", "snapshotHash",
         "policyVersion", "reviewerSessionId", "mfaVerifiedAt", "decidedAt", "createdAt")
        VALUES (${id}, ${decisionNumber}, 'guard-selection', 'guard-request', 'guard-offer',
          'guard-reviewer', 'APPROVED', 'CI_GUARD_TEST', ${"a".repeat(64)},
          'ci-guard-test', 'guard-session', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`;
      await tx.$executeRawUnsafe("SET session_replication_role = origin");
    });

    await expect(db.$transaction((tx) => tx.$executeRaw`
      UPDATE "ProcurementReviewDecision" SET "reasonCode" = 'FORGED' WHERE "id" = ${id}
    `)).rejects.toThrow(/append-only/i);

    await expect(db.$transaction((tx) => tx.$executeRaw`
      DELETE FROM "ProcurementReviewDecision" WHERE "id" = ${id}
    `)).rejects.toThrow(/append-only/i);

    await expect(db.$transaction((tx) => tx.$executeRawUnsafe(
      'TRUNCATE TABLE "ProcurementReviewDecision"'
    ))).rejects.toThrow(/append-only/i);

    const rows = await db.$queryRaw<Array<{ reasonCode: string }>>`
      SELECT "reasonCode" FROM "ProcurementReviewDecision" WHERE "id" = ${id}
    `;
    expect(rows).toEqual([{ reasonCode: "CI_GUARD_TEST" }]);
  });
});
