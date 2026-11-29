import { randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { listMarketplaceProducts } from "./marketplace-catalogue";
import { persistBuyerQuote } from "./persist-buyer-quote";
import { convertAcceptedQuoteToOrder } from "./convert-buyer-quote-to-order";
import { BuyerIdentityUnavailableError, resolveBuyerIdentity } from "./buyer-identity";

interface BasketLine {
  productId: string;
  sku: string;
  name: string;
  quantityMilli: number;
}

function readBasket(value: Prisma.JsonValue): BasketLine[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, Prisma.JsonValue>;
    if (typeof row.productId !== "string" || typeof row.sku !== "string" ||
        typeof row.name !== "string" || typeof row.quantityMilli !== "number" ||
        !Number.isSafeInteger(row.quantityMilli) || row.quantityMilli <= 0) return [];
    return [{ productId: row.productId, sku: row.sku, name: row.name, quantityMilli: row.quantityMilli }];
  });
}

function formatQuantity(milli: number): string {
  return (milli / 1000).toLocaleString("en-KE", { maximumFractionDigits: 3 });
}

function formatKes(minor: number): string {
  return `KES ${(minor / 100).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function parseQuantity(value: string): number | null {
  if (!/^\d{1,6}(?:\.\d{1,3})?$/.test(value)) return null;
  const milli = Math.round(Number(value) * 1000);
  return Number.isSafeInteger(milli) && milli > 0 && milli <= 1_000_000_000 ? milli : null;
}

function makeReference(prefix: string): string {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

async function markProcessed(db: Prisma.TransactionClient, id: string, now: Date) {
  await db.whatsAppInboundMessage.updateMany({
    where: { id, processedAt: null },
    data: { processedAt: now, processError: null },
  });
}

async function setHandoff(
  db: Prisma.TransactionClient,
  input: { senderE164: string; reason: string; inboundAt: Date; now: Date },
) {
  await db.whatsAppConversation.upsert({
    where: { senderE164: input.senderE164 },
    create: {
      senderE164: input.senderE164,
      state: "HUMAN_HANDOFF",
      basket: [],
      handoffReason: input.reason,
      lastInboundAt: input.inboundAt,
    },
    update: {
      state: "HUMAN_HANDOFF",
      handoffReason: input.reason,
      lastInboundAt: input.inboundAt,
    },
  });
}

export type WhatsAppConversationProcessResult =
  | { outcome: "processed"; response: string | null }
  | { outcome: "handoff"; reason: string }
  | { outcome: "duplicate" }
  | { outcome: "opted-out" };

/**
 * Deterministic, inbound-only WhatsApp buyer workflow.
 * It stores a response for a future approved sender; it never sends messages.
 * Quote publication and order fulfilment remain staff-controlled.
 */
async function processWhatsAppInboundMessageUnlocked(
  db: Prisma.TransactionClient,
  input: { providerMessageId: string; now?: Date },
): Promise<WhatsAppConversationProcessResult> {
  const now = input.now ?? new Date();
  const message = await db.whatsAppInboundMessage.findUnique({
    where: { providerMessageId: input.providerMessageId },
  });
  if (!message) throw new Error("WhatsApp inbound message was not durably ingested");
  if (message.processedAt) return { outcome: "duplicate" };
  if (message.requestsOptOut) {
    await markProcessed(db, message.id, now);
    return { outcome: "opted-out" };
  }
  if (message.kind !== "text" || !message.text?.trim()) {
    await markProcessed(db, message.id, now);
    return { outcome: "processed", response: null };
  }

  const contacts = await db.buyerContact.findMany({
    where: {
      phoneE164: message.fromE164,
      isActive: true,
      buyer: { status: "ACTIVE" },
    },
    select: {
      id: true,
      buyerId: true,
      isApprover: true,
      buyer: { select: { id: true, status: true } },
    },
    take: 2,
  });
  if (contacts.length !== 1) {
    const reason = contacts.length === 0 ? "UNMATCHED_BUYER_CONTACT" : "AMBIGUOUS_SHARED_PHONE";
    await setHandoff(db, { senderE164: message.fromE164, reason, inboundAt: message.providerTimestamp, now });
    await markProcessed(db, message.id, now);
    return { outcome: "handoff", reason };
  }

  const contact = contacts[0];
  const consents = await db.messagingConsent.findMany({
    where: { channel: "WHATSAPP", address: message.fromE164 },
    select: { buyerId: true, status: true },
  });
  if (consents.some((consent) => consent.status === "REVOKED") ||
      !consents.some((consent) => consent.buyerId === contact.buyerId && consent.status === "GRANTED")) {
    const reason = "WHATSAPP_CONSENT_NOT_GRANTED_OR_REVOKED";
    await setHandoff(db, { senderE164: message.fromE164, reason, inboundAt: message.providerTimestamp, now });
    await markProcessed(db, message.id, now);
    return { outcome: "handoff", reason };
  }

  const conversation = await db.whatsAppConversation.upsert({
    where: { senderE164: message.fromE164 },
    create: {
      senderE164: message.fromE164,
      buyerId: contact.buyerId,
      buyerContactId: contact.id,
      state: "AUTOMATED",
      basket: [],
      lastInboundAt: message.providerTimestamp,
    },
    update: { lastInboundAt: message.providerTimestamp },
  });

  if (conversation.state === "HUMAN_HANDOFF" || conversation.state === "CLOSED" ||
      conversation.buyerId !== contact.buyerId || conversation.buyerContactId !== contact.id) {
    if (conversation.state !== "HUMAN_HANDOFF") {
      await db.whatsAppConversation.update({
        where: { id: conversation.id },
        data: { state: "HUMAN_HANDOFF", handoffReason: "CONVERSATION_REQUIRES_STAFF_REVIEW" },
      });
    }
    await markProcessed(db, message.id, now);
    return { outcome: "handoff", reason: conversation.handoffReason ?? "HUMAN_HANDOFF_ACTIVE" };
  }

  // A matched phone and consent do not authenticate a buyer or authorize any
  // buyer-scoped catalogue, site, basket, quote, or order operation.
  try {
    await resolveBuyerIdentity();
  } catch (error) {
    if (!(error instanceof BuyerIdentityUnavailableError)) throw error;
    await db.whatsAppConversation.update({
      where: { senderE164: message.fromE164 },
      data: { state: "HUMAN_HANDOFF", handoffReason: "BUYER_AUTHORITY_UNAVAILABLE", lastResponse: null },
    });
    await markProcessed(db, message.id, now);
    return { outcome: "handoff", reason: "BUYER_AUTHORITY_UNAVAILABLE" };
  }

  const command = message.text.trim();
  const upper = command.toUpperCase();
  let response: string;

  if (upper === "HELP" || upper === "AGENT" || upper === "HUMAN") {
    await db.whatsAppConversation.update({
      where: { id: conversation.id },
      data: { state: "HUMAN_HANDOFF", handoffReason: "BUYER_REQUESTED_HUMAN_SUPPORT", lastResponse: null },
    });
    await markProcessed(db, message.id, now);
    return { outcome: "handoff", reason: "BUYER_REQUESTED_HUMAN_SUPPORT" };
  }

  const basket = readBasket(conversation.basket);

  if (/^CATALOG(?:\s+.{1,80})?$/i.test(command)) {
    const search = command.replace(/^CATALOG\s*/i, "").trim();
    const catalogue = await listMarketplaceProducts(db, { buyerId: contact.buyerId, search, pageSize: 8, now });
    response = catalogue.items.length
      ? catalogue.items.map((item) => `${item.sku} — ${item.name}: ${formatKes(Math.round(Number(item.price.unitPrice) * 100))}/${item.baseUnit} (min ${item.price.minimumQty})`).join("\n") + "\nReply ADD SKU quantity to add an item."
      : "No matching products are currently available. Try CATALOG with another search.";
  } else if (/^ADD\s+[A-Z0-9_-]{1,40}\s+\d{1,6}(?:\.\d{1,3})?$/i.test(command)) {
    const [, sku, quantityText] = command.match(/^ADD\s+([A-Z0-9_-]{1,40})\s+(\d{1,6}(?:\.\d{1,3})?)$/i)!;
    const quantityMilli = parseQuantity(quantityText);
    if (!quantityMilli) {
      response = "Quantity must be greater than zero, with up to 3 decimal places.";
    } else {
      const catalogue = await listMarketplaceProducts(db, { buyerId: contact.buyerId, search: sku, pageSize: 40, now });
      const product = catalogue.items.find((item) => item.sku.toUpperCase() === sku.toUpperCase());
      if (!product) {
        response = "That SKU is not currently available. Reply CATALOG to browse available products.";
      } else if (conversation.lastAppliedInboundMessageId === message.providerMessageId) {
        response = `This ${product.name} addition was already applied. Reply CART to review your basket.`;
      } else {
        const existing = basket.find((line) => line.productId === product.id);
        const nextBasket = existing
          ? basket.map((line) => line.productId === product.id
              ? { ...line, quantityMilli: line.quantityMilli + quantityMilli }
              : line)
          : [...basket, { productId: product.id, sku: product.sku, name: product.name, quantityMilli }];
        if (nextBasket.length > 40 || nextBasket.some((line) => !Number.isSafeInteger(line.quantityMilli) || line.quantityMilli > 1_000_000_000)) {
          response = "Basket limit reached. Remove an item or contact support.";
        } else {
          await db.whatsAppConversation.update({
            where: { id: conversation.id },
            data: {
              basket: nextBasket as unknown as Prisma.InputJsonValue,
              lastAppliedInboundMessageId: message.providerMessageId,
            },
          });
          response = `Added ${formatQuantity(quantityMilli)} ${product.baseUnit} ${product.name}. Reply CART to review or QUOTE to request a formal quote.`;
        }
      }
    }
  } else if (upper === "CART") {
    response = basket.length
      ? basket.map((line) => `${line.sku} — ${line.name}: ${formatQuantity(line.quantityMilli)}`).join("\n") + "\nReply QUOTE to request a formal quote."
      : "Your basket is empty. Reply CATALOG to browse.";
  } else if (upper === "SITES") {
    const sites = await db.deliverySite.findMany({
      where: { buyerId: contact.buyerId, isActive: true },
      select: { id: true, label: true, county: true, locality: true },
      orderBy: [{ label: "asc" }, { id: "asc" }],
      take: 20,
    });
    response = sites.length
      ? sites.map((site, index) => `${index + 1}. ${site.label} — ${site.locality}, ${site.county}`).join("\n") + "\nUse ACCEPT quote-number site-number after your quote is published."
      : "No active delivery sites are registered. Please contact support to add one.";
  } else if (upper === "QUOTE") {
    if (basket.length === 0) {
      response = "Your basket is empty. Reply CATALOG to browse.";
    } else {
      const quote = await persistBuyerQuote(db, {
        buyerId: contact.buyerId,
        requestedLines: basket.map((line) => ({ productId: line.productId, quantityMilli: line.quantityMilli })),
        deliveryFeeMinor: 0,
        discountMinor: 0,
        quoteNumber: makeReference("JQ"),
        idempotencyKey: message.providerMessageId,
        now,
      });
      response = `Quote ${quote.quoteNumber} has been created as a draft for staff review. It is not yet accepted or an order. We will make it available for your explicit confirmation after review.`;
      await db.whatsAppConversation.update({
        where: { id: conversation.id },
        data: {
          state: "HUMAN_HANDOFF",
          handoffReason: `QUOTE_REQUIRES_STAFF_PUBLICATION:${quote.quoteId}`,
          lastResponse: response,
        },
      });
      await markProcessed(db, message.id, now);
      return { outcome: "processed", response };
    }
  } else if (/^ACCEPT\s+[A-Z0-9-]{4,64}\s+[1-9]\d?$/.test(upper)) {
    if (!contact.isApprover) {
      response = "Only an authorised buyer approver can accept a quote. Please ask your registered approver or contact support.";
    } else {
      const [, quoteNumber, siteNumberText] = upper.match(/^ACCEPT\s+([A-Z0-9-]{4,64})\s+([1-9]\d?)$/)!;
      const quote = await db.quote.findFirst({
        where: { quoteNumber, buyerId: contact.buyerId, status: "SENT", validUntil: { gt: now } },
        select: { id: true, quoteNumber: true, total: true },
      });
      const sites = await db.deliverySite.findMany({
        where: { buyerId: contact.buyerId, isActive: true },
        select: { id: true },
        orderBy: [{ label: "asc" }, { id: "asc" }],
        take: 20,
      });
      const siteIndex = Number(siteNumberText) - 1;
      const site = sites[siteIndex];
      if (!quote || !site) {
        response = "Quote or delivery site could not be verified. Reply SITES or contact support.";
      } else {
        const order = await convertAcceptedQuoteToOrder(db, {
          buyerId: contact.buyerId,
          quoteId: quote.id,
          deliverySiteId: site.id,
          orderNumber: makeReference("JFO"),
          idempotencyKey: message.providerMessageId,
          now,
        });
        response = `Your explicit acceptance is recorded. Order ${order.orderNumber} is pending JATA operations approval. Total: ${order.currency} ${Number(order.total).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. No payment has been taken.`;
        await db.whatsAppConversation.update({
          where: { id: conversation.id },
          data: { basket: [], lastResponse: response, handoffReason: null, state: "AUTOMATED" },
        });
      }
    }
  } else {
    response = "Welcome to JATA FOODS. Reply CATALOG to browse, ADD SKU quantity to build a basket, CART to review, QUOTE to request a draft, SITES to view delivery locations, or HELP for a person.";
  }

  await db.whatsAppConversation.update({
    where: { id: conversation.id },
    data: { lastResponse: response },
  });
  await markProcessed(db, message.id, now);
  return { outcome: "processed", response };
}


/**
 * Serialize the complete inbound decision/mutation sequence for one E.164
 * sender. The transaction-scoped advisory lock and all processor reads/writes
 * share one PostgreSQL transaction. STOP ingestion acquires the same sender
 * lock, serializing consent revocation against normal commands. Serializable
 * conflicts retry the entire unit of work.
 */
export async function processWhatsAppInboundMessage(
  db: PrismaClient,
  input: { providerMessageId: string; now?: Date },
): Promise<WhatsAppConversationProcessResult> {
  const message = await db.whatsAppInboundMessage.findUnique({
    where: { providerMessageId: input.providerMessageId },
    select: { fromE164: true },
  });
  if (!message) throw new Error("WhatsApp inbound message was not durably ingested");

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${message.fromE164}, 0)) IS NULL`);
        return processWhatsAppInboundMessageUnlocked(tx, input);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034" && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("WhatsApp inbound transaction retry limit exceeded");
}
