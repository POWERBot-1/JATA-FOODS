import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { hashSessionToken } from "./staff-sessions";
import { reviewSupplierProductProposal } from "./supplier-product-proposals";

const TEST_DATABASE_URL = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === TEST_DATABASE_URL;
const db = createDbClient();
const run = randomUUID().replaceAll("-", "");
const staffIds: string[] = [];
const sessionIds: string[] = [];
const supplierIds: string[] = [];
const principalIds: string[] = [];
const categoryIds: string[] = [];
const proposalIds: string[] = [];
const fixtureSkus: string[] = [];
const extraClients: Array<ReturnType<typeof createDbClient>> = [];
let verifiedDisposable = false;

type ActorOptions = {
  role?: "OWNER" | "PROCUREMENT";
  status?: "ACTIVE" | "SUSPENDED";
  revokedSession?: boolean;
  staleMfa?: boolean;
};

type Actor = {
  staffUserId: string;
  sessionId: string;
  token: string;
  authorization: { sessionToken: string; sessionId: string; staffUserId: string; staffVersion: number };
};

async function verifyDisposableDatabase() {
  const [identity] = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number }>>`
    SELECT current_database() AS name, current_user AS role,
      current_setting('data_directory') AS dir, inet_server_port() AS port`;
  const expectedDirectory = process.env.GITHUB_ACTIONS === "true"
    ? "/var/lib/postgresql/data"
    : `${process.cwd()}/node_modules/.lab/main`;
  if (!identity || identity.name !== "jata_foods_ci" || identity.role !== "ci" ||
      identity.dir !== expectedDirectory || identity.port !== 5432) {
    throw new Error("Refusing proposal concurrency tests outside the disposable PostgreSQL test database");
  }
}

function namedDatabase(applicationName: string) {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("application_name", applicationName);
  const client = createDbClient(url.toString());
  extraClients.push(client);
  return client;
}

async function createActor(options: ActorOptions = {}): Promise<Actor> {
  const current = new Date();
  const role = options.role ?? "OWNER";
  const staff = await db.staffUser.create({
    data: {
      email: `proposal-review-${run}-${randomUUID()}@example.invalid`,
      displayName: `Proposal Review ${role}`,
      role,
      status: options.status ?? "ACTIVE",
      mfaEnforced: true,
    },
    select: { id: true, commerceVersion: true },
  });
  staffIds.push(staff.id);
  const credentialTime = new Date(current.getTime() - 24 * 60 * 60 * 1000);
  await db.staffMfaCredential.create({
    data: {
      staffUserId: staff.id,
      encryptedSecret: "synthetic-proposal-review-mfa-secret",
      encryptionKeyVersion: "integration-v1",
      verifiedAt: credentialTime,
      enabledAt: credentialTime,
    },
  });
  const token = randomBytes(32).toString("base64url");
  const mfaVerifiedAt = options.staleMfa
    ? new Date(current.getTime() - 6 * 60 * 1000)
    : new Date(current.getTime() - 60 * 1000);
  const session = await db.staffSession.create({
    data: {
      staffUserId: staff.id,
      tokenHash: hashSessionToken(token),
      mfaVerifiedAt,
      expiresAt: new Date(current.getTime() + 60 * 60 * 1000),
      revokedAt: options.revokedSession ? current : null,
      lastSeenAt: current,
    },
    select: { id: true },
  });
  sessionIds.push(session.id);
  return {
    staffUserId: staff.id,
    sessionId: session.id,
    token,
    authorization: {
      sessionToken: token,
      sessionId: session.id,
      staffUserId: staff.id,
      staffVersion: staff.commerceVersion,
    },
  };
}

async function createPendingProposal(label: string) {
  const current = new Date();
  const supplier = await db.supplier.create({
    data: {
      legalName: `Synthetic Proposal Supplier ${run}-${label}`,
      supplierType: "INTEGRATION_ONLY",
      phoneE164: `+2547${randomBytes(4).toString("hex").replace(/[a-f]/g, "1").slice(0, 8)}`,
      county: "Nairobi",
      locality: "Nairobi",
      status: "APPROVED",
      foodSafetyVerified: true,
      foodSafetyEvidenceRef: "synthetic-integration-only",
      foodSafetyVerifiedAt: current,
      foodSafetyValidUntil: new Date(current.getTime() + 24 * 60 * 60 * 1000),
      approvedAt: current,
    },
    select: { id: true },
  });
  supplierIds.push(supplier.id);
  const principal = await db.commercePrincipal.create({
    data: { kind: "SUPPLIER", status: "ACTIVE" },
    select: { id: true },
  });
  principalIds.push(principal.id);
  const category = await db.productCategory.create({
    data: { name: `Synthetic Proposal Category ${run}-${label}`, slug: `synthetic-proposal-${run}-${label}` },
    select: { id: true },
  });
  categoryIds.push(category.id);
  const proposal = await db.supplierProductProposal.create({
    data: {
      supplierId: supplier.id,
      submittedByPrincipalId: principal.id,
      categoryId: category.id,
      name: `Synthetic proposal ${label}`,
      baseUnit: "kg",
      storageType: "CHILLED",
      proposedUnitPrice: "850.00",
      currency: "KES",
      minimumOrderQty: "1.000",
    },
    select: { id: true },
  });
  proposalIds.push(proposal.id);
  const sku = `TEST-${run.slice(0, 10).toUpperCase()}-${label.toUpperCase()}`;
  fixtureSkus.push(sku);
  return { proposalId: proposal.id, sku };
}

async function expectProposalUnchanged(proposalId: string, sku: string) {
  const proposal = await db.supplierProductProposal.findUniqueOrThrow({ where: { id: proposalId } });
  expect(proposal).toMatchObject({
    status: "PENDING_REVIEW",
    publishedProductId: null,
    reviewedByStaffUserId: null,
    reviewedAt: null,
  });
  expect(await db.product.findUnique({ where: { sku } })).toBeNull();
  expect(await db.supplierAuditEvent.count({
    where: { entityType: "SupplierProductProposal", entityId: proposalId },
  })).toBe(0);
}

async function waitForLockWait(applicationName: string, holderPid: number, finished: () => boolean) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const rows = await db.$queryRaw<Array<{ pid: number }>>`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ${applicationName}
        AND state = 'active' AND wait_event_type = 'Lock'
        AND ${holderPid}::integer = ANY(pg_blocking_pids(pid))`;
    if (rows.length === 1 && rows[0].pid !== holderPid) return;
    if (finished()) throw new Error("Proposal review finished before it waited on the locked authority row");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("Proposal review did not wait on the locked staff/session authority row");
}

describe.skipIf(!enabled)("PostgreSQL OWNER-only supplier proposal review", () => {
  beforeAll(async () => {
    await verifyDisposableDatabase();
    verifiedDisposable = true;
  });

  afterAll(async () => {
    if (verifiedDisposable) {
      if (proposalIds.length) {
        await db.supplierAuditEvent.deleteMany({ where: { entityType: "SupplierProductProposal", entityId: { in: proposalIds } } });
        await db.supplierProductProposal.deleteMany({ where: { id: { in: proposalIds } } });
      }
      if (fixtureSkus.length) {
        const products = await db.product.findMany({ where: { sku: { in: fixtureSkus } }, select: { id: true } });
        const productIds = products.map(product => product.id);
        if (productIds.length) {
          await db.productPrice.deleteMany({ where: { productId: { in: productIds } } });
          await db.product.deleteMany({ where: { id: { in: productIds } } });
        }
      }
      if (sessionIds.length) await db.staffSession.deleteMany({ where: { id: { in: sessionIds } } });
      if (staffIds.length) await db.staffMfaCredential.deleteMany({ where: { staffUserId: { in: staffIds } } });
      if (staffIds.length) await db.staffUser.deleteMany({ where: { id: { in: staffIds } } });
      if (principalIds.length) await db.supplierMembership.deleteMany({ where: { principalId: { in: principalIds } } });
      if (principalIds.length) await db.commerceSession.deleteMany({ where: { principalId: { in: principalIds } } });
      if (principalIds.length) await db.commercePrincipal.deleteMany({ where: { id: { in: principalIds } } });
      if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } });
      if (categoryIds.length) await db.productCategory.deleteMany({ where: { id: { in: categoryIds } } });
    }
    await Promise.all(extraClients.map(client => client.$disconnect()));
    await db.$disconnect();
  });

  it("allows a current active OWNER to approve and records the reviewer atomically", async () => {
    const actor = await createActor();
    const fixture = await createPendingProposal(randomUUID().slice(0, 8));

    const result = await reviewSupplierProductProposal(db, {
      proposalId: fixture.proposalId,
      authorization: actor.authorization,
      decision: "APPROVE",
      sku: fixture.sku,
      reviewNotes: "Approved by the current OWNER.",
    });

    expect(result.status).toBe("APPROVED");
    expect(result.productId).toBeTruthy();
    await expect(db.supplierProductProposal.findUniqueOrThrow({ where: { id: fixture.proposalId } }))
      .resolves.toMatchObject({
        status: "APPROVED",
        reviewedByStaffUserId: actor.staffUserId,
        publishedProductId: result.productId,
      });
    await expect(db.supplierAuditEvent.count({
      where: { entityType: "SupplierProductProposal", entityId: fixture.proposalId,
        action: "SUPPLIER_PRODUCT_PROPOSAL_APPROVED" },
    })).resolves.toBe(1);
    await expect(db.productPrice.findMany({ where: { productId: result.productId } }))
      .resolves.toHaveLength(1);
  });

  it.each([
    ["Procurement with supplier-review role only", { role: "PROCUREMENT" as const }],
    ["suspended staff account", { status: "SUSPENDED" as const }],
    ["revoked staff session", { revokedSession: true }],
    ["stale MFA proof", { staleMfa: true }],
  ])("does not change proposal state for %s", async (_label, options) => {
    const actor = await createActor(options);
    const fixture = await createPendingProposal(randomUUID().slice(0, 8));
    await expect(reviewSupplierProductProposal(db, {
      proposalId: fixture.proposalId,
      authorization: actor.authorization,
      decision: "APPROVE",
      sku: fixture.sku,
    })).rejects.toThrow();
    await expectProposalUnchanged(fixture.proposalId, fixture.sku);
  });

  it("rejects an actor ID that disagrees with the authoritative session identity without changing state", async () => {
    const actor = await createActor();
    const fixture = await createPendingProposal(randomUUID().slice(0, 8));
    await expect(reviewSupplierProductProposal(db, {
      proposalId: fixture.proposalId,
      authorization: { ...actor.authorization, staffUserId: randomUUID() },
      decision: "APPROVE",
      sku: fixture.sku,
    })).rejects.toThrow();
    await expectProposalUnchanged(fixture.proposalId, fixture.sku);
  });

  it.each([
    ["staff role demotion", "staff" as const],
    ["session revocation", "session" as const],
    ["MFA credential disablement", "credential" as const],
  ])("serializes proposal review against concurrent %s and leaves the proposal pending", async (_label, authorityRow) => {
    const actor = await createActor();
    const fixture = await createPendingProposal(randomUUID().slice(0, 8));
    const applicationName = `p52-proposal-${authorityRow}-${run.slice(0, 10)}`;
    const holderDb = namedDatabase(`${applicationName}-holder`);
    const reviewDb = namedDatabase(`${applicationName}-review`);
    let releaseHold = () => {};
    const held = new Promise<void>(resolve => { releaseHold = resolve; });
    let signalPid: (pid: number) => void = () => {};
    const lockReady = new Promise<number>(resolve => { signalPid = resolve; });
    let reviewFinished = false;
    let reviewOutcome: Promise<{ kind: "fulfilled"; value: unknown } | { kind: "rejected"; error: unknown }> | undefined;

    const holderTransaction = holderDb.$transaction(async tx => {
      if (authorityRow === "staff") {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "StaffUser" WHERE id = ${actor.staffUserId} FOR UPDATE`;
        if (rows.length !== 1) throw new Error("Could not lock synthetic staff actor");
      } else if (authorityRow === "session") {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "StaffSession" WHERE id = ${actor.sessionId} FOR UPDATE`;
        if (rows.length !== 1) throw new Error("Could not lock synthetic staff session");
      } else {
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "StaffMfaCredential" WHERE "staffUserId" = ${actor.staffUserId} FOR UPDATE`;
        if (rows.length !== 1) throw new Error("Could not lock synthetic MFA credential");
      }
      const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::integer AS pid`;
      if (!backend) throw new Error("Could not identify authority lock holder");
      signalPid(backend.pid);
      await held;
      if (authorityRow === "staff") {
        await tx.staffUser.update({ where: { id: actor.staffUserId }, data: { role: "PROCUREMENT", commerceVersion: { increment: 1 } } });
      } else if (authorityRow === "session") {
        await tx.staffSession.update({ where: { id: actor.sessionId }, data: { revokedAt: new Date() } });
      } else {
        await tx.staffMfaCredential.update({ where: { staffUserId: actor.staffUserId }, data: { enabledAt: null } });
      }
    }, { timeout: 12_000 });

    try {
      const holderPid = await Promise.race([
        lockReady,
        holderTransaction.then(() => { throw new Error("Authority lock holder ended before it acquired the row"); }),
      ]);
      reviewOutcome = reviewSupplierProductProposal(reviewDb, {
        proposalId: fixture.proposalId,
        authorization: actor.authorization,
        decision: "APPROVE",
        sku: fixture.sku,
      }).then(
        value => ({ kind: "fulfilled" as const, value }),
        error => ({ kind: "rejected" as const, error }),
      ).finally(() => { reviewFinished = true; });
      await waitForLockWait(`${applicationName}-review`, holderPid, () => reviewFinished);
    } finally {
      releaseHold();
    }

    await holderTransaction;
    const outcome = await reviewOutcome;
    expect(outcome?.kind).toBe("rejected");
    await expectProposalUnchanged(fixture.proposalId, fixture.sku);
    if (authorityRow === "staff") {
      expect((await db.staffUser.findUniqueOrThrow({ where: { id: actor.staffUserId } })).role).toBe("PROCUREMENT");
    } else if (authorityRow === "session") {
      expect((await db.staffSession.findUniqueOrThrow({ where: { id: actor.sessionId } })).revokedAt).not.toBeNull();
    } else {
      expect((await db.staffMfaCredential.findUniqueOrThrow({ where: { staffUserId: actor.staffUserId } })).enabledAt).toBeNull();
    }
  }, 20_000);
});
