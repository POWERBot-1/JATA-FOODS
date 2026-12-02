import { createHash, randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, StaffAuthorization } from "./staff-authorization-transaction";
import { assertOfferCapacityLedger, lockOffers } from "./supplier-capacity";

export type ProcurementReviewDecision = "APPROVED" | "REJECTED";
export const PROCUREMENT_REVIEW_POLICY_VERSION = "2026-12-02.1";
const AVAILABILITY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const REASON_CODES = new Set([
  "PRICE_AND_TERMS_ACCEPTABLE", "SUPPLIER_COMPLIANCE_VERIFIED", "INCOMPLETE_OFFER",
  "SUPPLIER_COMPLIANCE_FAILURE", "PRICE_OR_QUANTITY_MISMATCH", "AVAILABILITY_UNVERIFIED", "OTHER",
]);

export interface ProcurementReviewInput {
  authorization: StaffAuthorization;
  selectionId: string;
  decision: ProcurementReviewDecision;
  reasonCode: string;
  explanation?: string;
}

export class ProcurementReviewRejectedError extends Error {
  constructor(readonly code: "UNAVAILABLE" | "CONFLICT" | "INVALID") {
    super("Procurement review could not be completed");
    this.name = "ProcurementReviewRejectedError";
  }
}

function money(value: Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(value.toString());
}

function hashSnapshot(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function normalizeSnapshot(selection: {
  id: string; requestId: string; offerId: string; tenantId: string; buyerId: string; principalId: string; membershipId: string;
  currency: string; subtotal: Prisma.Decimal; selectedAt: Date;
  request: { status: string; currency: string; tenantId: string; buyerId: string; principalId: string; membershipId: string; lines: Array<{ productId: string; productName: string; productSku: string; quantity: Prisma.Decimal; currency: string }> };
  offer: { status: string; currency: string; subtotal: Prisma.Decimal; validUntil: Date; supplierId: string;
    supplier: { status: string; foodSafetyVerified: boolean; foodSafetyEvidenceRef: string | null; foodSafetyVerifiedAt: Date | null; foodSafetyValidUntil: Date | null };
    lines: Array<{ productId: string; productName: string; productSku: string; quantity: Prisma.Decimal; unitPrice: Prisma.Decimal; lineTotal: Prisma.Decimal; minimumOrderQty: Prisma.Decimal; availableQuantity: Prisma.Decimal; currency: string; leadTimeHours: number | null;
      supplierProduct: { supplierId: string; productId: string; available: boolean; availableQuantity: Prisma.Decimal; minimumOrderQty: Prisma.Decimal; currency: string; coldChainCapable: boolean; lastAvailabilityConfirmedAt: Date | null; priceValidUntil: Date | null };
      product: { requiresColdChain: boolean; status: string };
    }>;
  };
}) {
  return {
    selection: { id: selection.id, requestId: selection.requestId, offerId: selection.offerId,
      tenantId: selection.tenantId, buyerId: selection.buyerId, principalId: selection.principalId, membershipId: selection.membershipId, currency: selection.currency,
      subtotal: selection.subtotal.toString(), selectedAt: selection.selectedAt.toISOString() },
    request: { status: selection.request.status, currency: selection.request.currency, tenantId: selection.request.tenantId,
      buyerId: selection.request.buyerId, principalId: selection.request.principalId, membershipId: selection.request.membershipId,
      lines: selection.request.lines.map((line) => ({ productId: line.productId, productName: line.productName,
        productSku: line.productSku, quantity: line.quantity.toString(), currency: line.currency }))
        .sort((a,b) => a.productId.localeCompare(b.productId)) },
    offer: { status: selection.offer.status, currency: selection.offer.currency,
      subtotal: selection.offer.subtotal.toString(), validUntil: selection.offer.validUntil.toISOString(),
      supplierId: selection.offer.supplierId, supplier: selection.offer.supplier,
      lines: selection.offer.lines.map((line) => ({ productId: line.productId, productName: line.productName,
        productSku: line.productSku, quantity: line.quantity.toString(), unitPrice: line.unitPrice.toString(),
        lineTotal: line.lineTotal.toString(), minimumOrderQty: line.minimumOrderQty.toString(),
        availableQuantity: line.availableQuantity.toString(), currency: line.currency, leadTimeHours: line.leadTimeHours,
        supplierProduct: { supplierId: line.supplierProduct.supplierId, productId: line.supplierProduct.productId,
          available: line.supplierProduct.available, availableQuantity: line.supplierProduct.availableQuantity.toString(),
          minimumOrderQty: line.supplierProduct.minimumOrderQty.toString(),
          currency: line.supplierProduct.currency, coldChainCapable: line.supplierProduct.coldChainCapable,
          lastAvailabilityConfirmedAt: line.supplierProduct.lastAvailabilityConfirmedAt?.toISOString() ?? null,
          priceValidUntil: line.supplierProduct.priceValidUntil?.toISOString() ?? null },
        requiresColdChain: line.product.requiresColdChain }))
        .sort((a,b) => a.productId.localeCompare(b.productId)) },
  };
}

export async function decideBuyerQuoteOffer(
  db: PrismaClient,
  input: ProcurementReviewInput,
): Promise<{ decisionId: string; decisionNumber: string; decision: ProcurementReviewDecision;
  selectionId: string; decidedAt: Date; snapshotHash: string; idempotent: boolean }> {
  if (!input || !input.selectionId || !["APPROVED", "REJECTED"].includes(input.decision) ||
      !REASON_CODES.has(input.reasonCode) ||
      (input.explanation !== undefined && (typeof input.explanation !== "string" || input.explanation.length > 500))) {
    throw new ProcurementReviewRejectedError("INVALID");
  }
  const normalizedExplanation = input.explanation?.trim() || null;

  try {
    return await db.$transaction(async (tx) => {
      const actor = await lockStaffAuthorization(tx, input.authorization, "PROCUREMENT_REVIEW");
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "BuyerQuoteOfferSelection" WHERE id = ${input.selectionId} FOR UPDATE
      `;
      if (!locked) throw new ProcurementReviewRejectedError("UNAVAILABLE");

      const selection = await tx.buyerQuoteOfferSelection.findUnique({
        where: { id: input.selectionId },
        include: {
          request: { include: { lines: true, membership: true, cart: true, buyer: true, tenant: true, principal: true } },
          offer: { include: { supplier: true, lines: { include: { supplierProduct: true, product: true } } } },
        },
      });
      if (!selection) throw new ProcurementReviewRejectedError("UNAVAILABLE");

      const existing = await tx.procurementReviewDecision.findUnique({ where: { selectionId: selection.id } });
      if (existing) {
        if (existing.decision === input.decision && existing.reasonCode === input.reasonCode &&
            (existing.explanation ?? null) === normalizedExplanation) {
          return { decisionId: existing.id, decisionNumber: existing.decisionNumber, decision: existing.decision,
            selectionId: selection.id, decidedAt: existing.decidedAt, snapshotHash: existing.snapshotHash, idempotent: true };
        }
        throw new ProcurementReviewRejectedError("CONFLICT");
      }
      // Rejection is a control outcome, not an assertion that the offer is eligible.
      // Keep linkage and pending-state checks common, but apply commercial eligibility
      // gates only to approval so staff can reject expired/non-compliant/incomplete offers.
      if (selection.status !== "PENDING_REVIEW" || selection.requestId !== selection.request.id ||
          selection.offerId !== selection.offer.id || selection.offer.requestId !== selection.requestId ||
          selection.tenantId !== selection.request.tenantId || selection.buyerId !== selection.request.buyerId ||
          selection.principalId !== selection.request.principalId || selection.membershipId !== selection.request.membershipId ||
          selection.request.membership.id !== selection.request.membershipId ||
          selection.request.membership.tenantId !== selection.request.tenantId ||
          selection.request.membership.buyerId !== selection.request.buyerId ||
          selection.request.membership.principalId !== selection.request.principalId ||
          selection.request.cart.id !== selection.request.cartId ||
          selection.request.cart.tenantId !== selection.request.tenantId ||
          selection.request.cart.buyerId !== selection.request.buyerId ||
          selection.request.cart.principalId !== selection.request.principalId ||
          selection.request.cart.membershipId !== selection.request.membershipId) {
        throw new ProcurementReviewRejectedError("UNAVAILABLE");
      }

      const decidedAt = await assertStaffAuthorizationFresh(tx, actor);
      const offer = selection.offer;
      const supplier = offer.supplier;
      if (input.decision === "APPROVED") {
        if (offer.status !== "SUBMITTED" || offer.validUntil <= decidedAt ||
            supplier.status !== "APPROVED" || !supplier.foodSafetyVerified ||
            !supplier.foodSafetyEvidenceRef || !supplier.foodSafetyVerifiedAt || !supplier.foodSafetyValidUntil ||
            supplier.foodSafetyVerifiedAt > decidedAt || supplier.foodSafetyValidUntil <= decidedAt ||
            offer.currency !== "KES" || selection.currency !== "KES" || selection.request.currency !== "KES" ||
            selection.request.status === "WITHDRAWN" || selection.request.status === "CLOSED" ||
            selection.request.membership.status !== "ACTIVE" || selection.request.membership.suspendedAt ||
            selection.request.membership.revokedAt ||
            (selection.request.membership.expiresAt && selection.request.membership.expiresAt <= decidedAt) ||
            !selection.request.membership.approvedAt || selection.request.membership.approvedAt > decidedAt ||
            selection.request.tenant.status !== "ACTIVE" || selection.request.buyer.status !== "ACTIVE" ||
            selection.request.principal.kind !== "CUSTOMER" || selection.request.principal.status !== "ACTIVE" ||
            selection.request.principal.suspendedAt || selection.request.principal.revokedAt) {
          throw new ProcurementReviewRejectedError("UNAVAILABLE");
        }

        // Approval is conditional on the current, locked capacity ledger, not the
        // supplier's stale offer-time quantity snapshot.
        const supplierProductIds = offer.lines.map((line) => line.supplierProduct.id);
        await lockOffers(tx, supplierProductIds);
        const capacityBySupplierProduct = new Map<string, Prisma.Decimal>();
        for (const supplierProductId of [...new Set(supplierProductIds)].sort()) {
          const capacity = await assertOfferCapacityLedger(tx, supplierProductId);
          capacityBySupplierProduct.set(supplierProductId, capacity.remaining);
        }

        const requestedProductIds = selection.request.lines.map((line) => line.productId);
        const offeredProductIds = offer.lines.map((line) => line.productId);
        // The offer schema enforces one line per product, but request lines do not.
        // Never collapse duplicate buyer lines into a Map: doing so could validate
        // only one quantity while silently ignoring another requested quantity.
        if (requestedProductIds.length === 0 ||
            new Set(requestedProductIds).size !== requestedProductIds.length ||
            new Set(offeredProductIds).size !== offeredProductIds.length ||
            requestedProductIds.length !== offeredProductIds.length) {
          throw new ProcurementReviewRejectedError("UNAVAILABLE");
        }
        const requested = new Map(selection.request.lines.map((line) => [line.productId, line]));
        const offered = new Map(offer.lines.map((line) => [line.productId, line]));
        if (requested.size !== offered.size) throw new ProcurementReviewRejectedError("UNAVAILABLE");
        let computedSubtotal = new Prisma.Decimal(0);
        for (const [productId, requestLine] of requested) {
          const line = offered.get(productId);
          if (!line || line.supplierProduct.supplierId !== offer.supplierId ||
              line.supplierProduct.productId !== line.productId ||
              requestLine.currency !== "KES" || line.currency !== "KES" || line.supplierProduct.currency !== "KES" ||
              line.productName !== requestLine.productName || line.productSku !== requestLine.productSku || line.product.status !== "ACTIVE" ||
              !money(line.quantity).equals(money(requestLine.quantity)) ||
              !money(line.quantity).gte(money(line.minimumOrderQty)) ||
              !money(line.quantity).gte(money(line.supplierProduct.minimumOrderQty)) ||
              !money(line.quantity).lte(money(line.availableQuantity)) ||
              !(capacityBySupplierProduct.get(line.supplierProduct.id)?.greaterThanOrEqualTo(line.quantity) ?? false) ||
              !line.supplierProduct.available ||
              !money(line.quantity).lte(money(line.supplierProduct.availableQuantity)) ||
              !line.supplierProduct.lastAvailabilityConfirmedAt ||
              line.supplierProduct.lastAvailabilityConfirmedAt > decidedAt ||
              decidedAt.getTime() - line.supplierProduct.lastAvailabilityConfirmedAt.getTime() > AVAILABILITY_MAX_AGE_MS ||
              !line.supplierProduct.priceValidUntil || line.supplierProduct.priceValidUntil <= decidedAt ||
              (line.product.requiresColdChain && !line.supplierProduct.coldChainCapable) ||
              !money(line.lineTotal).equals(money(line.quantity).mul(money(line.unitPrice)))) {
            throw new ProcurementReviewRejectedError("UNAVAILABLE");
          }
          computedSubtotal = computedSubtotal.add(money(line.lineTotal));
        }
        if (!computedSubtotal.equals(money(offer.subtotal)) ||
            !money(offer.subtotal).equals(money(selection.subtotal))) {
          throw new ProcurementReviewRejectedError("UNAVAILABLE");
        }
      }

      // Buyer selections are authored by a buyer CommercePrincipal, not an internal
      // staff draft. No staff creator field exists; buyer identity is never review authority.
      const snapshotHash = hashSnapshot(normalizeSnapshot(selection));
      const decisionNumber = `PRD-${randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()}`;
      const record = await tx.procurementReviewDecision.create({
        data: { decisionNumber, selectionId: selection.id, requestId: selection.requestId, offerId: selection.offerId,
          reviewerStaffUserId: actor.staffUserId, decision: input.decision, reasonCode: input.reasonCode,
          explanation: normalizedExplanation, snapshotHash, policyVersion: PROCUREMENT_REVIEW_POLICY_VERSION,
          reviewerSessionId: actor.sessionId, mfaVerifiedAt: actor.mfaVerifiedAt, decidedAt },
      });
      const changed = await tx.buyerQuoteOfferSelection.updateMany({
        where: { id: selection.id, status: "PENDING_REVIEW" },
        data: { status: input.decision },
      });
      if (changed.count !== 1) throw new ProcurementReviewRejectedError("CONFLICT");
      await tx.auditEvent.create({
        data: { actorId: actor.staffUserId, action: input.decision === "APPROVED"
          ? "PROCUREMENT_SELECTION_APPROVED" : "PROCUREMENT_SELECTION_REJECTED",
          entityType: "BuyerQuoteOfferSelection", entityId: selection.id,
          metadata: { decisionId: record.id, decisionNumber, offerId: selection.offerId, requestId: selection.requestId,
            reasonCode: input.reasonCode, snapshotHash, policyVersion: PROCUREMENT_REVIEW_POLICY_VERSION,
            reviewerSessionId: actor.sessionId, mfaVerifiedAt: actor.mfaVerifiedAt.toISOString(),
            effects: "REVIEW_ONLY_NO_PURCHASE_ORDER_NO_RESERVATION_NO_SUPPLIER_NOTIFICATION_NO_PAYMENT_NO_DISPATCH" },
          createdAt: decidedAt },
      });
      return { decisionId: record.id, decisionNumber, decision: record.decision, selectionId: selection.id,
        decidedAt: record.decidedAt, snapshotHash, idempotent: false };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error instanceof ProcurementReviewRejectedError) throw error;
    if (error && typeof error === "object" && "code" in error && error.code === "P2034") {
      throw new ProcurementReviewRejectedError("CONFLICT");
    }
    throw error;
  }
}
