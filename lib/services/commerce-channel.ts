import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { BUYER_CAPABILITIES, type BuyerAuthorizationContext, type BuyerCapability } from "./buyer-authorization";
import {
  assertBuyerPrincipalAuthorizationFresh,
  lockBuyerAuthorization,
  lockBuyerPrincipalAuthorization,
} from "./buyer-authorization-transaction";
import { normalizeWhatsAppE164 } from "../integrations/whatsapp/cloud-api";

export const SHARED_COMMERCE_CHANNELS_ENV = "SHARED_COMMERCE_CHANNELS_ENABLED";

export type CommerceChannel = "WEBSITE" | "WHATSAPP";
export type CommerceChannelFailure =
  | "CHANNEL_DISABLED"
  | "INVALID_CHANNEL_CREDENTIAL"
  | "WHATSAPP_NOT_LINKED"
  | "WHATSAPP_LINK_REVOKED"
  | "BUYER_AUTHORITY_UNAVAILABLE"
  | "CAPABILITY_NOT_GRANTED"
  | "STEP_UP_REQUIRED";

export class CommerceChannelError extends Error {
  constructor(readonly code: CommerceChannelFailure) {
    super("Shared commerce channel is unavailable");
    this.name = "CommerceChannelError";
  }
}

/** Explicit default-OFF switch. Does not enable providers, outbound, orders, or deployment. */
export function sharedCommerceChannelsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SHARED_COMMERCE_CHANNELS_ENV] === "true";
}

export type CommerceActor = {
  channel: CommerceChannel;
  principalId: string;
  tenantId: string;
  membershipId: string;
  buyerId: string;
  context: BuyerAuthorizationContext;
  websiteSessionToken: string | null;
  whatsappSenderE164: string | null;
  steppedUp: boolean;
};

type Db = PrismaClient | Prisma.TransactionClient;

/** Verify that a row-locking statement has an enclosing transaction still open.
 * Prisma's interactive transaction proxy may expose client methods that are
 * absent from the static TransactionClient type, so method-presence checks
 * are not a reliable discriminator. FOR SHARE assigns a PostgreSQL xid; an
 * autocommitted root-client statement has no xid by the following query.
 */
async function requireWhatsAppTransaction(db: Db): Promise<Prisma.TransactionClient> {
  const [scope] = await db.$queryRaw<Array<{ transactionId: string | null }>>`
    SELECT txid_current_if_assigned()::text AS "transactionId"`;
  if (!scope?.transactionId) throw new CommerceChannelError("INVALID_CHANNEL_CREDENTIAL");
  return db as Prisma.TransactionClient;
}

async function lockPrincipal(tx: Prisma.TransactionClient, principalId: string, tenantId: string, capability: BuyerCapability) {
  const locked = await lockBuyerPrincipalAuthorization(tx, principalId, tenantId, capability);
  await assertBuyerPrincipalAuthorizationFresh(tx, locked);
  return locked;
}

/**
 * Resolve a verified non-session channel principal to the same authority as
 * the website. The caller must have independently verified the channel
 * identity (e.g. a signed WhatsApp link); no phone/contact is authority.
 */
export async function resolveLinkedPrincipalActor(
  tx: Prisma.TransactionClient,
  input: { principalId: string; tenantId: string; capability: BuyerCapability },
): Promise<CommerceActor> {
  const locked = await lockPrincipal(tx, input.principalId, input.tenantId, input.capability);
  return {
    channel: "WHATSAPP",
    principalId: locked.principal.id,
    tenantId: locked.tenant.id,
    membershipId: locked.membership.id,
    buyerId: locked.tenant.buyerId,
    context: locked.context,
    websiteSessionToken: null,
    whatsappSenderE164: null,
    steppedUp: false,
  };
}

/** Website resolver; requires the opaque bearer session. */
export async function resolveWebsiteCommerceActor(
  db: PrismaClient,
  input: { sessionToken: string; tenantId: string; capability: BuyerCapability },
): Promise<CommerceActor> {
  if (!sharedCommerceChannelsEnabled()) throw new CommerceChannelError("CHANNEL_DISABLED");
  if (!input.sessionToken || !input.tenantId?.trim() || input.tenantId.length > 128) {
    throw new CommerceChannelError("INVALID_CHANNEL_CREDENTIAL");
  }
  if (!BUYER_CAPABILITIES.includes(input.capability)) throw new CommerceChannelError("CAPABILITY_NOT_GRANTED");
  return db.$transaction(async (tx) => {
    const locked = await lockBuyerAuthorization(tx, input.sessionToken, input.tenantId, undefined, input.capability);
    return {
      channel: "WEBSITE",
      principalId: locked.principal.id,
      tenantId: locked.tenant.id,
      membershipId: locked.membership.id,
      buyerId: locked.tenant.buyerId,
      context: locked.context,
      websiteSessionToken: input.sessionToken,
      whatsappSenderE164: null,
      steppedUp: true,
    };
  });
}

/**
 * Resolve a verified WhatsApp sender without a caller-chosen tenant. Exactly
 * one eligible active membership must exist for the linked principal.
 */
export async function resolveWhatsAppCommerceActor(
  db: Prisma.TransactionClient,
  input: { senderE164: string; capability: BuyerCapability },
): Promise<CommerceActor> {
  if (!sharedCommerceChannelsEnabled()) throw new CommerceChannelError("CHANNEL_DISABLED");
  let senderE164: string;
  try { senderE164 = normalizeWhatsAppE164(input.senderE164); } catch { throw new CommerceChannelError("INVALID_CHANNEL_CREDENTIAL"); }
  // Hold the identity row lock until the enclosing read transaction commits.
  // Unlink updates this row; FOR SHARE makes a concurrent read serialize
  // before unlink, or wait and observe the committed revocation.
  const [identity] = await db.$queryRaw<Array<{ principalId: string; revokedAt: Date | null }>>`
    SELECT "principalId", "revokedAt"
    FROM "CommerceWhatsAppIdentity"
    WHERE "phoneE164" = ${senderE164}
    FOR SHARE`;
  // A root-client query would release FOR SHARE at statement end. Require an
  // assigned transaction id before treating the lock as an authority boundary.
  const [scope] = await db.$queryRaw<Array<{ transactionId: string | null }>>`
    SELECT txid_current_if_assigned()::text AS "transactionId"`;
  if (!scope?.transactionId) throw new CommerceChannelError("INVALID_CHANNEL_CREDENTIAL");
  if (!identity) throw new CommerceChannelError("WHATSAPP_NOT_LINKED");
  if (identity.revokedAt) throw new CommerceChannelError("WHATSAPP_LINK_REVOKED");
  const memberships = await db.buyerMembership.findMany({
    where: {
      principalId: identity.principalId,
      status: "ACTIVE",
      approvedAt: { not: null },
      approvalRef: { not: null },
      revokedAt: null,
      suspendedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      // Resolve ambiguity across every eligible membership before checking the
      // requested capability. Otherwise a sender with two active tenants could
      // silently select the only tenant that grants this particular capability.
      tenant: { status: "ACTIVE", buyer: { status: "ACTIVE" } },
    },
    select: { tenantId: true },
    take: 2,
  });
  if (memberships.length !== 1) throw new CommerceChannelError("BUYER_AUTHORITY_UNAVAILABLE");
  const actor = await resolveLinkedPrincipalActor(db, {
    principalId: identity.principalId, tenantId: memberships[0].tenantId, capability: input.capability,
  });
  return { ...actor, whatsappSenderE164: senderE164 };
}

/** Sensitive actions require the authenticated website secure-session bridge. */
export function requireWebsiteStepUp(actor: CommerceActor): asserts actor is CommerceActor & {
  channel: "WEBSITE";
  websiteSessionToken: string;
  steppedUp: true;
} {
  if (actor.channel !== "WEBSITE" || !actor.steppedUp || !actor.websiteSessionToken) {
    throw new CommerceChannelError("STEP_UP_REQUIRED");
  }
}

/** Read-only WhatsApp access is allowed only for explicit read capabilities. */
export function requireChannelCapability(actor: CommerceActor, capability: BuyerCapability): void {
  if (!actor.context.capabilities.includes(capability)) throw new CommerceChannelError("CAPABILITY_NOT_GRANTED");
  if (actor.channel === "WHATSAPP" && !["CATALOGUE_READ", "CART_READ", "ORDER_READ"].includes(capability)) {
    throw new CommerceChannelError("STEP_UP_REQUIRED");
  }
}

export async function channelCatalogue(
  db: Db,
  actor: CommerceActor,
  input: { search?: string; categorySlug?: string; page?: number; pageSize?: number } = {},
) {
  requireChannelCapability(actor, "CATALOGUE_READ");
  const tx = actor.channel === "WHATSAPP" ? await requireWhatsAppTransaction(db) : null;
  if (actor.channel === "WEBSITE") {
    const { listBuyerMarketplaceProducts } = await import("./marketplace-catalogue");
    return listBuyerMarketplaceProducts(db as PrismaClient, {
      ...input, tenantId: actor.tenantId, sessionToken: actor.websiteSessionToken!,
    });
  }
  const { listBuyerMarketplaceProductsForLockedScope } = await import("./marketplace-catalogue");
  const now = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
  if (!now[0]?.now) throw new CommerceChannelError("BUYER_AUTHORITY_UNAVAILABLE");
  return listBuyerMarketplaceProductsForLockedScope(tx!, {
    buyerId: actor.buyerId, now: now[0].now,
  }, input);
}

export async function channelCart(db: Db, actor: CommerceActor) {
  requireChannelCapability(actor, "CART_READ");
  const tx = actor.channel === "WHATSAPP" ? await requireWhatsAppTransaction(db) : null;
  if (actor.channel === "WEBSITE") {
    const { getBuyerCart } = await import("./customer-buyer-cart");
    return getBuyerCart(db as PrismaClient, actor.websiteSessionToken!, actor.tenantId);
  }
  const { getBuyerCartForLockedScope } = await import("./customer-buyer-cart");
  const now = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
  if (!now[0]?.now) throw new CommerceChannelError("BUYER_AUTHORITY_UNAVAILABLE");
  return getBuyerCartForLockedScope(tx!, {
    tenantId: actor.tenantId, buyerId: actor.buyerId,
    principalId: actor.principalId, membershipId: actor.membershipId, now: now[0].now,
  });
}

export async function channelOrders(db: Db, actor: CommerceActor, orderNumber?: string) {
  requireChannelCapability(actor, "ORDER_READ");
  const tx = actor.channel === "WHATSAPP" ? await requireWhatsAppTransaction(db) : null;
  if (actor.channel === "WEBSITE") {
    const { getBuyerOrders } = await import("./customer-buyer-orders");
    return getBuyerOrders(db as PrismaClient, actor.websiteSessionToken!, actor.tenantId, orderNumber);
  }
  const { getBuyerOrdersForLockedScope } = await import("./customer-buyer-orders");
  return getBuyerOrdersForLockedScope(tx!, actor.buyerId, orderNumber);
}

export async function channelQuoteRequests(db: Db, actor: CommerceActor) {
  requireChannelCapability(actor, "ORDER_READ");
  const tx = actor.channel === "WHATSAPP" ? await requireWhatsAppTransaction(db) : null;
  if (actor.channel === "WEBSITE") {
    const { listBuyerQuoteRequests } = await import("./customer-buyer-quote-requests");
    return listBuyerQuoteRequests(db as PrismaClient, actor.websiteSessionToken!, actor.tenantId);
  }
  const { listBuyerQuoteRequestsForLockedScope } = await import("./customer-buyer-quote-requests");
  return listBuyerQuoteRequestsForLockedScope(tx!, {
    tenantId: actor.tenantId, buyerId: actor.buyerId,
    principalId: actor.principalId, membershipId: actor.membershipId,
  });
}

export const sharedCommerceChannelPolicy = {
  defaultEnabled: false,
  whatsappReadCapabilities: ["CATALOGUE_READ", "CART_READ", "ORDER_READ"],
  whatsappMutationCapabilities: [],
  websiteStepUpRequiredFor: ["CART_CHANGE", "QUOTE_REQUEST", "ORDER_SUBMIT", "SITE_MANAGE", "PURCHASE_APPROVE"],
} as const;
