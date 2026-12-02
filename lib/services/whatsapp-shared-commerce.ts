import { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  channelCart,
  channelCatalogue,
  channelOrders,
  CommerceChannelError,
  resolveWhatsAppCommerceActor,
  sharedCommerceChannelsEnabled,
  type CommerceActor,
} from "./commerce-channel";
import { hasWhatsAppAddressOptOut } from "./whatsapp-consent";

export type WhatsAppCommerceCommand =
  | { type: "CATALOG"; query: string }
  | { type: "CART" }
  | { type: "ORDERS"; orderNumber: string | null }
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
  if (upper === "CHECKOUT") return { type: "STEP_UP_REQUIRED", command: "CHECKOUT" };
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
  const consents = await db.messagingConsent.findMany({
    where: { channel: "WHATSAPP", address: senderE164 },
    select: { buyerId: true, status: true },
  });
  if (consents.some((consent) => consent.status === "REVOKED") ||
      !consents.some((consent) => consent.buyerId === actor.buyerId && consent.status === "GRANTED")) {
    throw new CommerceChannelError("BUYER_AUTHORITY_UNAVAILABLE");
  }
}

/**
 * Execute only non-sensitive read commands over the linked WhatsApp channel.
 * Cart changes, quotes, sites, checkout and acceptance require a current
 * website secure-session step-up and are never executed from inbound text.
 */
export async function executeWhatsAppSharedCommerceCommand(
  db: PrismaClient,
  input: { senderE164: string; text: string },
): Promise<WhatsAppCommerceResult> {
  if (!sharedCommerceChannelsEnabled()) return { outcome: "handoff", reason: "BUYER_AUTHORITY_UNAVAILABLE" };
  const command = parseWhatsAppCommerceCommand(input.text);
  if (command.type === "UNSUPPORTED") return { outcome: "handoff", reason: "UNSUPPORTED_COMMAND" };
  try {
    const capability = command.type === "CATALOG" ? "CATALOGUE_READ"
      : command.type === "CART" ? "CART_READ"
      : command.type === "ORDERS" ? "ORDER_READ"
      : "CART_READ";
    const actor = await resolveWhatsAppCommerceActor(db, { senderE164: input.senderE164, capability });
    await assertWhatsAppChannelConsent(db, actor, input.senderE164);
    if (command.type === "STEP_UP_REQUIRED") {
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
