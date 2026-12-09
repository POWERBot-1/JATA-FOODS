import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { hashCommerceSessionToken } from "./commerce-session-crypto";
import type { ResolvedSupplierSession } from "./supplier-commerce-sessions";
import { listSupplierQuoteRequests, SupplierQuoteRequestDiscoveryRejectedError } from "./supplier-quote-request-discovery";

const TEST_DATABASE_URL = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === TEST_DATABASE_URL;
const db = createDbClient();
const run = randomUUID().replaceAll("-", "");
const supplierIds: string[] = [];
const principalIds: string[] = [];
const sessionIds: string[] = [];
const membershipIds: string[] = [];
const extraClients: Array<ReturnType<typeof createDbClient>> = [];
let verifiedDisposable = false;
let resolvedSession: ResolvedSupplierSession;
let membershipId = "";

async function verifyDisposableDatabase() {
  const [identity] = await db.$queryRaw<Array<{ name: string; role: string; dir: string; port: number }>>`
    SELECT current_database() AS name, current_user AS role,
      current_setting('data_directory') AS dir, inet_server_port() AS port`;
  const expectedDirectory = process.env.GITHUB_ACTIONS === "true"
    ? "/var/lib/postgresql/data"
    : `${process.cwd()}/node_modules/.lab/main`;
  if (!identity || identity.name !== "jata_foods_ci" || identity.role !== "ci" ||
      identity.dir !== expectedDirectory || identity.port !== 5432) {
    throw new Error("Refusing supplier membership concurrency tests outside disposable PostgreSQL");
  }
}

function namedDatabase(applicationName: string) {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("application_name", applicationName);
  const client = createDbClient(url.toString());
  extraClients.push(client);
  return client;
}

async function waitForLockWait(applicationName: string, holderPid: number, finished: () => boolean) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const rows = await db.$queryRaw<Array<{ pid: number }>>`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ${applicationName}
        AND state = 'active' AND wait_event_type = 'Lock'
        AND ${holderPid}::integer = ANY(pg_blocking_pids(pid))`;
    if (rows.length === 1 && rows[0].pid !== holderPid) return;
    if (finished()) throw new Error("Supplier discovery finished before it waited on the membership lock");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("Supplier discovery did not wait on the revoking membership transaction");
}

describe.skipIf(!enabled)("PostgreSQL supplier quote discovery and membership revocation", () => {
  beforeAll(async () => {
    await verifyDisposableDatabase();
    verifiedDisposable = true;
    const now = new Date();
    const supplier = await db.supplier.create({
      data: {
        legalName: `Synthetic Discovery Supplier ${run}`,
        supplierType: "INTEGRATION_ONLY",
        phoneE164: `+2547${randomBytes(4).toString("hex").replace(/[a-f]/g, "1").slice(0, 8)}`,
        county: "Nairobi",
        locality: "Nairobi",
        status: "APPROVED",
        foodSafetyVerified: true,
        foodSafetyEvidenceRef: "synthetic-integration-only",
        foodSafetyVerifiedAt: now,
        foodSafetyValidUntil: new Date(now.getTime() + 24 * 60 * 60 * 1000),
        approvedAt: now,
      },
      select: { id: true },
    });
    supplierIds.push(supplier.id);
    const principal = await db.commercePrincipal.create({
      data: { kind: "SUPPLIER", status: "ACTIVE" },
      select: { id: true },
    });
    principalIds.push(principal.id);
    const token = randomBytes(32).toString("base64url");
    const commerceSession = await db.commerceSession.create({
      data: {
        principalId: principal.id,
        tokenHash: hashCommerceSessionToken(token),
        assurance: "MFA_VERIFIED",
        authenticatedAt: new Date(now.getTime() - 60_000),
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      },
      select: { id: true, expiresAt: true, assurance: true },
    });
    sessionIds.push(commerceSession.id);
    const membership = await db.supplierMembership.create({
      data: {
        supplierId: supplier.id,
        principalId: principal.id,
        status: "ACTIVE",
        role: "SUPPLIER_ADMIN",
        capabilities: ["OFFER_READ"],
        approvedAt: now,
        approvalRef: `integration-owner-approval-${run}`,
      },
      select: { id: true, role: true, capabilities: true },
    });
    membershipIds.push(membership.id);
    membershipId = membership.id;
    resolvedSession = {
      id: commerceSession.id,
      principalId: principal.id,
      supplierId: supplier.id,
      expiresAt: commerceSession.expiresAt,
      assurance: commerceSession.assurance,
      membership: {
        membershipId: membership.id,
        role: membership.role,
        capabilities: membership.capabilities,
      },
    };
  });

  afterAll(async () => {
    if (verifiedDisposable) {
      if (membershipIds.length) await db.supplierMembership.deleteMany({ where: { id: { in: membershipIds } } });
      if (sessionIds.length) await db.commerceSession.deleteMany({ where: { id: { in: sessionIds } } });
      if (principalIds.length) await db.commercePrincipal.deleteMany({ where: { id: { in: principalIds } } });
      if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } });
    }
    await Promise.all(extraClients.map(client => client.$disconnect()));
    await db.$disconnect();
  });

  it("does not disclose quote requests when revocation wins the Repeatable Read membership-lock race", async () => {
    const applicationName = `p52-discovery-${run.slice(0, 12)}`;
    const holderDb = namedDatabase(`${applicationName}-revoke`);
    const discoveryDb = namedDatabase(`${applicationName}-read`);
    let releaseHold = () => {};
    const held = new Promise<void>(resolve => { releaseHold = resolve; });
    let signalPid: (pid: number) => void = () => {};
    const lockReady = new Promise<number>(resolve => { signalPid = resolve; });
    let discoveryFinished = false;
    let discoveryOutcome: Promise<{ kind: "fulfilled"; value: unknown } | { kind: "rejected"; error: unknown }> | undefined;

    const revocation = holderDb.$transaction(async tx => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "SupplierMembership" WHERE id = ${membershipId} FOR UPDATE`;
      if (rows.length !== 1) throw new Error("Could not lock synthetic supplier membership");
      const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::integer AS pid`;
      if (!backend) throw new Error("Could not identify membership lock holder");
      signalPid(backend.pid);
      await held;
      await tx.supplierMembership.update({
        where: { id: membershipId },
        data: { status: "SUSPENDED", revokedAt: new Date(), version: { increment: 1 } },
      });
    }, { timeout: 12_000 });

    try {
      const holderPid = await Promise.race([
        lockReady,
        revocation.then(() => { throw new Error("Membership revocation ended before it acquired the row"); }),
      ]);
      discoveryOutcome = listSupplierQuoteRequests(discoveryDb, resolvedSession).then(
        value => ({ kind: "fulfilled" as const, value }),
        error => ({ kind: "rejected" as const, error }),
      ).finally(() => { discoveryFinished = true; });
      await waitForLockWait(`${applicationName}-read`, holderPid, () => discoveryFinished);
    } finally {
      releaseHold();
    }

    await revocation;
    const outcome = await discoveryOutcome;
    expect(outcome?.kind).toBe("rejected");
    expect((await db.supplierMembership.findUniqueOrThrow({ where: { id: membershipId } })).status).toBe("SUSPENDED");

    await expect(listSupplierQuoteRequests(db, resolvedSession)).rejects.toBeInstanceOf(SupplierQuoteRequestDiscoveryRejectedError);
  }, 20_000);
});
