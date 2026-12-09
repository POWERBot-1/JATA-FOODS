import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { channelCart, channelCatalogue, channelOrders, channelQuoteRequests, CommerceChannelError, requireWebsiteStepUp, resolveWebsiteCommerceActor, resolveWhatsAppCommerceActor } from "./commerce-channel";
import { parseWhatsAppCommerceCommand } from "./whatsapp-shared-commerce";
import { getBuyerCart } from "./customer-buyer-cart";
import { listBuyerMarketplaceProducts } from "./marketplace-catalogue";
import { processWhatsAppInboundMessage } from "./process-whatsapp-inbound-message";
import { unlinkCustomerWhatsApp } from "./customer-whatsapp-linking";

const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const db = createDbClient();
const run = `channel_${randomUUID().replaceAll("-", "")}`;
const ids = {
  buyer: `${run}_buyer`, tenant: `${run}_tenant`, principal: `${run}_principal`,
  otherPrincipal: `${run}_other`, category: `${run}_category`, product: `${run}_product`,
  location: `${run}_location`, site: `${run}_site`, order: `${run}_order`,
};
const sender = `+2547${String(Date.now()).slice(-8)}`;
const token = randomBytes(32).toString("base64url");
const tokenHash = createHash("sha256").update(token).digest("hex");
const savedEnv = { ...process.env };

describe.skipIf(!enabled)("shared website/WhatsApp commerce channel on disposable PostgreSQL", () => {
  beforeAll(async () => {
    await db.buyer.create({ data: { id: ids.buyer, legalName: "Shared channel buyer", businessType: "TEST", status: "ACTIVE" } });
    await db.commerceTenant.create({ data: { id: ids.tenant, buyerId: ids.buyer, status: "ACTIVE" } });
    await db.commercePrincipal.create({ data: { id: ids.principal, kind: "CUSTOMER", status: "ACTIVE" } });
    await db.commercePrincipal.create({ data: { id: ids.otherPrincipal, kind: "CUSTOMER", status: "ACTIVE" } });
    await db.commerceSession.create({ data: {
      principalId: ids.principal, tokenHash, assurance: "OIDC_VERIFIED",
      authenticatedAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 3_600_000),
    } });
    await db.commerceWhatsAppIdentity.create({ data: {
      principalId: ids.principal, phoneE164: sender, verifiedAt: new Date(Date.now() - 60_000),
    } });
    await db.buyerMembership.create({ data: {
      tenantId: ids.tenant, buyerId: ids.buyer, principalId: ids.principal,
      status: "ACTIVE", role: "BUYER_BUYER",
      capabilities: ["CATALOGUE_READ", "CART_READ", "CART_CHANGE", "QUOTE_REQUEST", "ORDER_READ", "ORDER_SUBMIT", "SITE_MANAGE"],
      approvedAt: new Date(Date.now() - 60_000), approvalRef: "integration-approved",
    } });
    await db.messagingConsent.create({ data: {
      buyerId: ids.buyer, channel: "WHATSAPP", address: sender, status: "GRANTED",
      capturedAt: new Date(), source: "INTEGRATION_TEST",
    } });
    await db.deliverySite.create({ data: {
      id: ids.site, buyerId: ids.buyer, label: "Shared kitchen", county: "Nairobi",
      locality: "Kilimani", addressText: "Synthetic test address",
    } });
    await db.productCategory.create({ data: { id: ids.category, name: `Channel ${run}`, slug: `channel-${run}` } });
    await db.product.create({ data: {
      id: ids.product, categoryId: ids.category, sku: `CHAN-${run}`, name: "Channel test rice",
      baseUnit: "kg", storageType: "AMBIENT", status: "ACTIVE",
      prices: { create: { unitPrice: "250.00", currency: "KES", minimumQty: "1.000", isActive: true, validFrom: new Date(Date.now() - 60_000) } },
    } });
    await db.inventoryLocation.create({ data: { id: ids.location, name: `Channel ${run}`, locationType: "WAREHOUSE", county: "Nairobi", isActive: true } });
    await db.stockLot.create({ data: {
      productId: ids.product, locationId: ids.location, lotCode: `CHAN-${run}`,
      stockOwnerType: "JATA", status: "AVAILABLE", quantityReceived: "20.000", quantityAvailable: "20.000",
      qualityReleasedAt: new Date(Date.now() - 60_000), qualityReleasedByStaffUserId: "synthetic-staff",
      qualityReleaseReference: "integration-quality-release",
    } });
    await db.customerOrder.create({ data: {
      id: ids.order, orderNumber: `JAT-${run.slice(-12).toUpperCase()}`, buyerId: ids.buyer,
      deliverySiteId: ids.site, status: "AWAITING_PAYMENT", currency: "KES",
      subtotal: "250.00", total: "250.00", confirmedAt: new Date(),
      lines: { create: { productId: ids.product, quantity: "1.000", unitPrice: "250.00", lineTotal: "250.00", fulfilmentMode: "JATA_STOCK" } },
    } });
  });

  afterAll(async () => {
    await db.customerOrder.deleteMany({ where: { buyerId: ids.buyer } });
    await db.stockLot.deleteMany({ where: { productId: ids.product } });
    await db.productPrice.deleteMany({ where: { productId: ids.product } });
    await db.product.deleteMany({ where: { id: ids.product } });
    await db.productCategory.deleteMany({ where: { id: ids.category } });
    await db.inventoryLocation.deleteMany({ where: { id: ids.location } });
    await db.deliverySite.deleteMany({ where: { buyerId: ids.buyer } });
    await db.messagingConsent.deleteMany({ where: { buyerId: ids.buyer, address: sender } });
    await db.buyerMembership.deleteMany({ where: { tenantId: ids.tenant } });
    await db.commerceWhatsAppIdentity.deleteMany({ where: { principalId: ids.principal } });
    await db.commerceSession.deleteMany({ where: { principalId: ids.principal } });
    await db.commercePrincipal.deleteMany({ where: { id: { in: [ids.principal, ids.otherPrincipal] } } });
    await db.commerceTenant.deleteMany({ where: { id: ids.tenant } });
    await db.buyer.deleteMany({ where: { id: ids.buyer } });
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    await db.$disconnect();
  });

  it("uses the same buyer-scoped catalogue and cart on both channels", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const website = await resolveWebsiteCommerceActor(db, { sessionToken: token, tenantId: ids.tenant, capability: "CATALOGUE_READ" });
    const webCatalogue = await channelCatalogue(db, website, { search: "rice" });
    const waCatalogue = await db.$transaction(async (tx) => {
      const whatsapp = await resolveWhatsAppCommerceActor(tx, { senderE164: sender, capability: "CATALOGUE_READ" });
      expect(whatsapp).toMatchObject({ channel: "WHATSAPP", principalId: ids.principal, tenantId: ids.tenant, buyerId: ids.buyer });
      expect(whatsapp.websiteSessionToken).toBeNull();
      return channelCatalogue(tx, whatsapp, { search: "rice" });
    });
    expect(waCatalogue).toEqual(webCatalogue);
    expect(waCatalogue.items[0]).toMatchObject({ sku: `CHAN-${run}`, price: { unitPrice: "250", currency: "KES" } });

    await db.buyerCart.create({ data: { tenantId: ids.tenant, buyerId: ids.buyer, principalId: ids.principal,
      membershipId: (await db.buyerMembership.findFirstOrThrow({ where: { tenantId: ids.tenant, principalId: ids.principal } })).id,
      status: "ACTIVE", lines: { create: { productId: ids.product, quantity: "2.000" } } } });
    const webCart = await channelCart(db, website);
    const waCart = await db.$transaction(async (tx) => {
      const whatsapp = await resolveWhatsAppCommerceActor(tx, { senderE164: sender, capability: "CART_READ" });
      return channelCart(tx, whatsapp);
    });
    expect(waCart).toEqual(webCart);
    expect(waCart.lines[0]).toMatchObject({ productId: ids.product, quantity: 2, unitPrice: 250, lineTotal: 500 });
    await db.buyerCart.deleteMany({ where: { tenantId: ids.tenant } });
  });

  it("serves order tracking from the same buyer scope and rejects unknown orders", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    await db.$transaction(async (tx) => {
      const actor = await resolveWhatsAppCommerceActor(tx, { senderE164: sender, capability: "ORDER_READ" });
      const orders = await channelOrders(tx, actor);
      const list = Array.isArray(orders) ? orders : [orders];
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ status: "AWAITING_PAYMENT", total: "250.00", currency: "KES" });
      await expect(channelOrders(tx, actor, "JAT-NOT-REAL")).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
    expect(await db.customerOrder.count({ where: { buyerId: ids.buyer } })).toBe(1);
    expect(await db.stockMovement.count({ where: { lot: { productId: ids.product } } })).toBe(0);
  });

  it("blocks mutations over WhatsApp and never mints authority from the link", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const actor = await db.$transaction((tx) => resolveWhatsAppCommerceActor(tx, { senderE164: sender, capability: "CART_READ" }));
    expect(() => requireWebsiteStepUp(actor)).toThrow(CommerceChannelError);
    expect(actor.websiteSessionToken).toBeNull();
    for (const text of ["ADD SKU 1", "QUOTE", "SITES", "ACCEPT JQ-123 1", "CHECKOUT"]) {
      expect(parseWhatsAppCommerceCommand(text).type).toBe("STEP_UP_REQUIRED");
    }
    expect(await db.buyerCart.count({ where: { tenantId: ids.tenant } })).toBe(0);
    expect(await db.buyerQuoteRequest.count({ where: { tenantId: ids.tenant } })).toBe(0);
  });

  it("refuses a second eligible tenant rather than choosing one for WhatsApp", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const secondBuyer = `${run}_buyer2`, secondTenant = `${run}_tenant2`;
    await db.buyer.create({ data: { id: secondBuyer, legalName: "Second buyer", businessType: "TEST", status: "ACTIVE" } });
    await db.commerceTenant.create({ data: { id: secondTenant, buyerId: secondBuyer, status: "ACTIVE" } });
    await db.buyerMembership.create({ data: {
      tenantId: secondTenant, buyerId: secondBuyer, principalId: ids.principal,
      status: "ACTIVE", role: "BUYER_BUYER", capabilities: ["CATALOGUE_READ"],
      approvedAt: new Date(), approvalRef: "integration-approved-2",
    } });
    try {
      await expect(db.$transaction((tx) => resolveWhatsAppCommerceActor(tx, { senderE164: sender, capability: "CATALOGUE_READ" })))
        .rejects.toMatchObject({ code: "BUYER_AUTHORITY_UNAVAILABLE" });
    } finally {
      await db.buyerMembership.deleteMany({ where: { tenantId: secondTenant } });
      await db.commerceTenant.deleteMany({ where: { id: secondTenant } });
      await db.buyer.deleteMany({ where: { id: secondBuyer } });
    }
  });

  it("refuses linked WhatsApp reads after address opt-out or buyer-consent revocation", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const messageId = `wamid.${run}.consent`;
    await db.whatsAppInboundMessage.create({ data: {
      providerMessageId: messageId, fromE164: sender, kind: "text", text: "CART", providerTimestamp: new Date(),
    } });
    try {
      await db.messagingConsent.update({ where: { buyerId_channel_address: { buyerId: ids.buyer, channel: "WHATSAPP", address: sender } },
        data: { status: "REVOKED" } });
      await expect(processWhatsAppInboundMessage(db, { providerMessageId: messageId }))
        .resolves.toMatchObject({ outcome: "handoff" });
      await db.messagingConsent.update({ where: { buyerId_channel_address: { buyerId: ids.buyer, channel: "WHATSAPP", address: sender } },
        data: { status: "GRANTED" } });
      await db.whatsAppInboundMessage.update({ where: { providerMessageId: messageId }, data: { processedAt: null, processError: null } });
      const { whatsAppOptOutKey, WHATSAPP_OPT_OUT_SCOPE } = await import("./whatsapp-consent");
      const key = whatsAppOptOutKey(sender);
      await db.idempotencyRecord.create({ data: { scope: WHATSAPP_OPT_OUT_SCOPE, key, requestHash: key } });
      await expect(processWhatsAppInboundMessage(db, { providerMessageId: messageId }))
        .resolves.toMatchObject({ outcome: "handoff" });
      await db.idempotencyRecord.deleteMany({ where: { scope: WHATSAPP_OPT_OUT_SCOPE, key } });
      expect(await db.buyerCart.count({ where: { tenantId: ids.tenant } })).toBe(0);
    } finally {
      await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: messageId } });
      await db.whatsAppConversation.deleteMany({ where: { senderE164: sender } });
    }
  });

  it("serves linked WhatsApp reads through the existing inbound processor without mutations", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const membership = await db.buyerMembership.findFirstOrThrow({ where: { tenantId: ids.tenant, principalId: ids.principal } });
    await db.buyerCart.create({ data: { tenantId: ids.tenant, buyerId: ids.buyer, principalId: ids.principal,
      membershipId: membership.id, status: "ACTIVE", lines: { create: { productId: ids.product, quantity: "2.000" } } } });
    const messageIds = [`wamid.${run}.catalog`, `wamid.${run}.cart`, `wamid.${run}.orders`, `wamid.${run}.add`];
    await db.whatsAppInboundMessage.createMany({ data: [
      { providerMessageId: messageIds[0], fromE164: sender, kind: "text", text: "CATALOG rice", providerTimestamp: new Date() },
      { providerMessageId: messageIds[1], fromE164: sender, kind: "text", text: "CART", providerTimestamp: new Date() },
      { providerMessageId: messageIds[2], fromE164: sender, kind: "text", text: "ORDERS", providerTimestamp: new Date() },
      { providerMessageId: messageIds[3], fromE164: sender, kind: "text", text: `ADD CHAN-${run} 1`, providerTimestamp: new Date() },
    ] });
    try {
      const catalog = await processWhatsAppInboundMessage(db, { providerMessageId: messageIds[0] });
      expect(catalog).toMatchObject({ outcome: "processed" });
      if (catalog.outcome === "processed") expect(catalog.response).toContain(`CHAN-${run}`);
      const cart = await processWhatsAppInboundMessage(db, { providerMessageId: messageIds[1] });
      expect(cart).toMatchObject({ outcome: "processed" });
      if (cart.outcome === "processed") expect(cart.response).toContain("2 kg");
      const orders = await processWhatsAppInboundMessage(db, { providerMessageId: messageIds[2] });
      expect(orders).toMatchObject({ outcome: "processed" });
      if (orders.outcome === "processed") expect(orders.response).toContain("AWAITING_PAYMENT");
      const add = await processWhatsAppInboundMessage(db, { providerMessageId: messageIds[3] });
      expect(add).toMatchObject({ outcome: "processed" });
      if (add.outcome === "processed") expect(add.response).toContain("open your JATA account");
      const conversation = await db.whatsAppConversation.findUniqueOrThrow({ where: { senderE164: sender } });
      expect(conversation).toMatchObject({ state: "AUTOMATED", handoffReason: null });
      expect(conversation.lastResponse).toContain("open your JATA account");
      expect(await db.buyerCartLine.count({ where: { cart: { tenantId: ids.tenant } } })).toBe(1);
      expect(await db.buyerQuoteRequest.count({ where: { tenantId: ids.tenant } })).toBe(0);
      expect(await db.stockMovement.count({ where: { lot: { productId: ids.product } } })).toBe(0);
    } finally {
      await db.whatsAppInboundMessage.deleteMany({ where: { providerMessageId: { in: messageIds } } });
      await db.whatsAppConversation.deleteMany({ where: { senderE164: sender } });
      await db.buyerCart.deleteMany({ where: { tenantId: ids.tenant } });
    }
  });


  it("rejects root Prisma clients for WhatsApp channel reads", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const actor = await db.$transaction((tx) =>
      resolveWhatsAppCommerceActor(tx, { senderE164: sender, capability: "CATALOGUE_READ" }),
    );
    await expect(channelCatalogue(db, actor, { search: "rice" })).rejects.toMatchObject({
      code: "INVALID_CHANNEL_CREDENTIAL",
    });
    await expect(channelCart(db, { ...actor, context: { ...actor.context, capabilities: ["CART_READ"] } }))
      .rejects.toMatchObject({ code: "INVALID_CHANNEL_CREDENTIAL" });
    await expect(channelOrders(db, { ...actor, context: { ...actor.context, capabilities: ["ORDER_READ"] } }))
      .rejects.toMatchObject({ code: "INVALID_CHANNEL_CREDENTIAL" });
    await expect(channelQuoteRequests(db, { ...actor, context: { ...actor.context, capabilities: ["ORDER_READ"] } }))
      .rejects.toMatchObject({ code: "INVALID_CHANNEL_CREDENTIAL" });
  });

  it("serializes a protected WhatsApp read before a concurrent identity unlink", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    let signalLocked!: () => void;
    let releaseRead!: () => void;
    const identityLocked = new Promise<void>((resolve) => { signalLocked = resolve; });
    const release = new Promise<void>((resolve) => { releaseRead = resolve; });

    const read = db.$transaction(async (tx) => {
      const actor = await resolveWhatsAppCommerceActor(tx, { senderE164: sender, capability: "CATALOGUE_READ" });
      signalLocked();
      await release;
      return channelCatalogue(tx, actor, { search: "rice" });
    }, { isolationLevel: "Serializable" });

    await identityLocked;
    const unlink = unlinkCustomerWhatsApp(db, token);
    // It must not finish while the commerce transaction retains FOR SHARE.
    const unlinkedBeforeReadCommitted = await Promise.race([
      unlink.then(() => true, () => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
    ]);
    expect(unlinkedBeforeReadCommitted).toBe(false);
    releaseRead();

    const catalogue = await read;
    expect(catalogue.items[0]).toMatchObject({ sku: `CHAN-${run}` });
    await expect(unlink).resolves.toBe(1);
    await expect(db.$transaction((tx) =>
      resolveWhatsAppCommerceActor(tx, { senderE164: sender, capability: "CATALOGUE_READ" }),
    )).rejects.toMatchObject({ code: "WHATSAPP_LINK_REVOKED" });
  });

  it("keeps website authorization as the baseline for the same read", async () => {
    process.env.SHARED_COMMERCE_CHANNELS_ENABLED = "true";
    const direct = await listBuyerMarketplaceProducts(db, { tenantId: ids.tenant, sessionToken: token, search: "rice" });
    const websiteActor = await resolveWebsiteCommerceActor(db, { sessionToken: token, tenantId: ids.tenant, capability: "CATALOGUE_READ" });
    expect(() => requireWebsiteStepUp(websiteActor)).toThrow(CommerceChannelError);
    const viaChannel = await channelCatalogue(db, websiteActor, { search: "rice" });
    expect(viaChannel).toEqual(direct);
    const cart = await getBuyerCart(db, token, ids.tenant);
    expect(cart).toEqual({ cartId: null, version: 0, lines: [] });
  });
});
