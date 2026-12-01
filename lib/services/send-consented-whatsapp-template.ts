import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  GraphApiError,
  isLiveSendingArmed,
  resolveGraphApiConfig,
  sendWhatsAppTemplateMessage,
  type GraphApiDependencies,
} from "../integrations/whatsapp/graph-api";
import { JATA_FOODS_WHATSAPP_NUMBER, JATA_FOODS_WHATSAPP_PHONE_ID, JATA_FOODS_WHATSAPP_WABA_ID, resolveWhatsAppPhoneNumberId, resolveWhatsAppWabaId } from "../integrations/whatsapp/cloud-api";
import { isVerifiedWhatsAppOwner, lockWhatsAppOwnerRows } from "./whatsapp-owner-authorization";
import { hasUnreviewedWhatsAppInbound, lockWhatsAppUnhandledForSend } from "./whatsapp-unhandled-boundary";
import { hasWhatsAppAddressOptOut, lockWhatsAppAddress } from "./whatsapp-consent";
import { lockWhatsAppOutboundForSend, readWhatsAppOutboundControl } from "./whatsapp-outbound-control";

export const WHATSAPP_SEND_AUDIT_ACTION = "WHATSAPP_TEMPLATE_SEND" as const;
export const WHATSAPP_SEND_IDEMPOTENCY_SCOPE = "whatsapp.template.send.v1" as const;
const AUDIT_ENTITY = "WhatsAppOutbound" as const;

export type RefusalReason =
  | "AUTHORIZATION_DENIED"
  | "CONSENT_NOT_GRANTED"
  | "RECIPIENT_MISMATCH"
  | "UNHANDLED_INBOUND_REQUIRES_REVIEW"
  | "INVALID_REQUEST"
  | "IDEMPOTENCY_CONFLICT";
export type DisabledReason = "LIVE_SENDING_DISARMED" | "OUTBOUND_PAUSED" | "CONFIGURATION_INVALID" | "DATABASE_UNAVAILABLE";
export type SendOutcome = (
  | { state: "SENT"; providerMessageId: string; auditEventId: string }
  | { state: "FAILED"; kind: "RETRYABLE" | "PERMANENT" | "UNKNOWN"; graphCode: number | null; retryAfterSeconds: number | null; auditEventId: string }
  | { state: "IN_PROGRESS_OR_UNKNOWN"; auditEventId: string }
  | { state: "DISABLED"; reason: DisabledReason; auditEventId: string | null }
  | { state: "REFUSED"; reason: RefusalReason; auditEventId: string | null }
) & { replayed: boolean };

type TerminalOutcome = Exclude<SendOutcome, { state: "IN_PROGRESS_OR_UNKNOWN" }>;

export interface SendInput {
  buyerId: string;
  to: string;
  templateName: string;
  languageCode: string;
  components?: Array<Record<string, unknown>>;
  /** A unique, caller-generated intent key. Reuse it for every retry of that intent. */
  idempotencyKey: string;
  /** These three values must come from a server-resolved staff session, not request JSON. */
  actorStaffUserId: string;
  staffSessionId: string;
  mfaVerifiedAt: Date;
}

const E164 = /^\+[1-9]\d{7,14}$/;
const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const LANGUAGE_CODE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/;

/** Bounded JSON only; provider parameters are never copied to logs or audit. */
function jsonValueValid(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return value.length <= 4096;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 50 && value.every((v) => jsonValueValid(v, depth + 1));
  if (typeof value !== "object" || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return false;
  const entries = Object.entries(value);
  return entries.length <= 50 && entries.every(([key, v]) => key.length <= 128 && jsonValueValid(v, depth + 1));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function validInput(input: SendInput): boolean {
  if (typeof input.buyerId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.buyerId) ||
      typeof input.to !== "string" || !E164.test(input.to) ||
      typeof input.templateName !== "string" || !TEMPLATE_NAME.test(input.templateName) ||
      typeof input.languageCode !== "string" || !LANGUAGE_CODE.test(input.languageCode) ||
      typeof input.idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(input.idempotencyKey) ||
      typeof input.actorStaffUserId !== "string" || !input.actorStaffUserId ||
      typeof input.staffSessionId !== "string" || !input.staffSessionId ||
      !(input.mfaVerifiedAt instanceof Date) || !Number.isFinite(input.mfaVerifiedAt.getTime())) return false;
  if (input.components === undefined) return true;
  if (!Array.isArray(input.components) || input.components.length > 10 ||
      !input.components.every((c) => c !== null && typeof c === "object" && !Array.isArray(c) && jsonValueValid(c))) return false;
  return Buffer.byteLength(JSON.stringify(input.components), "utf8") <= 12_000;
}

function outboundArmed(env: Record<string, string | undefined>): boolean {
  // A new independent switch prevents existing configurations from activating
  // this newly connected path merely because legacy switches were already set.
  return isLiveSendingArmed(env) && env.WHATSAPP_OUTBOUND_ENABLED?.trim() === "true";
}

function approvedNumberConfiguration(env: Record<string, string | undefined>): boolean {
  // The owner must independently verify the phone ID at Meta. Coexistence stays
  // blocked until its additional webhook/synchronization support is complete.
  return env.WHATSAPP_BUSINESS_PHONE_E164?.trim() === JATA_FOODS_WHATSAPP_NUMBER &&
    resolveWhatsAppPhoneNumberId(env) === JATA_FOODS_WHATSAPP_PHONE_ID &&
    resolveWhatsAppWabaId(env) === JATA_FOODS_WHATSAPP_WABA_ID &&
    env.WHATSAPP_NUMBER_CURRENT_LOCATION?.trim() === "cloud_api";
}

async function eligibility(tx: Prisma.TransactionClient, input: SendInput): Promise<RefusalReason | null> {
  // A STOP, including one with a malformed provider ID or timestamp, remains a
  // durable refusal even if no buyer existed or a consent row is later changed.
  // Legacy valid STOP rows are also checked. There is no re-consent workflow.
  if (await hasWhatsAppAddressOptOut(tx, input.to)) return "CONSENT_NOT_GRANTED";
  const consents = await tx.messagingConsent.findMany({
    where: { channel: "WHATSAPP", address: input.to },
    select: { buyerId: true, status: true },
  });
  if (consents.some((consent) => consent.status === "REVOKED") ||
      !consents.some((consent) => consent.buyerId === input.buyerId && consent.status === "GRANTED")) {
    return "CONSENT_NOT_GRANTED";
  }
  const contacts = await tx.buyerContact.findMany({
    where: { phoneE164: input.to, isActive: true, buyer: { status: "ACTIVE" } },
    select: { buyerId: true },
    take: 2,
  });
  // A shared phone is not a safe identity boundary, even with one buyer's consent.
  return contacts.length === 1 && contacts[0].buyerId === input.buyerId ? null : "RECIPIENT_MISMATCH";
}

function readStored(record: { requestHash: string; response: Prisma.JsonValue | null }, requestHash: string): SendOutcome {
  if (record.requestHash !== requestHash) {
    return { state: "REFUSED", reason: "IDEMPOTENCY_CONFLICT", auditEventId: null, replayed: true };
  }
  const stored = record.response;
  if (!stored || typeof stored !== "object" || Array.isArray(stored) ||
      typeof stored.auditEventId !== "string") {
    // A damaged or incomplete record must never authorize another attempt.
    return { state: "IN_PROGRESS_OR_UNKNOWN", auditEventId: "", replayed: true };
  }
  const auditEventId = stored.auditEventId;
  if (stored.state === "SENT" && typeof stored.providerMessageId === "string") {
    return { state: "SENT", providerMessageId: stored.providerMessageId, auditEventId, replayed: true };
  }
  if (stored.state === "FAILED" && (stored.kind === "RETRYABLE" || stored.kind === "PERMANENT" || stored.kind === "UNKNOWN")) {
    return {
      state: "FAILED", kind: stored.kind,
      graphCode: typeof stored.graphCode === "number" ? stored.graphCode : null,
      retryAfterSeconds: typeof stored.retryAfterSeconds === "number" ? stored.retryAfterSeconds : null,
      auditEventId, replayed: true,
    };
  }
  if (stored.state === "DISABLED" && (stored.reason === "LIVE_SENDING_DISARMED" || stored.reason === "OUTBOUND_PAUSED" || stored.reason === "CONFIGURATION_INVALID" || stored.reason === "DATABASE_UNAVAILABLE")) {
    return { state: "DISABLED", reason: stored.reason, auditEventId, replayed: true };
  }
  if (stored.state === "REFUSED" && (stored.reason === "AUTHORIZATION_DENIED" || stored.reason === "CONSENT_NOT_GRANTED" || stored.reason === "RECIPIENT_MISMATCH" || stored.reason === "UNHANDLED_INBOUND_REQUIRES_REVIEW" || stored.reason === "INVALID_REQUEST" || stored.reason === "IDEMPOTENCY_CONFLICT")) {
    return { state: "REFUSED", reason: stored.reason, auditEventId, replayed: true };
  }
  return { state: "IN_PROGRESS_OR_UNKNOWN", auditEventId, replayed: true };
}

/**
 * Owner-only, template-only outbound send. The durable unique intent is
 * committed before the single network call. A crash, timeout, unreadable
 * response or 5xx leaves a non-retryable unknown outcome; replaying the same
 * key only reads the result. Audit entries are append-only and contain neither
 * recipient, template parameters, provider text nor credentials.
 *
 * The send holds shared owner/session/MFA row locks and the same transaction-
 * scoped address lock used by STOP ingest, then rechecks authorization, consent
 * and active, unambiguous buyer ownership before the call. No buyer-scoped
 * authority is inferred from a phone number. These locks end if the transaction
 * aborts or its connection is lost; an already-started provider call cannot be
 * retracted and its outcome must be reconciled.
 */
export async function sendConsentedWhatsAppTemplate(
  db: PrismaClient,
  input: SendInput,
  dependencies: GraphApiDependencies & { env?: Record<string, string | undefined>; now?: () => Date } = {},
): Promise<SendOutcome> {
  const env = dependencies.env ?? process.env;
  const clock = dependencies.now ?? (() => new Date());
  if (!outboundArmed(env)) {
    return { state: "DISABLED", reason: "LIVE_SENDING_DISARMED", auditEventId: null, replayed: false };
  }
  const resolved = resolveGraphApiConfig(env);
  if (!resolved.config || !approvedNumberConfiguration(env)) {
    return { state: "DISABLED", reason: "CONFIGURATION_INVALID", auditEventId: null, replayed: false };
  }
  if (!validInput(input)) {
    return { state: "REFUSED", reason: "INVALID_REQUEST", auditEventId: null, replayed: false };
  }

  const key = hash(input.idempotencyKey);
  const requestHash = hash(canonicalJson({
    buyerId: input.buyerId, to: input.to, templateName: input.templateName,
    languageCode: input.languageCode, components: input.components ?? [],
  }));
  const unique = { scope_key: { scope: WHATSAPP_SEND_IDEMPOTENCY_SCOPE, key } };
  let auditEventId: string;
  try {
    const claim = await db.$transaction(async (tx) => {
      // Lock in the same session -> user -> MFA order as the owner control, and
      // before the outbound/unhandled/address locks, to order revocation.
      await lockWhatsAppOwnerRows(tx, input);
      if (!await isVerifiedWhatsAppOwner(tx, input, clock())) {
        return { outcome: { state: "REFUSED", reason: "AUTHORIZATION_DENIED", auditEventId: null, replayed: false } as SendOutcome };
      }
      const existing = await tx.idempotencyRecord.findUnique({ where: unique, select: { requestHash: true, response: true } });
      if (existing) {
        // Cached provider results can be sensitive. A session may expire while
        // the idempotency read is in flight, even though revocation is ordered.
        if (!await isVerifiedWhatsAppOwner(tx, input, clock())) {
          return { outcome: { state: "REFUSED", reason: "AUTHORIZATION_DENIED", auditEventId: null, replayed: false } as SendOutcome };
        }
        return { outcome: readStored(existing, requestHash) };
      }
      await lockWhatsAppOutboundForSend(tx);
      if (await readWhatsAppOutboundControl(tx) !== "ACTIVE") {
        return { outcome: { state: "DISABLED", reason: "OUTBOUND_PAUSED", auditEventId: null, replayed: false } as SendOutcome };
      }
      await lockWhatsAppUnhandledForSend(tx);
      if (await hasUnreviewedWhatsAppInbound(tx)) {
        return { outcome: { state: "REFUSED", reason: "UNHANDLED_INBOUND_REQUIRES_REVIEW", auditEventId: null, replayed: false } as SendOutcome };
      }
      await lockWhatsAppAddress(tx, input.to);
      const refusal = await eligibility(tx, input);
      if (refusal) return { outcome: { state: "REFUSED", reason: refusal, auditEventId: null, replayed: false } as SendOutcome };
      if (!await isVerifiedWhatsAppOwner(tx, input, clock())) {
        return { outcome: { state: "REFUSED", reason: "AUTHORIZATION_DENIED", auditEventId: null, replayed: false } as SendOutcome };
      }
      const audit = await tx.auditEvent.create({
        data: { actorId: input.actorStaffUserId, action: WHATSAPP_SEND_AUDIT_ACTION, entityType: AUDIT_ENTITY, entityId: input.buyerId, metadata: { phase: "ATTEMPTED" } },
        select: { id: true },
      });
      await tx.idempotencyRecord.create({
        data: { scope: WHATSAPP_SEND_IDEMPOTENCY_SCOPE, key, requestHash, response: { state: "IN_PROGRESS_OR_UNKNOWN", auditEventId: audit.id } },
      });
      return { auditEventId: audit.id };
    });
    if (claim.outcome) return claim.outcome;
    auditEventId = claim.auditEventId!;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      try {
        // The conflicting claim transaction has rolled back and released its
        // owner locks. Reacquire them and reauthorize before exposing any
        // stored result; a concurrent revocation may have committed meanwhile.
        const replay = await db.$transaction(async (tx) => {
          await lockWhatsAppOwnerRows(tx, input);
          if (!await isVerifiedWhatsAppOwner(tx, input, clock())) {
            return { state: "REFUSED", reason: "AUTHORIZATION_DENIED", auditEventId: null, replayed: false } as SendOutcome;
          }
          const existing = await tx.idempotencyRecord.findUnique({ where: unique, select: { requestHash: true, response: true } });
          if (!await isVerifiedWhatsAppOwner(tx, input, clock())) {
            return { state: "REFUSED", reason: "AUTHORIZATION_DENIED", auditEventId: null, replayed: false } as SendOutcome;
          }
          return existing ? readStored(existing, requestHash) : null;
        }, { maxWait: 5000, timeout: 15_000 });
        if (replay) return replay;
      } catch { /* fail closed */ }
    }
    return { state: "DISABLED", reason: "DATABASE_UNAVAILABLE", auditEventId: null, replayed: false };
  }

  try {
    return await db.$transaction(async (tx) => {
      await lockWhatsAppOwnerRows(tx, input);
      await lockWhatsAppOutboundForSend(tx);
      const paused = await readWhatsAppOutboundControl(tx) !== "ACTIVE";
      await lockWhatsAppUnhandledForSend(tx);
      const hasUnreviewed = await hasUnreviewedWhatsAppInbound(tx);
      await lockWhatsAppAddress(tx, input.to);
      let outcome: TerminalOutcome;
      if (!outboundArmed(env)) {
        outcome = { state: "DISABLED", reason: "LIVE_SENDING_DISARMED", auditEventId, replayed: false };
      } else if (paused) {
        outcome = { state: "DISABLED", reason: "OUTBOUND_PAUSED", auditEventId, replayed: false };
      } else if (!approvedNumberConfiguration(env)) {
        outcome = { state: "DISABLED", reason: "CONFIGURATION_INVALID", auditEventId, replayed: false };
      } else if (!await isVerifiedWhatsAppOwner(tx, input, clock())) {
        outcome = { state: "REFUSED", reason: "AUTHORIZATION_DENIED", auditEventId, replayed: false };
      } else if (hasUnreviewed) {
        outcome = { state: "REFUSED", reason: "UNHANDLED_INBOUND_REQUIRES_REVIEW", auditEventId, replayed: false };
      } else {
        const refusal = await eligibility(tx, input);
        if (refusal) {
          outcome = { state: "REFUSED", reason: refusal, auditEventId, replayed: false };
        } else if (!await isVerifiedWhatsAppOwner(tx, input, clock())) {
          // Eligibility reads can take time. A session or recent MFA must still
          // be valid immediately before starting the provider request.
          outcome = { state: "REFUSED", reason: "AUTHORIZATION_DENIED", auditEventId, replayed: false };
        } else {
          try {
            const result = await sendWhatsAppTemplateMessage(resolved.config!, {
              to: input.to, templateName: input.templateName, languageCode: input.languageCode, components: input.components,
            }, dependencies);
            outcome = { state: "SENT", providerMessageId: result.providerMessageId, auditEventId, replayed: false };
          } catch (error) {
            const graph = error instanceof GraphApiError ? error : null;
            outcome = { state: "FAILED", kind: graph?.kind ?? "UNKNOWN", graphCode: graph?.graphCode ?? null,
              retryAfterSeconds: graph?.retryAfterSeconds ?? null, auditEventId, replayed: false };
          }
        }
      }
      const phase = outcome.state === "FAILED" && outcome.kind === "UNKNOWN" ? "UNKNOWN" : outcome.state;
      const metadata: Record<string, Prisma.InputJsonValue | null> = { phase, attemptId: auditEventId };
      // Provider IDs can themselves be correlatable to personal information;
      // keep them in the operational idempotency record, not the audit log.
      if (outcome.state === "FAILED") {
        metadata.errorKind = outcome.kind;
        metadata.graphCode = outcome.graphCode;
        metadata.retryAfterSeconds = outcome.retryAfterSeconds;
      }
      if (outcome.state === "REFUSED" || outcome.state === "DISABLED") metadata.reason = outcome.reason;
      await tx.auditEvent.create({
        data: { actorId: input.actorStaffUserId, action: WHATSAPP_SEND_AUDIT_ACTION, entityType: AUDIT_ENTITY, entityId: input.buyerId, metadata },
      });
      await tx.idempotencyRecord.update({ where: unique, data: { response: outcome as unknown as Prisma.InputJsonValue } });
      return outcome;
    }, { maxWait: 5000, timeout: 15_000 });
  } catch {
    // The committed attempt survives even if the network or final DB commit's
    // result is lost. Never convert this ambiguous state into a resend.
    return { state: "FAILED", kind: "UNKNOWN", graphCode: null, retryAfterSeconds: null, auditEventId, replayed: false };
  }
}
