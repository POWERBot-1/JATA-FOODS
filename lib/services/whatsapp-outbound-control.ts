import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { isVerifiedWhatsAppOwner, lockWhatsAppOwnerRows, type WhatsAppOwnerSession } from "./whatsapp-owner-authorization";

// This is deliberately one control for the one approved channel, not a tenant model.
// Missing, damaged, or unreadable state is PAUSED. It never changes environment switches.
export const WHATSAPP_CONTROL_SCOPE = "whatsapp.outbound.control.v1";
export const WHATSAPP_CONTROL_KEY = "jata-foods-approved-channel";
const RECORD_VERSION = "jata-whatsapp-control-v1";
const LOCK_KEY = "WHATSAPP_OUTBOUND_CONTROL_V1";
const where = { scope_key: { scope: WHATSAPP_CONTROL_SCOPE, key: WHATSAPP_CONTROL_KEY } };
export type WhatsAppControlState = "PAUSED" | "ACTIVE";
export type WhatsAppControlReason = "INCIDENT" | "MAINTENANCE" | "CONTROLLED_ACTIVATION" | "OTHER";

/**
 * Serializes a healthy send transaction with pause. If the transaction expires
 * or its connection is lost, PostgreSQL releases this lock even if an already
 * started provider request is still unresolved; pause cannot retract that call.
 */
export async function lockWhatsAppOutboundForSend(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${LOCK_KEY}, 0)) IS NULL`);
}

async function lockWhatsAppOutboundForChange(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK_KEY}, 0)) IS NULL`);
}

export async function readWhatsAppOutboundControl(tx: Prisma.TransactionClient): Promise<WhatsAppControlState> {
  const record = await tx.idempotencyRecord.findUnique({ where, select: { requestHash: true, response: true, expiresAt: true } });
  const response = record?.response;
  if (!record || record.requestHash !== RECORD_VERSION || record.expiresAt !== null || !response ||
      typeof response !== "object" || Array.isArray(response) || response.state !== "ACTIVE") return "PAUSED";
  return "ACTIVE";
}

export class WhatsAppControlError extends Error {
  constructor() { super("WhatsApp outbound control unavailable"); this.name = "WhatsAppControlError"; }
}

/**
 * An owner explicitly changes only the database send gate; it cannot enable the
 * provider, worker, payments, dispatch, Meta configuration or the environment.
 * Inbound webhook/STOP ingestion and the worker are intentionally not paused.
 */
export async function setWhatsAppOutboundControl(
  db: PrismaClient,
  owner: WhatsAppOwnerSession,
  input: { state: WhatsAppControlState; reason: WhatsAppControlReason },
  clock: () => Date = () => new Date(),
): Promise<{ state: WhatsAppControlState; changed: boolean }> {
  if ((input.state !== "ACTIVE" && input.state !== "PAUSED") ||
      !["INCIDENT", "MAINTENANCE", "CONTROLLED_ACTIVATION", "OTHER"].includes(input.reason)) throw new WhatsAppControlError();
  return db.$transaction(async (tx) => {
    await lockWhatsAppOwnerRows(tx, owner);
    if (!await isVerifiedWhatsAppOwner(tx, owner, clock())) throw new WhatsAppControlError();
    await lockWhatsAppOutboundForChange(tx);
    const authorizedAt = clock();
    if (!await isVerifiedWhatsAppOwner(tx, owner, authorizedAt)) throw new WhatsAppControlError();
    const previous = await readWhatsAppOutboundControl(tx);
    await tx.idempotencyRecord.upsert({
      where,
      create: { scope: WHATSAPP_CONTROL_SCOPE, key: WHATSAPP_CONTROL_KEY, requestHash: RECORD_VERSION, response: { state: input.state } },
      update: { requestHash: RECORD_VERSION, response: { state: input.state }, expiresAt: null },
    });
    await tx.auditEvent.create({ data: {
      actorId: owner.actorStaffUserId, action: "WHATSAPP_OUTBOUND_CONTROL_CHANGED", entityType: "WhatsAppChannel",
      entityId: WHATSAPP_CONTROL_KEY, metadata: { previous, state: input.state, reason: input.reason }, createdAt: authorizedAt,
    } });
    // A write or audit can itself wait on a database lock. Expiry rolls both
    // changes back rather than leaving an unauthorized control transition.
    if (!await isVerifiedWhatsAppOwner(tx, owner, clock())) throw new WhatsAppControlError();
    return { state: input.state, changed: previous !== input.state };
  }, { maxWait: 5000, timeout: 25_000 });
}

/** Only the verified owner can read this control through the API. */
export async function getWhatsAppOutboundControl(db: PrismaClient, owner: WhatsAppOwnerSession, clock: () => Date = () => new Date()) {
  return db.$transaction(async (tx) => {
    await lockWhatsAppOwnerRows(tx, owner);
    if (!await isVerifiedWhatsAppOwner(tx, owner, clock())) throw new WhatsAppControlError();
    const state = await readWhatsAppOutboundControl(tx);
    if (!await isVerifiedWhatsAppOwner(tx, owner, clock())) throw new WhatsAppControlError();
    return { state };
  });
}
