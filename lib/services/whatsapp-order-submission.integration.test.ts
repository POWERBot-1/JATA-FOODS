import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { createDbClient } from "../db";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";
import { lockWhatsAppAddress, revokeWhatsAppAddressConsent } from "./whatsapp-consent";
import { submitBuyerCartOrder, reviewBuyerCartOrder, submitBuyerCartOrderForLockedScope } from "./customer-buyer-order-submission";

const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const db = createDbClient();
const run = `wos_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
const savedEnv = { ...process.env };
const past = () => new Date(Date.now() - 60_000);
const CAPS = ["CATALOGUE_READ", "CART_READ", "CART_CHANGE", "ORDER_READ", "ORDER_SUBMIT"] as const;

let seq = 0;
const buyers: string[] = [];
const principals: string[] = [];
const phones: string[] = [];
const messageIds: string[] = [];
const ids = { category: `${run}_cat`, product: `${run}_p1`, product2: `${run}_p2`, location: `${run}_loc` };

type Fx = Awaited<ReturnType<typeof makeBuyer>>;

async function makeBuyer(opts: { caps?: readonly string[]; consent?: boolean; sites?: number; qty?: string } = {}) {
  const n = ++seq;
  const id = `${run}_b${n}`;
  const phone = `+2547${String(Date.now()).slice(-5)}${String(n).padStart(3, "0")}`;
  const token = randomBytes(32).toString("base64url");
  const f = { buyer: id, tenant: `${id}_t`, principal: `${id}_pr`, phone, token, membership: "", cart: "" };
  buyers.push(id); principals.push(f.principal); phones.push(phone);
  await db.buyer.create({ data: { id, legalName: `WOS ${n}`, businessType: "TEST", status: "ACTIVE" } });
  await db.commerceTenant.create({ data: { id: f.tenant, buyerId: id, status: "ACTIVE" } });
  await db.commercePrincipal.create({ data: { id: f.principal, kind: "CUSTOMER", status: "ACTIVE" } });
  await db.commerceSession.create({ data: { principalId: f.principal, tokenHash: createHash("sha256").update(token).digest("hex"),
    assurance: "OIDC_VERIFIED", authenticatedAt: past(), expiresAt: new Date(Date.now() + 3_600_000) } });
  await db.commerceWhatsAppIdentity.create({ data: { principalId: f.principal, phoneE164: phone, verifiedAt: past() } });
  const m = await db.buyerMembership.create({ data: { tenantId: f.tenant, buyerId: id, principalId: f.principal, status: "ACTIVE",
    role: "BUYER_BUYER", capabilities: [...(opts.caps ?? CAPS)] as never, approvedAt: past(), approvalRef: "wos-approved" } });
  f.membership = m.id;
  if (opts.consent !== false) {
    await db.messagingConsent.create({ data: { buyerId: id, channel: "WHATSAPP", address: phone, status: "GRANTED", capturedAt: new Date(), source: "WOS_TEST" } });
  }
  for (let i = 1; i <= (opts.sites ?? 1); i += 1) {
    await db.deliverySite.create({ data: { id: `${id}_s${i}`, buyerId: id, label: `Site ${i}`, county: "Nairobi", locality: "Kilimani", addressText: "Synthetic" } });
  }
  const cart = await db.buyerCart.create({ data: { tenantId: f.tenant, buyerId: id, principalId: f.principal, membershipId: m.id, status: "ACTIVE",
    lines: { create: { productId: ids.product, quantity: opts.qty ?? "2.000" } } } });
  f.cart = cart.id;
  return f;
}

async function say(f: Fx, text: string, id?: string) {
  const providerMessageId = id ?? `wamid.${run}.${++seq}`;
  messageIds.push(providerMessageId);
  await db.whatsAppInboundMessage.create({ data: { providerMessageId, fromE164: f.phone, kind: "text", text, providerTimestamp: new Date() } });
  return { id: providerMessageId, result: await processWhatsAppInboundMessage(db, { providerMessageId }) };
}
const responseOf = (r: Awaited<ReturnType<typeof say>>) => (r.result.outcome === "processed" ? r.result.response ?? "" : "");
async function review(f: Fx, site = "") {
  const r = await say(f, `CHECKOUT${site}`);
  const code = /CONFIRM (?:\d+ )?([A-F0-9]{8})/.exec(responseOf(r))?.[1];
  expect(code, responseOf(r)).toBeTruthy();
  return code!;
}
const orders = (f: Fx) => db.customerOrder.count({ where: { buyerId: f.buyer } });
const lineCount = (f: Fx) => db.buyerCartLine.count({ where: { cartId: f.cart } });

describe.skipIf(!enabled)("WhatsApp buyer order submission on disposable PostgreSQL", () => {
  beforeAll(async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    process.env.WHATSAPP_ORDER_SUBMISSION_ENABLED = "true";
    await db.productCategory.create({ data: { id: ids.category, name: `WOS ${run}`, slug: `wos-${run}` } });
    for (const [pid, sku] of [[ids.product, "A"], [ids.product2, "B"]]) {
      await db.product.create({ data: { id: pid, categoryId: ids.category, sku: `WOS-${sku}-${run}`, name: `WOS rice ${sku}`, baseUnit: "kg", storageType: "AMBIENT", status: "ACTIVE",
        prices: { create: { unitPrice: "250.00", currency: "KES", minimumQty: "1.000", isActive: true, validFrom: past() } } } });
    }
    await db.inventoryLocation.create({ data: { id: ids.location, name: `WOS ${run}`, locationType: "WAREHOUSE", county: "Nairobi", isActive: true } });
    for (const pid of [ids.product]) {
      await db.stockLot.create({ data: { productId: pid, locationId: ids.location, lotCode: `WOS-${pid}`, stockOwnerType: "JATA", status: "AVAILABLE",
        quantityReceived: "20.000", quantityAvailable: "20.000", qualityReleasedAt: past(), qualityReleasedByStaffUserId: "synthetic", qualityReleaseReference: "wos" } });
    }
  });

  afterAll(async () => {
    await db.auditEvent.deleteMany({ where: { action: "BUYER_ORDER_SUBMITTED", metadata: { path: ["tenantId"], string_starts_with: run } } });
    await db.idempotencyRecord.deleteMany({ where: { scope: "buyer.order.submit.v1", response: { path: ["orderNumber"], string_starts_with: "JAT-" }, createdAt: { gte: past() } } }).catch(() => undefined);
    await db.customerOrder.deleteMany({ where: { buyerId: { in: buyers } } });
    await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: messageIds } } });
    await db.whatsAppConversation.deleteMany({ where: { senderE164: { in: phones } } });
    await db.buyerCart.deleteMany({ where: { buyerId: { in: buyers } } });
    await db.messagingConsent.deleteMany({ where: { buyerId: { in: buyers } } });
    await db.deliverySite.deleteMany({ where: { buyerId: { in: buyers } } });
    await db.buyerMembership.deleteMany({ where: { buyerId: { in: buyers } } });
    await db.commerceWhatsAppIdentity.deleteMany({ where: { principalId: { in: principals } } });
    await db.commerceSession.deleteMany({ where: { principalId: { in: principals } } });
    await db.commercePrincipal.deleteMany({ where: { id: { in: principals } } });
    await db.commerceTenant.deleteMany({ where: { buyerId: { in: buyers } } });
    await db.buyer.deleteMany({ where: { id: { in: buyers } } });
    await db.stockLot.deleteMany({ where: { productId: { in: [ids.product, ids.product2] } } });
    await db.productPrice.deleteMany({ where: { productId: { in: [ids.product, ids.product2] } } });
    await db.product.deleteMany({ where: { id: { in: [ids.product, ids.product2] } } });
    await db.productCategory.deleteMany({ where: { id: ids.category } });
    await db.inventoryLocation.deleteMany({ where: { id: ids.location } });
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    await db.$disconnect();
  });

  it("reviews then submits a PENDING_APPROVAL order with server-side prices and no side effects", async () => {
    const f = await makeBuyer();
    const reviewMsg = await say(f, "checkout");
    expect(responseOf(reviewMsg)).toContain("Total: KES 500.00");
    expect(await orders(f)).toBe(0);
    const code = /CONFIRM 1 ([A-F0-9]{8})/.exec(responseOf(reviewMsg))![1];
    const done = await say(f, `confirm 1 ${code.toLowerCase()}`);
    expect(responseOf(done)).toMatch(/Order received: JAT-W-[A-F0-9]{12}\. Status: PENDING APPROVAL/);
    const order = await db.customerOrder.findFirstOrThrow({ where: { buyerId: f.buyer }, include: { lines: true } });
    expect(order).toMatchObject({ status: "PENDING_APPROVAL", currency: "KES", deliverySiteId: `${f.buyer}_s1` });
    expect(order.total.toFixed(2)).toBe("500.00");
    expect(order.deliveryFee.toFixed(2)).toBe("0.00");
    expect(order.lines).toHaveLength(1);
    expect(order.lines[0]).toMatchObject({ productId: ids.product, fulfilmentMode: "JATA_STOCK" });
    expect(order.lines[0].unitPrice.toFixed(2)).toBe("250.00");
    expect(await lineCount(f)).toBe(0);
    // Boundary: no stock decrement/reservation, payment, procurement, delivery or outbound message.
    const lot = await db.stockLot.findFirstOrThrow({ where: { productId: ids.product } });
    expect(lot.quantityAvailable.toFixed(3)).toBe("20.000");
    expect(await db.stockReservation.count({ where: { orderLine: { orderId: order.id } } })).toBe(0);
    expect(await db.payment.count({ where: { orderId: order.id } })).toBe(0);
    expect(await db.purchaseOrder.count({ where: { customerOrderId: order.id } })).toBe(0);
    expect(await db.delivery.count({ where: { orderId: order.id } })).toBe(0);
    expect(await db.outboxEvent.count({ where: { aggregateId: order.id } })).toBe(0);
    expect(await db.auditEvent.count({ where: { action: "BUYER_ORDER_SUBMITTED", entityId: order.id } })).toBe(1);
  });

  it("is idempotent for duplicate and replayed webhooks", async () => {
    const f = await makeBuyer();
    const code = await review(f);
    const first = await say(f, `CONFIRM 1 ${code}`);
    expect(responseOf(first)).toContain("Order received");
    // Same provider message re-delivered: processor reports duplicate.
    await expect(processWhatsAppInboundMessage(db, { providerMessageId: first.id })).resolves.toEqual({ outcome: "duplicate" });
    // Advance the order after submission, then simulate a crash replay. The response
    // must reflect the persisted lifecycle state rather than the original submit state.
    const originalOrder = await db.customerOrder.findFirstOrThrow({ where: { buyerId: f.buyer } });
    await db.customerOrder.update({ where: { id: originalOrder.id }, data: { status: "CONFIRMED" } });
    await db.whatsAppInboundMessage.update({ where: { providerMessageId: first.id }, data: { processedAt: null } });
    const replay = await processWhatsAppInboundMessage(db, { providerMessageId: first.id });
    expect(replay.outcome === "processed" && replay.response).toContain("Order already received");
    expect(replay.outcome === "processed" && replay.response).toContain("Status: CONFIRMED");
    // A new message with the same code after submission finds an empty cart.
    const second = await say(f, `CONFIRM 1 ${code}`);
    expect(responseOf(second)).toContain("cart is empty");
    expect(await orders(f)).toBe(1);
  });

  it("creates exactly one order under concurrent confirmations (WhatsApp x2 and website)", async () => {
    const f = await makeBuyer();
    const code = await review(f);
    const m1 = `wamid.${run}.c1`, m2 = `wamid.${run}.c2`;
    messageIds.push(m1, m2);
    await db.whatsAppInboundMessage.createMany({ data: [m1, m2].map((providerMessageId) => ({ providerMessageId, fromE164: f.phone, kind: "text", text: `CONFIRM 1 ${code}`, providerTimestamp: new Date() })) });
    const web = submitBuyerCartOrder(db, f.token, { tenantId: f.tenant, requestKey: `web_${randomUUID().replaceAll("-", "")}`, siteNumber: 1, confirmationCode: code });
    const settled = await Promise.allSettled([
      processWhatsAppInboundMessage(db, { providerMessageId: m1 }),
      processWhatsAppInboundMessage(db, { providerMessageId: m2 }),
      web,
    ]);
    expect(settled.some((s) => s.status === "fulfilled")).toBe(true);
    expect(await orders(f)).toBe(1);
    expect(await lineCount(f)).toBe(0);
    expect((await db.buyerCart.findUniqueOrThrow({ where: { id: f.cart } })).version).toBe(1);
  });

  it("rejects price tampering: message-supplied values, stale review and changed server price", async () => {
    const f = await makeBuyer();
    const code = await review(f);
    for (const text of [`CONFIRM 1 ${code} TOTAL 1`, `CONFIRM 1 ${code} PRICE=1`, `CONFIRM 1 ${code} BUYER ${f.buyer}`, "CONFIRM 1 NOTACODE1", "ORDER SUBMIT 1"]) {
      const r = await say(f, text);
      expect(r.result.outcome).toBe("handoff");
    }
    expect(await orders(f)).toBe(0);
    const wrong = await say(f, `CONFIRM 1 ${code === "AAAAAAAA" ? "BBBBBBBB" : "AAAAAAAA"}`);
    expect(responseOf(wrong)).toContain("No order was placed");
    // Server price changes after review -> confirmation no longer matches.
    const price = await db.productPrice.findFirstOrThrow({ where: { productId: ids.product } });
    await db.productPrice.update({ where: { id: price.id }, data: { unitPrice: "100.00" } });
    try {
      const stale = await say(f, `CONFIRM 1 ${code}`);
      expect(responseOf(stale)).toContain("changed since the review");
      expect(await orders(f)).toBe(0);
      const fresh = await review(f);
      await say(f, `CONFIRM 1 ${fresh}`);
      const order = await db.customerOrder.findFirstOrThrow({ where: { buyerId: f.buyer } });
      expect(order.total.toFixed(2)).toBe("200.00");
    } finally {
      await db.productPrice.update({ where: { id: price.id }, data: { unitPrice: "250.00" } });
    }
  });

  it("uses a buyer-specific server price and refuses invalid products or quantities", async () => {
    const f = await makeBuyer();
    const special = await db.productPrice.create({ data: { productId: ids.product, buyerId: f.buyer, unitPrice: "200.00", currency: "KES", minimumQty: "1.000", isActive: true, validFrom: past() } });
    try {
      expect(responseOf(await say(f, "CHECKOUT"))).toContain("Total: KES 400.00");
    } finally { await db.productPrice.delete({ where: { id: special.id } }); }

    const cases: Array<[string, () => Promise<void>, () => Promise<void>]> = [
      ["inactive product", () => db.product.update({ where: { id: ids.product }, data: { status: "DRAFT" } }).then(() => undefined), () => db.product.update({ where: { id: ids.product }, data: { status: "ACTIVE" } }).then(() => undefined)],
      ["unpriced product", () => db.productPrice.updateMany({ where: { productId: ids.product, buyerId: null }, data: { isActive: false } }).then(() => undefined), () => db.productPrice.updateMany({ where: { productId: ids.product, buyerId: null }, data: { isActive: true } }).then(() => undefined)],
      ["below minimum quantity", () => db.productPrice.updateMany({ where: { productId: ids.product, buyerId: null }, data: { minimumQty: "5.000" } }).then(() => undefined), () => db.productPrice.updateMany({ where: { productId: ids.product, buyerId: null }, data: { minimumQty: "1.000" } }).then(() => undefined)],
      ["stock exhausted without supplier", () => db.stockLot.updateMany({ where: { productId: ids.product }, data: { quantityAvailable: "1.000" } }).then(() => undefined), () => db.stockLot.updateMany({ where: { productId: ids.product }, data: { quantityAvailable: "20.000" } }).then(() => undefined)],
    ];
    for (const [name, break_, fix] of cases) {
      await break_();
      try {
        const r = await say(f, "CHECKOUT");
        expect(responseOf(r), name).toMatch(/no longer available|not valid/);
        const confirm = await say(f, "CONFIRM 1 ABCDEF12");
        expect(responseOf(confirm), name).toMatch(/no longer available|not valid/);
      } finally { await fix(); }
    }
    // Product without any published source at all (no lots, no supplier offers).
    await db.buyerCartLine.deleteMany({ where: { cartId: f.cart } });
    await db.buyerCartLine.create({ data: { cartId: f.cart, productId: ids.product2, quantity: "1.000" } });
    expect(responseOf(await say(f, "CHECKOUT"))).toMatch(/no longer available/);
    // Empty cart
    await db.buyerCartLine.deleteMany({ where: { cartId: f.cart } });
    expect(responseOf(await say(f, "CHECKOUT"))).toContain("cart is empty");
    expect(await orders(f)).toBe(0);
  });

  it("requires an explicit site when several are active and never accepts a foreign or out-of-range site", async () => {
    const f = await makeBuyer({ sites: 2 });
    const other = await makeBuyer();
    expect(responseOf(await say(f, "CHECKOUT"))).toContain("Choose a delivery site");
    expect(responseOf(await say(f, "CHECKOUT 3"))).toContain("not available");
    await db.deliverySite.update({ where: { id: `${f.buyer}_s1` }, data: { isActive: false } });
    const code = await review(f, " 1");
    await say(f, `CONFIRM 1 ${code}`);
    const order = await db.customerOrder.findFirstOrThrow({ where: { buyerId: f.buyer } });
    expect(order.deliverySiteId).toBe(`${f.buyer}_s2`);
    expect(order.deliverySiteId).not.toContain(other.buyer);
    expect(await orders(other)).toBe(0);
  });

  it("fails closed on identity and membership defects with no order and no cart change", async () => {
    const defects: Array<[string, (f: Fx) => Promise<unknown>]> = [
      ["revoked link", (f) => db.commerceWhatsAppIdentity.updateMany({ where: { principalId: f.principal }, data: { revokedAt: new Date() } })],
      ["unlinked sender", (f) => db.commerceWhatsAppIdentity.deleteMany({ where: { principalId: f.principal } })],
      ["future-verified link", (f) => db.commerceWhatsAppIdentity.updateMany({ where: { principalId: f.principal }, data: { verifiedAt: new Date(Date.now() + 3_600_000) } })],
      ["revoked membership", (f) => db.buyerMembership.update({ where: { id: f.membership }, data: { status: "REVOKED", revokedAt: new Date() } })],
      ["suspended membership", (f) => db.buyerMembership.update({ where: { id: f.membership }, data: { status: "SUSPENDED", suspendedAt: new Date() } })],
      ["expired membership", (f) => db.buyerMembership.update({ where: { id: f.membership }, data: { expiresAt: new Date(Date.now() - 1000) } })],
      ["unapproved membership", (f) => db.buyerMembership.update({ where: { id: f.membership }, data: { status: "PENDING", approvedAt: null } })],
      ["missing approval reference", (f) => db.buyerMembership.update({ where: { id: f.membership }, data: { approvalRef: null } })],
      ["membership without ORDER_SUBMIT", (f) => db.buyerMembership.update({ where: { id: f.membership }, data: { capabilities: ["CART_READ", "ORDER_READ"] } })],
      ["suspended principal", (f) => db.commercePrincipal.update({ where: { id: f.principal }, data: { status: "SUSPENDED", suspendedAt: new Date() } })],
      ["inactive tenant", (f) => db.commerceTenant.update({ where: { id: f.tenant }, data: { status: "SUSPENDED" } })],
      ["inactive buyer", (f) => db.buyer.update({ where: { id: f.buyer }, data: { status: "SUSPENDED" } })],
      ["supplier-kind principal", (f) => db.commercePrincipal.update({ where: { id: f.principal }, data: { kind: "SUPPLIER" } })],
    ];
    for (const [name, apply] of defects) {
      const f = await makeBuyer();
      const code = await review(f);
      await apply(f);
      const r = await say(f, `CONFIRM 1 ${code}`);
      expect(r.result.outcome, name).toBe("handoff");
      expect(await orders(f), name).toBe(0);
      expect(await lineCount(f), name).toBe(1);
    }
  });

  it("refuses an ambiguous second eligible tenant even when only one grants ORDER_SUBMIT", async () => {
    const f = await makeBuyer();
    const code = await review(f);
    const b2 = `${run}_amb`;
    buyers.push(b2);
    await db.buyer.create({ data: { id: b2, legalName: "Amb", businessType: "TEST", status: "ACTIVE" } });
    await db.commerceTenant.create({ data: { id: `${b2}_t`, buyerId: b2, status: "ACTIVE" } });
    await db.buyerMembership.create({ data: { tenantId: `${b2}_t`, buyerId: b2, principalId: f.principal, status: "ACTIVE", role: "BUYER_BUYER",
      capabilities: ["CATALOGUE_READ"], approvedAt: past(), approvalRef: "amb" } });
    const r = await say(f, `CONFIRM 1 ${code}`);
    expect(r.result.outcome).toBe("handoff");
    expect(await orders(f)).toBe(0);
  });

  it("keeps order submission off unless both default-off flags are enabled", async () => {
    const f = await makeBuyer();
    process.env.WHATSAPP_ORDER_SUBMISSION_ENABLED = "false";
    try {
      const r = await say(f, "CHECKOUT");
      expect(responseOf(r)).toContain("open your JATA account");
      expect(await orders(f)).toBe(0);
      process.env.WHATSAPP_ORDER_SUBMISSION_ENABLED = "true";
      process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "false";
      const r2 = await say(f, "CHECKOUT");
      expect(r2.result.outcome).toBe("handoff");
    } finally {
      process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
      process.env.WHATSAPP_ORDER_SUBMISSION_ENABLED = "true";
    }
  });

  it("enforces consent and address opt-out before submission", async () => {
    const noConsent = await makeBuyer({ consent: false });
    expect((await say(noConsent, "CHECKOUT")).result.outcome).toBe("handoff");
    const revoked = await makeBuyer();
    const code = await review(revoked);
    await db.messagingConsent.updateMany({ where: { buyerId: revoked.buyer }, data: { status: "REVOKED" } });
    expect((await say(revoked, `CONFIRM 1 ${code}`)).result.outcome).toBe("handoff");
    const foreign = await makeBuyer();
    const other = await makeBuyer({ consent: false });
    // Consent of a different buyer for the same address does not authorize this buyer.
    await db.messagingConsent.create({ data: { buyerId: foreign.buyer, channel: "WHATSAPP", address: other.phone, status: "GRANTED", capturedAt: new Date(), source: "WOS_TEST" } });
    expect((await say(other, "CHECKOUT")).result.outcome).toBe("handoff");
    const stopped = await makeBuyer();
    const c2 = await review(stopped);
    await db.$transaction(async (tx) => { await lockWhatsAppAddress(tx, stopped.phone); await revokeWhatsAppAddressConsent(tx, stopped.phone, "WHATSAPP_INBOUND_OPT_OUT", new Date()); });
    expect((await say(stopped, `CONFIRM 1 ${c2}`)).result.outcome).toBe("handoff");
    for (const f of [noConsent, revoked, other, stopped]) expect(await orders(f)).toBe(0);
    await db.idempotencyRecord.deleteMany({ where: { scope: "whatsapp.consent.address-opt-out.v1" , key: createHash("sha256").update(`whatsapp.consent.address-opt-out.v1\0${stopped.phone}`).digest("hex") } });
  });

  it("serializes a STOP/consent revocation racing a CONFIRM: no order once revocation holds the address lock", async () => {
    const f = await makeBuyer();
    const code = await review(f);
    const id = `wamid.${run}.race`;
    messageIds.push(id);
    await db.whatsAppInboundMessage.create({ data: { providerMessageId: id, fromE164: f.phone, kind: "text", text: `CONFIRM 1 ${code}`, providerTimestamp: new Date() } });
    let pending: Promise<unknown> = Promise.resolve();
    await db.$transaction(async (tx) => {
      await lockWhatsAppAddress(tx, f.phone);
      pending = processWhatsAppInboundMessage(db, { providerMessageId: id });
      await new Promise((resolve) => setTimeout(resolve, 400));
      await revokeWhatsAppAddressConsent(tx, f.phone, "WHATSAPP_INBOUND_OPT_OUT", new Date());
    });
    await expect(pending).resolves.toMatchObject({ outcome: "handoff" });
    expect(await orders(f)).toBe(0);
    expect(await lineCount(f)).toBe(1);
    await db.idempotencyRecord.deleteMany({ where: { scope: "whatsapp.consent.address-opt-out.v1", key: createHash("sha256").update(`whatsapp.consent.address-opt-out.v1\0${f.phone}`).digest("hex") } });
  });

  it("isolates tenants: no cross-tenant order, cart, site, code or idempotency-key reuse", async () => {
    const a = await makeBuyer();
    const b = await makeBuyer({ qty: "3.000" });
    const codeB = await review(b);
    // A cannot use B's code (bound to B's cart/site/total).
    expect(responseOf(await say(a, `CONFIRM 1 ${codeB}`))).toContain("No order was placed");
    expect(await orders(a)).toBe(0);
    expect(await lineCount(b)).toBe(1);
    // Same request key in two tenants creates two independent orders.
    const scopeFor = async (f: Fx) => ({ tenantId: f.tenant, buyerId: f.buyer, principalId: f.principal, membershipId: f.membership, now: new Date() });
    const codeA = await review(a);
    const key = `shared-key-${run}`;
    const ra = await db.$transaction((tx) => scopeFor(a).then((s) => submitBuyerCartOrderForLockedScope(tx, s, { channel: "WHATSAPP", requestKey: key, siteNumber: 1, confirmationCode: codeA })));
    const rb = await db.$transaction((tx) => scopeFor(b).then((s) => submitBuyerCartOrderForLockedScope(tx, s, { channel: "WHATSAPP", requestKey: key, siteNumber: 1, confirmationCode: codeB })));
    expect(ra.orderNumber).not.toBe(rb.orderNumber);
    expect((await db.customerOrder.findUniqueOrThrow({ where: { id: ra.orderId } })).buyerId).toBe(a.buyer);
    expect((await db.customerOrder.findUniqueOrThrow({ where: { id: rb.orderId } })).total.toFixed(2)).toBe("750.00");
    // Replaying A's key with B's confirmation is a conflict, never B's order.
    await expect(db.$transaction((tx) => scopeFor(a).then((s) => submitBuyerCartOrderForLockedScope(tx, s, { channel: "WHATSAPP", requestKey: key, siteNumber: 1, confirmationCode: codeB }))))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    // Orders listing stays buyer scoped.
    expect(responseOf(await say(a, "ORDERS"))).not.toContain(rb.orderNumber);
  });

  it("rolls back every write when a later step fails", async () => {
    const f = await makeBuyer();
    const code = await review(f);
    const id = `wamid.${run}.rollback`;
    messageIds.push(id);
    await db.whatsAppInboundMessage.create({ data: { providerMessageId: id, fromE164: f.phone, kind: "text", text: `CONFIRM 1 ${code}`, providerTimestamp: new Date() } });
    // Pre-create the deterministic order number to force a unique violation AFTER the idempotency claim.
    const key = createHash("sha256").update(["WHATSAPP", f.tenant, f.principal, id].join("\0")).digest("hex");
    const blocker = await makeBuyer({ qty: "1.000" });
    await db.customerOrder.create({ data: { orderNumber: `JAT-W-${key.slice(0, 12).toUpperCase()}`, buyerId: blocker.buyer, deliverySiteId: `${blocker.buyer}_s1`, status: "PENDING_APPROVAL", subtotal: "1.00", total: "1.00" } });
    await expect(processWhatsAppInboundMessage(db, { providerMessageId: id })).rejects.toBeTruthy();
    expect(await orders(f)).toBe(0);
    expect(await lineCount(f)).toBe(1);
    expect((await db.buyerCart.findUniqueOrThrow({ where: { id: f.cart } })).version).toBe(0);
    expect(await db.idempotencyRecord.count({ where: { scope: "buyer.order.submit.v1", key } })).toBe(0);
    expect(await db.auditEvent.count({ where: { action: "BUYER_ORDER_SUBMITTED", metadata: { path: ["principalId"], equals: f.principal } } })).toBe(0);
    expect((await db.whatsAppInboundMessage.findUniqueOrThrow({ where: { providerMessageId: id } })).processedAt).toBeNull();
  });

  it("gives WhatsApp buyer-only privileges: approvals, management, procurement, stock and dispatch are not commands", async () => {
    const f = await makeBuyer({ caps: [...CAPS, "PURCHASE_APPROVE", "SITE_MANAGE", "BUYER_MEMBER_MANAGE"] });
    for (const text of ["APPROVE JAT-W-1234", "ADD MEMBER +254700000000", "SITES", "RESERVE 5 SKU", "DECREMENT STOCK", "DISPATCH JAT-W-1234", "PO CREATE", "PAY JAT-W-1234", "ADD SKU 1"]) {
      const r = await say(f, text);
      expect(["handoff", "processed"]).toContain(r.result.outcome);
      if (r.result.outcome === "processed") expect(r.result.response).toContain("open your JATA account");
    }
    expect(await orders(f)).toBe(0);
    expect(await db.stockReservation.count({ where: { tenantId: f.tenant } })).toBe(0);
    expect(await db.buyerMembership.count({ where: { tenantId: f.tenant } })).toBe(1);
    expect(await lineCount(f)).toBe(1);
  });

  it("shares the same service with the website: review, submit, replay and conflicts", async () => {
    const f = await makeBuyer();
    const rv = await reviewBuyerCartOrder(db, f.token, { tenantId: f.tenant, siteNumber: null });
    expect(rv.total).toBe("500.00");
    const key = `web_${randomUUID().replaceAll("-", "")}`;
    const input = { tenantId: f.tenant, requestKey: key, siteNumber: null, confirmationCode: rv.confirmationCode };
    const first = await submitBuyerCartOrder(db, f.token, input);
    expect(first).toMatchObject({ status: "PENDING_APPROVAL", total: "500.00", replayed: false });
    expect(await submitBuyerCartOrder(db, f.token, input)).toMatchObject({ orderId: first.orderId, replayed: true });
    await db.customerOrder.update({ where: { id: first.orderId }, data: { status: "CONFIRMED" } });
    expect(await submitBuyerCartOrder(db, f.token, input)).toMatchObject({ orderId: first.orderId, status: "CONFIRMED", replayed: true });
    await expect(submitBuyerCartOrder(db, f.token, { ...input, confirmationCode: "AAAAAAAA" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(submitBuyerCartOrder(db, f.token, { ...input, tenantId: "other-tenant", requestKey: `web_${randomUUID().replaceAll("-", "")}` })).rejects.toBeTruthy();
    await db.buyerMembership.update({ where: { id: f.membership }, data: { capabilities: ["CART_READ"] } });
    await expect(submitBuyerCartOrder(db, f.token, { ...input, requestKey: `web_${randomUUID().replaceAll("-", "")}` })).rejects.toBeTruthy();
    expect(await orders(f)).toBe(1);
  });

  it("returns Prisma-typed decimals only (no float drift) for fractional quantities", async () => {
    const f = await makeBuyer({ qty: "1.333" });
    const r = await say(f, "CHECKOUT");
    expect(responseOf(r)).toContain(`Total: KES ${new Prisma.Decimal("1.333").mul("250").toDecimalPlaces(2).toFixed(2)}`);
  });
});
