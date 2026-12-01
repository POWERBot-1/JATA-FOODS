import { createHash, randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { normalizeWhatsAppE164 } from "../integrations/whatsapp/cloud-api";
import { assertBuyerAuthorizationFresh, lockCustomerSession } from "./buyer-authorization-transaction";

const LINK_TTL_MS = 10 * 60 * 1000;
const LINK_COOLDOWN_MS = 60 * 1000;

export class CustomerWhatsAppLinkError extends Error {
  constructor(readonly code: "COOLDOWN" | "DISABLED") {
    super("WhatsApp link is unavailable");
    this.name = "CustomerWhatsAppLinkError";
  }
}

/** Shared by issue, unlink and verified inbound completion; always lock the principal first. */
export async function lockCustomerWhatsAppLinks(tx: Prisma.TransactionClient, principalId: string): Promise<void> {
  const key = `customer-whatsapp-link.v1:${principalId}`;
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0)) IS NULL`);
}

/** Issues a bearer only to a currently valid, locked customer session. */
export async function createCustomerWhatsAppLink(
  db: PrismaClient,
  token: string,
  rawPhone: string,
): Promise<{ message: string; expiresAt: Date }> {
  if (process.env.CUSTOMER_WHATSAPP_LINKING_ENABLED !== "true") throw new CustomerWhatsAppLinkError("DISABLED");
  const phoneE164 = normalizeWhatsAppE164(rawPhone);
  return db.$transaction(async (tx) => {
    const actor = await lockCustomerSession(tx, token);
    await lockCustomerWhatsAppLinks(tx, actor.principal.id);
    const now = await assertBuyerAuthorizationFresh(tx, actor);
    // Do not reveal whether a number belongs to another principal at issuance;
    // verified inbound completion enforces unique ownership without transfer.
    const latest = await tx.commerceWhatsAppLinkChallenge.findFirst({ where: { principalId: actor.principal.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { createdAt: true } });
    if (latest && now.getTime() - latest.createdAt.getTime() < LINK_COOLDOWN_MS) throw new CustomerWhatsAppLinkError("COOLDOWN");
    const expiresAt = new Date(Math.min(now.getTime() + LINK_TTL_MS, actor.session.expiresAt.getTime()));
    if (expiresAt <= now) throw new CustomerWhatsAppLinkError("COOLDOWN");
    const challengeToken = randomBytes(24).toString("base64url");
    const tokenHash = createHash("sha256").update(challengeToken, "utf8").digest("hex");
    await tx.commerceWhatsAppLinkChallenge.updateMany({ where: { principalId: actor.principal.id, consumedAt: null }, data: { consumedAt: now } });
    const challenge = await tx.commerceWhatsAppLinkChallenge.create({ data: { principalId: actor.principal.id,
      sessionId: actor.session.id, tokenHash, phoneE164, expiresAt, createdAt: now }, select: { id: true } });
    await tx.auditEvent.create({ data: { action: "CUSTOMER_WHATSAPP_LINK_REQUESTED", entityType: "CommerceWhatsAppLinkChallenge",
      entityId: challenge.id, metadata: { principalId: actor.principal.id } } });
    const finalNow = await assertBuyerAuthorizationFresh(tx, actor);
    if (expiresAt <= finalNow) throw new CustomerWhatsAppLinkError("COOLDOWN");
    return { message: `LINK ${challengeToken}`, expiresAt };
  }, { maxWait: 5000, timeout: 20_000 });
}

/** Revocation and outstanding-challenge invalidation serialize with inbound completion. */
export async function unlinkCustomerWhatsApp(db: PrismaClient, token: string): Promise<number> {
  return db.$transaction(async (tx) => {
    const actor = await lockCustomerSession(tx, token);
    await lockCustomerWhatsAppLinks(tx, actor.principal.id);
    const now = await assertBuyerAuthorizationFresh(tx, actor);
    const challenges = await tx.commerceWhatsAppLinkChallenge.updateMany({ where: { principalId: actor.principal.id, consumedAt: null },
      data: { consumedAt: now } });
    const identities = await tx.commerceWhatsAppIdentity.updateMany({ where: { principalId: actor.principal.id, revokedAt: null },
      data: { revokedAt: now } });
    await tx.auditEvent.create({ data: { action: "CUSTOMER_WHATSAPP_IDENTITY_UNLINKED", entityType: "CommercePrincipal",
      entityId: actor.principal.id, metadata: { revokedCount: identities.count, invalidatedChallengeCount: challenges.count } } });
    await assertBuyerAuthorizationFresh(tx, actor);
    return identities.count;
  }, { maxWait: 5000, timeout: 20_000 });
}
