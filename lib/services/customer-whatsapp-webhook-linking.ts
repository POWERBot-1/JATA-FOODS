import { Prisma } from "@/generated/prisma/client";
import type { NormalizedWhatsAppInbound } from "../integrations/whatsapp/normalize-webhook";
import { whatsappLinkToken, whatsappLinkTokenHash } from "../integrations/whatsapp/redact-link-credentials";
import { lockCustomerWhatsAppLinks } from "./customer-whatsapp-linking";

type Candidate = { event: NormalizedWhatsAppInbound; tokenHash: string };
type Hint = { id: string; tokenHash: string; principalId: string; sessionId: string; phoneE164: string };
type Session = { id: string; principalId: string; authenticatedAt: Date; expiresAt: Date; revokedAt: Date | null; rotatedAt: Date | null };
type Principal = { id: string; kind: string; status: string; revokedAt: Date | null; suspendedAt: Date | null };
export type PreparedWhatsAppLinks = { candidates: Candidate[]; hints: Map<string, Hint>; sessions: Map<string, Session>;
  principals: Map<string, Principal>; addresses: string[] };

function identity(event: NormalizedWhatsAppInbound): string {
  return JSON.stringify([event.providerMessageId, event.fromE164, event.kind, event.text, event.interactiveId,
    event.timestamp.getTime(), event.requestsOptOut]);
}

/** Pair the original command with the redacted, durable representation. */
export function prepareWhatsAppLinkCandidates(
  raw: NormalizedWhatsAppInbound[],
  safe: NormalizedWhatsAppInbound[],
  redactText: (value: string | null) => string | null,
): Candidate[] {
  const safeByIdentity = new Map(safe.map((event) => [identity(event), event]));
  const candidates: Candidate[] = [];
  for (const event of raw) {
    const token = event.kind === "text" ? whatsappLinkToken(event.text) : null;
    if (!token) continue;
    const projected = { ...event, text: redactText(event.text), interactiveId: redactText(event.interactiveId) };
    const persisted = safeByIdentity.get(identity(projected));
    if (persisted) candidates.push({ event: persisted, tokenHash: whatsappLinkTokenHash(token) });
  }
  return candidates;
}

export async function customerWhatsAppDatabaseNow(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
  if (!row || !(row.now instanceof Date) || !Number.isFinite(row.now.getTime())) throw new Error("Link authorization clock unavailable");
  return row.now;
}

/**
 * Acquire session rows, principal rows and principal advisory locks in stable
 * order. Callers next acquire all sender/STOP address locks in sorted order.
 */
export async function lockWhatsAppLinkAuthorities(
  tx: Prisma.TransactionClient,
  candidates: Candidate[],
): Promise<PreparedWhatsAppLinks> {
  const empty: PreparedWhatsAppLinks = { candidates: [], hints: new Map(), sessions: new Map(), principals: new Map(), addresses: [] };
  if (process.env.CUSTOMER_WHATSAPP_LINKING_ENABLED !== "true" || candidates.length === 0) return empty;
  const now = await customerWhatsAppDatabaseNow(tx);
  const rows = await tx.commerceWhatsAppLinkChallenge.findMany({ where: { tokenHash: { in: [...new Set(candidates.map((c) => c.tokenHash))] },
    consumedAt: null, expiresAt: { gt: now }, attempts: { lt: 5 } },
    select: { id: true, tokenHash: true, principalId: true, sessionId: true, phoneE164: true } });
  const hints = new Map(rows.map((row) => [row.tokenHash, row]));
  const sessions = new Map<string, Session>(); const principals = new Map<string, Principal>();
  for (const id of [...new Set(rows.map((row) => row.sessionId))].sort()) {
    const [session] = await tx.$queryRaw<Session[]>`
      SELECT id, "principalId", "authenticatedAt", "expiresAt", "revokedAt", "rotatedAt"
      FROM "CommerceSession" WHERE id = ${id} FOR SHARE`;
    if (session) sessions.set(id, session);
  }
  for (const id of [...new Set(rows.map((row) => row.principalId))].sort()) {
    const [principal] = await tx.$queryRaw<Principal[]>`
      SELECT id, kind::text AS kind, status::text AS status, "revokedAt", "suspendedAt"
      FROM "CommercePrincipal" WHERE id = ${id} FOR SHARE`;
    if (principal) principals.set(id, principal);
  }
  for (const id of [...principals.keys()].sort()) await lockCustomerWhatsAppLinks(tx, id);
  const relevant = candidates.filter((candidate) => hints.has(candidate.tokenHash));
  return { candidates: relevant, hints, sessions, principals, addresses: [...new Set(relevant.map((candidate) => candidate.event.fromE164))] };
}

/** Caller holds every relevant sender lock before invoking this function. */
export async function completeVerifiedWhatsAppLinks(
  tx: Prisma.TransactionClient,
  prepared: PreparedWhatsAppLinks,
): Promise<{ linkedCount: number; mustCommitBefore: Date | null }> {
  let linkedCount = 0; let mustCommitBefore: Date | null = null;
  for (const candidate of prepared.candidates) {
    const hint = prepared.hints.get(candidate.tokenHash);
    if (!hint) continue;
    const session = prepared.sessions.get(hint.sessionId); const principal = prepared.principals.get(hint.principalId);
    const now = await customerWhatsAppDatabaseNow(tx);
    if (!session || session.principalId !== hint.principalId || session.revokedAt || session.rotatedAt ||
        session.authenticatedAt > now || session.expiresAt <= now || !principal || principal.kind !== "CUSTOMER" ||
        principal.status !== "ACTIVE" || principal.revokedAt || principal.suspendedAt) continue;
    const challenge = await tx.commerceWhatsAppLinkChallenge.findUnique({ where: { tokenHash: candidate.tokenHash },
      select: { id: true, principalId: true, sessionId: true, phoneE164: true, expiresAt: true, consumedAt: true, attempts: true } });
    if (!challenge || challenge.id !== hint.id || challenge.principalId !== hint.principalId || challenge.sessionId !== hint.sessionId ||
        challenge.phoneE164 !== hint.phoneE164 || challenge.consumedAt || challenge.expiresAt <= now || challenge.attempts >= 5) continue;
    const [message] = await tx.$queryRaw<Array<{ id: string; fromE164: string; kind: string; text: string | null;
      interactiveId: string | null; providerTimestamp: Date; requestsOptOut: boolean; processedAt: Date | null }>>`
      SELECT id, "fromE164", kind, text, "interactiveId", "providerTimestamp", "requestsOptOut", "processedAt"
      FROM "WhatsAppInboundMessage" WHERE "providerMessageId" = ${candidate.event.providerMessageId} FOR UPDATE`;
    const event = candidate.event;
    if (!message || message.processedAt || message.fromE164 !== event.fromE164 || message.kind !== event.kind ||
        message.text !== event.text || message.interactiveId !== event.interactiveId ||
        message.providerTimestamp.getTime() !== event.timestamp.getTime() || message.requestsOptOut !== event.requestsOptOut) continue;
    if (challenge.phoneE164 !== event.fromE164) {
      // A known token presented from the wrong WhatsApp sender is bounded.
      await tx.commerceWhatsAppLinkChallenge.updateMany({ where: { id: challenge.id, consumedAt: null,
        expiresAt: { gt: now }, attempts: { lt: 5 } }, data: { attempts: { increment: 1 } } });
      continue;
    }
    const existing = await tx.commerceWhatsAppIdentity.findUnique({ where: { phoneE164: event.fromE164 },
      select: { id: true, principalId: true, revokedAt: true } });
    // No automatic reassignment, including previously revoked ownership.
    if (existing && existing.principalId !== principal.id) continue;
    const consumed = await tx.commerceWhatsAppLinkChallenge.updateMany({ where: { id: challenge.id, principalId: principal.id,
      sessionId: session.id, tokenHash: candidate.tokenHash, phoneE164: event.fromE164, consumedAt: null,
      expiresAt: { gt: now }, attempts: { lt: 5 } }, data: { consumedAt: now } });
    if (consumed.count !== 1) continue;
    if (!existing) await tx.commerceWhatsAppIdentity.create({ data: { principalId: principal.id, phoneE164: event.fromE164, verifiedAt: now } });
    else if (existing.revokedAt) await tx.commerceWhatsAppIdentity.update({ where: { id: existing.id }, data: { revokedAt: null, verifiedAt: now } });
    await tx.whatsAppInboundMessage.update({ where: { id: message.id }, data: { processedAt: now, processError: null } });
    linkedCount += 1;
    const expiresAt = challenge.expiresAt < session.expiresAt ? challenge.expiresAt : session.expiresAt;
    if (!mustCommitBefore || expiresAt < mustCommitBefore) mustCommitBefore = expiresAt;
  }
  return { linkedCount, mustCommitBefore };
}
