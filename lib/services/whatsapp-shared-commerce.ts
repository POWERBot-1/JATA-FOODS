import { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  channelCart,
  channelCatalogue,
  channelOrders,
  CommerceChannelError,
  resolveWhatsAppCommerceActor,
  sharedCommerceChannelsEnabled,
  whatsappOrderSubmissionEnabled,
  type CommerceActor,
} from "./commerce-channel";
import {
  BuyerOrderSubmissionError,
  listOrderSitesForLockedScope,
  reviewBuyerCartOrderForLockedScope,
  submitBuyerCartOrderForLockedScope,
  type OrderScope,
} from "./customer-buyer-order-submission";
import { BuyerAuthorizationRejectedError } from "./buyer-authorization-transaction";
import { hasWhatsAppAddressOptOut } from "./whatsapp-consent";

export type WhatsAppCommerceCommand =
  | { type: "CATALOG"; query: string }
  | { type: "CART" }
  | { type: "ORDERS"; orderNumber: string | null }
  | { type: "CHECKOUT"; siteNumber: number | null }
  | { type: "CONFIRM"; siteNumber: number | null; code: string }
  | { type: "STEP_UP_REQUIRED"; command: "ADD" | "SITES" | "QUOTE" | "ACCEPT" | "CHECKOUT" }
  | { type: "UNSUPPORTED" };

/** Bounded deterministic parser. AI/free-form interpretation is not authority. */
export function parseWhatsAppCommerceCommand(text: string): WhatsAppCommerceCommand {
  const value = text.trim();
  if (/^CATALOG(?:\s+.{1,100})?$/i.test(value)) {
    return { type: "CATALOG", query: value.slice(7).trim() };
  }
  if (/^CART$/i.test(value)) return { type: "CART" };
  if (/^ORDERS?$/i.test(value)) return { type: "ORDERS", orderNumber: null };
  const order = /^ORDER\s+([A-Z0-9-]{4,64})$/i.exec(value);
  if (order) return { type: "ORDERS", orderNumber: order[1].toUpperCase() };
  const upper = value.toUpperCase();
  if (/^ADD\s+\S+\s+\d+(?:\.\d{1,3})?$/.test(upper)) return { type: "STEP_UP_REQUIRED", command: "ADD" };
  if (upper === "SITES") return { type: "STEP_UP_REQUIRED", command: "SITES" };
  if (upper === "QUOTE") return { type: "STEP_UP_REQUIRED", command: "QUOTE" };
  if (upper.startsWith("ACCEPT ")) return { type: "STEP_UP_REQUIRED", command: "ACCEPT" };
  // Order submission: review, then confirm with the server-issued code. No price, total,
  // buyer, tenant, role or product ID is ever read from the message.
  const checkout = /^CHECKOUT(?:\s+(\d{1,2}))?$/.exec(upper);
  if (checkout) return { type: "CHECKOUT", siteNumber: checkout[1] ? Number(checkout[1]) : null };
  const confirm = /^CONFIRM(?:\s+(\d{1,2}))?\s+([A-F0-9]{8})$/.exec(upper);
  if (confirm) return { type: "CONFIRM", siteNumber: confirm[1] ? Number(confirm[1]) : null, code: confirm[2] };
  return { type: "UNSUPPORTED" };
}

export type WhatsAppCommerceResult =
  | { outcome: "processed"; response: string }
  | { outcome: "handoff"; reason: string }
  | { outcome: "step-up-required"; message: string };

function bounded(value: string, max = 1400): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function formatCatalogue(result: Awaited<ReturnType<typeof channelCatalogue>>): string {
  if (!result.items.length) return "No published products match that search right now.";
  const lines = result.items.slice(0, 10).map((item) =>
    `${item.sku} — ${item.name}: KES ${item.price.unitPrice}/${item.baseUnit} (min ${item.price.minimumQty})`);
  return bounded(`Published catalogue (prices may change):\n${lines.join("\n")}`);
}

function formatCart(result: Awaited<ReturnType<typeof channelCart>>): string {
  if (!result.lines.length) return "Your JATA cart is empty.";
  const lines = result.lines.map((line) =>
    `${line.sku} — ${line.name}: ${line.quantity} ${line.baseUnit}` +
    (line.unitPrice === null ? " (price needs review)" : ` @ KES ${line.unitPrice.toFixed(2)}`));
  return bounded(`Your JATA cart (version ${result.version}):\n${lines.join("\n")}`);
}

function formatOrders(result: Awaited<ReturnType<typeof channelOrders>>): string {
  const rows = Array.isArray(result) ? result : [result];
  if (!rows.length) return "No JATA orders were found for this buyer account.";
  const lines = rows.slice(0, 10).map((order) =>
    `${order.orderNumber} — ${order.status} — ${order.currency} ${order.total}`);
  return bounded(`Your JATA orders:\n${lines.join("\n")}`);
}

/**
 * Consent is channel-specific and buyer-specific, and an address-level opt-out
 * always wins. This runs inside the caller's transaction, after the real
 * tenant/membership has been locked, so a link alone cannot bypass it.
 */
async function assertWhatsAppChannelConsent(db: PrismaClient | Prisma.TransactionClient, actor: CommerceActor, senderE164: string) {
  if (await hasWhatsAppAddressOptOut(db as Prisma.TransactionClient, senderE164)) {
    throw new CommerceChannelError("BUYER_AUTHORITY_UNAVAILABLE");
  }
  // The inbound transaction is SERIALIZABLE and its snapshot predates the wait on the address
  // lock, so a STOP/revocation committed while we waited would be invisible to a plain read.
  // Row-locking the consent rows makes such a post-snapshot change raise a serialization
  // failure (P2034); the processor retries the whole unit and the retry sees the revocation.
  await (db as Prisma.TransactionClient).$queryRaw`
    SELECT id FROM "MessagingConsent" WHERE channel = 'WHATSAPP'::"ConsentChannel" AND address = ${senderE164} FOR SHARE`;
  const consents = await db.messagingConsent.findMany({
    where: { channel: "WHATSAPP", address: senderE164 },
    select: { buyerId: true, status: true },
  });
  if (consents.some((consent) => consent.status === "REVOKED") ||
      !consents.some((consent) => consent.buyerId === actor.buyerId && consent.status === "GRANTED")) {
    throw new CommerceChannelError("BUYER_AUTHORITY_UNAVAILABLE");
  }
}

const REFUSAL_TEXT: Record<string, string> = {
  CART_EMPTY: "Your JATA cart is empty. Add items on the JATA website first.",
  SITE_UNAVAILABLE: "That delivery site is not available. Reply CHECKOUT to review your sites.",
  PRODUCT_UNAVAILABLE: "An item in your cart is no longer available at a valid price or quantity. Please review your cart on the JATA website.",
  QUANTITY_INVALID: "An item quantity in your cart is not valid. Please review your cart on the JATA website.",
  TOO_MANY_LINES: "Your cart has too many lines for WhatsApp ordering. Please use the JATA website.",
  TOTAL_INVALID: "Your order total could not be validated. Please use the JATA website.",
  CONFIRMATION_MISMATCH: "Your cart, prices or site changed since the review. Reply CHECKOUT again to get a new confirmation code. No order was placed.",
  CART_STALE: "Your cart changed. Reply CHECKOUT again. No order was placed.",
  IDEMPOTENCY_CONFLICT: "This request could not be processed safely. No new order was placed.",
  INVALID_INPUT: "This request could not be processed. No order was placed.",
};

async function dbClock(db: PrismaClient | Prisma.TransactionClient): Promise<Date> {
  const rows = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
  if (!rows[0]?.now) throw new CommerceChannelError("BUYER_AUTHORITY_UNAVAILABLE");
  return rows[0].now;
}

/**
 * Review/confirm. Runs inside the caller's serialized inbound transaction after the
 * sender lock, membership lock and consent checks. Business refusals are thrown before
 * any write and answered; any other error propagates and rolls the transaction back.
 */
async function executeOrderCommand(
  db: PrismaClient,
  actor: CommerceActor,
  command: Extract<WhatsAppCommerceCommand, { type: "CHECKOUT" | "CONFIRM" }>,
  providerMessageId: string | undefined,
): Promise<WhatsAppCommerceResult> {
  const tx = db as unknown as Prisma.TransactionClient;
  const scope: OrderScope = {
    tenantId: actor.tenantId, buyerId: actor.buyerId, principalId: actor.principalId,
    membershipId: actor.membershipId, now: await dbClock(db),
  };
  try {
    if (command.type === "CHECKOUT") {
      let review;
      try {
        review = await reviewBuyerCartOrderForLockedScope(tx, scope, { siteNumber: command.siteNumber });
      } catch (error) {
        if (error instanceof BuyerOrderSubmissionError && error.code === "SITE_SELECTION_REQUIRED") {
          const sites = await listOrderSitesForLockedScope(tx, scope.buyerId);
          return { outcome: "processed", response: bounded(
            `Choose a delivery site: reply CHECKOUT <number>.\n${sites.map((s) => `${s.number}. ${s.label} (${s.locality}, ${s.county})`).join("\n")}`) };
        }
        throw error;
      }
      const lines = review.lines.map((l) => `${l.sku} ${l.quantity} ${l.baseUnit} @ KES ${l.unitPrice} = KES ${l.lineTotal}`);
      return { outcome: "processed", response: bounded(
        `Order review (prices set by JATA):\n${lines.join("\n")}\nTotal: KES ${review.total}\nDeliver to: ${review.site.label}\n` +
        `Reply CONFIRM ${review.site.number} ${review.confirmationCode} to submit. This submits an order for JATA review; no payment is taken.`) };
    }
    if (!providerMessageId) return { outcome: "handoff", reason: "BUYER_AUTHORITY_UNAVAILABLE" };
    const order = await submitBuyerCartOrderForLockedScope(tx, scope, {
      channel: "WHATSAPP", requestKey: providerMessageId, siteNumber: command.siteNumber, confirmationCode: command.code,
    });
    return { outcome: "processed", response:
      `${order.replayed ? "Order already received" : "Order received"}: ${order.orderNumber}. Status: PENDING APPROVAL (awaiting JATA review). ` +
      `Total KES ${order.total}. No payment has been taken.` };
  } catch (error) {
    if (error instanceof BuyerOrderSubmissionError) {
      return { outcome: "processed", response: REFUSAL_TEXT[error.code] ?? "This order request could not be processed. No order was placed." };
    }
    throw error;
  }
}

/**
 * Execute only non-sensitive read commands over the linked WhatsApp channel.
 * Cart changes, quotes, sites, checkout and acceptance require a current
 * website secure-session step-up and are never executed from inbound text.
 */
export async function executeWhatsAppSharedCommerceCommand(
  db: PrismaClient,
  input: { senderE164: string; text: string; providerMessageId?: string },
): Promise<WhatsAppCommerceResult> {
  if (!sharedCommerceChannelsEnabled()) return { outcome: "handoff", reason: "BUYER_AUTHORITY_UNAVAILABLE" };
  const command = parseWhatsAppCommerceCommand(input.text);
  if (command.type === "UNSUPPORTED") return { outcome: "handoff", reason: "UNSUPPORTED_COMMAND" };
  try {
    const orderCommand = command.type === "CHECKOUT" || command.type === "CONFIRM";
    const capability = command.type === "CATALOG" ? "CATALOGUE_READ"
      : command.type === "CART" ? "CART_READ"
      : command.type === "ORDERS" ? "ORDER_READ"
      : orderCommand && whatsappOrderSubmissionEnabled() ? "ORDER_SUBMIT"
      : "CART_READ";
    const actor = await resolveWhatsAppCommerceActor(db, { senderE164: input.senderE164, capability });
    await assertWhatsAppChannelConsent(db, actor, input.senderE164);
    if (orderCommand && whatsappOrderSubmissionEnabled()) {
      return executeOrderCommand(db, actor, command, input.providerMessageId);
    }
    if (command.type === "STEP_UP_REQUIRED" || orderCommand) {
      return {
        outcome: "step-up-required",
        message: "For your security, please open your JATA account to continue. This WhatsApp chat can show your catalogue, cart and orders, but cannot change them.",
      };
    }
    if (command.type === "CATALOG") {
      return { outcome: "processed", response: formatCatalogue(await channelCatalogue(db, actor, { search: command.query, pageSize: 10 })) };
    }
    if (command.type === "CART") {
      return { outcome: "processed", response: formatCart(await channelCart(db, actor)) };
    }
    return { outcome: "processed", response: formatOrders(await channelOrders(db, actor, command.orderNumber ?? undefined)) };
  } catch (error) {
    // A locked membership/principal/tenant check failing (revoked, expired, missing capability)
    // fails closed to staff handoff; it must not leak which check failed.
    if (error instanceof BuyerAuthorizationRejectedError) return { outcome: "handoff", reason: "BUYER_AUTHORITY_UNAVAILABLE" };
    if (error instanceof CommerceChannelError) {
      if (error.code === "STEP_UP_REQUIRED" || error.code === "CAPABILITY_NOT_GRANTED") {
        return {
          outcome: "step-up-required",
          message: "For your security, please open your JATA account to continue this request.",
        };
      }
      return { outcome: "handoff", reason: error.code };
    }
    throw error;
  }
}
