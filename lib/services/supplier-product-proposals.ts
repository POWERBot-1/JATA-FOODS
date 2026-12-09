import { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { ResolvedSupplierSession } from "./supplier-commerce-sessions";
import { assertStaffAuthorizationFresh, lockStaffAuthorization, type StaffAuthorization } from "./staff-authorization-transaction";

export class SupplierProductProposalRejectedError extends Error {
  constructor(message = "Supplier product proposal is not eligible") {
    super(message);
    this.name = "SupplierProductProposalRejectedError";
  }
}

export interface SupplierProductProposalInput {
  session: ResolvedSupplierSession;
  categoryId: string;
  name: string;
  description?: string;
  baseUnit: string;
  unitWeightMilliKg?: number;
  packDescription?: string;
  storageType: string;
  requiresColdChain: boolean;
  proposedUnitPriceMinor: number;
  minimumOrderQtyMilli: number;
}

export async function submitSupplierProductProposal(
  db: PrismaClient,
  input: SupplierProductProposalInput,
): Promise<{ proposalId: string }> {
  const cleanName = input.name.trim();
  if (!input.session?.id || !input.session.principalId || !input.session.supplierId ||
      !input.session.membership.membershipId ||
      !input.session.membership.capabilities.includes("OFFER_WRITE") ||
      !input.categoryId.trim() || input.categoryId.length > 128 ||
      cleanName.length < 2 || cleanName.length > 160 ||
      (input.description !== undefined && input.description.length > 4000) ||
      !/^[a-zA-Z0-9 _-]{1,32}$/.test(input.baseUnit) ||
      (input.unitWeightMilliKg !== undefined &&
        (!Number.isSafeInteger(input.unitWeightMilliKg) || input.unitWeightMilliKg <= 0 || input.unitWeightMilliKg > 100_000_000)) ||
      (input.packDescription !== undefined && input.packDescription.length > 160) ||
      !/^[a-zA-Z0-9 _-]{1,48}$/.test(input.storageType) ||
      typeof input.requiresColdChain !== "boolean" ||
      !Number.isSafeInteger(input.proposedUnitPriceMinor) || input.proposedUnitPriceMinor <= 0 || input.proposedUnitPriceMinor > 100_000_000 ||
      !Number.isSafeInteger(input.minimumOrderQtyMilli) || input.minimumOrderQtyMilli <= 0 || input.minimumOrderQtyMilli > 1_000_000_000) {
    throw new SupplierProductProposalRejectedError("Proposal fields or OFFER_WRITE capability are invalid");
  }

  return db.$transaction(async tx => {
    const sessionRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "CommerceSession" WHERE id = ${input.session.id} FOR SHARE`;
    const principalRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "CommercePrincipal" WHERE id = ${input.session.principalId} FOR UPDATE`;
    const supplierRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Supplier" WHERE id = ${input.session.supplierId} FOR UPDATE`;
    const membershipRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "SupplierMembership" WHERE id = ${input.session.membership.membershipId} FOR UPDATE`;
    const [commerceSession, principal, supplier, membership, category, clock] = await Promise.all([
      tx.commerceSession.findUnique({ where: { id: input.session.id },
        select: { id: true, principalId: true, expiresAt: true, revokedAt: true, rotatedAt: true, authenticatedAt: true } }),
      tx.commercePrincipal.findUnique({ where: { id: input.session.principalId },
        select: { id: true, kind: true, status: true, revokedAt: true, suspendedAt: true } }),
      tx.supplier.findUnique({ where: { id: input.session.supplierId },
        select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } }),
      tx.supplierMembership.findUnique({ where: { id: input.session.membership.membershipId },
        select: { id: true, supplierId: true, principalId: true, status: true, expiresAt: true, revokedAt: true, capabilities: true } }),
      tx.productCategory.findUnique({ where: { id: input.categoryId }, select: { id: true } }),
      tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`,
    ]);
    const now = clock?.[0]?.now;
    if (sessionRows.length !== 1 || principalRows.length !== 1 || supplierRows.length !== 1 || membershipRows.length !== 1 ||
        !(now instanceof Date) || !commerceSession || commerceSession.principalId !== input.session.principalId ||
        commerceSession.revokedAt || commerceSession.rotatedAt || commerceSession.expiresAt <= now ||
        commerceSession.authenticatedAt > now || !principal || principal.kind !== "SUPPLIER" ||
        principal.status !== "ACTIVE" || principal.revokedAt || principal.suspendedAt ||
        !supplier || supplier.status !== "APPROVED" || !supplier.foodSafetyVerified ||
        !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= now ||
        !membership || membership.supplierId !== supplier.id || membership.principalId !== principal.id ||
        membership.status !== "ACTIVE" || membership.revokedAt || (membership.expiresAt && membership.expiresAt <= now) ||
        !membership.capabilities.includes("OFFER_WRITE") || !input.session.membership.capabilities.includes("OFFER_WRITE") ||
        !category) {
      throw new SupplierProductProposalRejectedError("Current supplier identity, approval, food-safety evidence, membership or category is invalid");
    }

    const proposal = await tx.supplierProductProposal.create({
      data: {
        supplierId: supplier.id, submittedByPrincipalId: principal.id, categoryId: category.id,
        name: cleanName, description: input.description?.trim() || null, baseUnit: input.baseUnit.trim(),
        unitWeightKg: input.unitWeightMilliKg === undefined ? null : new Prisma.Decimal(input.unitWeightMilliKg).div(1000),
        packDescription: input.packDescription?.trim() || null, storageType: input.storageType.trim(),
        requiresColdChain: input.requiresColdChain,
        proposedUnitPrice: new Prisma.Decimal(input.proposedUnitPriceMinor).div(100),
        currency: "KES", minimumOrderQty: new Prisma.Decimal(input.minimumOrderQtyMilli).div(1000),
      },
      select: { id: true },
    });
    await tx.supplierAuditEvent.create({
      data: { supplierId: supplier.id, principalId: principal.id,
        action: "SUPPLIER_PRODUCT_PROPOSAL_SUBMITTED", entityType: "SupplierProductProposal",
        entityId: proposal.id, metadata: { categoryId: category.id, name: cleanName }, createdAt: now },
    });
    return { proposalId: proposal.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export interface ReviewSupplierProductProposalInput {
  proposalId: string;
  authorization: StaffAuthorization;
  decision: "APPROVE" | "REJECT";
  reviewNotes?: string;
  sku?: string;
}

export async function reviewSupplierProductProposal(
  db: PrismaClient,
  input: ReviewSupplierProductProposalInput,
): Promise<{ status: "APPROVED" | "REJECTED"; productId?: string }> {
  if (!input.proposalId || input.proposalId.length > 128 || !input.authorization?.sessionToken ||
      !["APPROVE", "REJECT"].includes(input.decision) ||
      (input.reviewNotes !== undefined && input.reviewNotes.length > 2000) ||
      (input.decision === "APPROVE" && (!input.sku || !/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(input.sku)))) {
    throw new SupplierProductProposalRejectedError("Review input is invalid");
  }
  return db.$transaction(async tx => {
    const actor = await lockStaffAuthorization(tx, input.authorization, "OWNER_ONLY");
    if (actor.role !== "OWNER") throw new SupplierProductProposalRejectedError("Current OWNER authority is required");
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "SupplierProductProposal" WHERE id = ${input.proposalId} FOR UPDATE`;
    if (rows.length !== 1) throw new SupplierProductProposalRejectedError("Proposal does not exist");
    const proposal = await tx.supplierProductProposal.findUnique({
      where: { id: input.proposalId },
      select: {
        id: true, supplierId: true, submittedByPrincipalId: true, categoryId: true,
        name: true, description: true, baseUnit: true, unitWeightKg: true,
        packDescription: true, storageType: true, requiresColdChain: true,
        proposedUnitPrice: true, currency: true, minimumOrderQty: true,
        status: true, publishedProductId: true,
      },
    });
    const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
    if (!proposal || proposal.status !== "PENDING_REVIEW" || proposal.publishedProductId ||
        !(clock?.now instanceof Date) || !Number.isFinite(clock.now.getTime())) {
      throw new SupplierProductProposalRejectedError("Proposal is no longer pending review");
    }
    const supplierRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Supplier" WHERE id = ${proposal.supplierId} FOR UPDATE`;
    const supplier = await tx.supplier.findUnique({ where: { id: proposal.supplierId },
      select: { id: true, status: true, foodSafetyVerified: true, foodSafetyValidUntil: true } });
    if (supplierRows.length !== 1 || !supplier || supplier.status !== "APPROVED" ||
        !supplier.foodSafetyVerified || !supplier.foodSafetyValidUntil || supplier.foodSafetyValidUntil <= clock.now) {
      throw new SupplierProductProposalRejectedError("Supplier approval or current food-safety evidence is no longer valid");
    }
    if (input.decision === "REJECT") {
      await tx.supplierProductProposal.update({ where: { id: proposal.id }, data: {
        status: "REJECTED", reviewNotes: input.reviewNotes?.trim() || null,
        reviewedByStaffUserId: actor.staffUserId, reviewedAt: clock.now,
      } });
      await tx.supplierAuditEvent.create({
        data: { supplierId: proposal.supplierId, principalId: proposal.submittedByPrincipalId,
          action: "SUPPLIER_PRODUCT_PROPOSAL_REJECTED", entityType: "SupplierProductProposal",
          entityId: proposal.id, metadata: { reviewedByStaffUserId: actor.staffUserId, reviewNotes: input.reviewNotes?.trim() || null },
          createdAt: clock.now },
      });
      await assertStaffAuthorizationFresh(tx, actor);
      return { status: "REJECTED" as const };
    }
    const duplicate = await tx.product.findUnique({ where: { sku: input.sku! }, select: { id: true } });
    if (duplicate) throw new SupplierProductProposalRejectedError("Catalogue SKU already exists");
    const product = await tx.product.create({
      data: {
        categoryId: proposal.categoryId, sku: input.sku!, name: proposal.name,
        description: proposal.description, baseUnit: proposal.baseUnit,
        unitWeightKg: proposal.unitWeightKg, packDescription: proposal.packDescription,
        storageType: proposal.storageType, requiresColdChain: proposal.requiresColdChain,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    await tx.productPrice.create({
      data: { productId: product.id, unitPrice: proposal.proposedUnitPrice,
        currency: "KES", minimumQty: proposal.minimumOrderQty,
        validFrom: clock.now, isActive: true },
    });
    await tx.supplierProductProposal.update({ where: { id: proposal.id }, data: {
      status: "APPROVED", reviewNotes: input.reviewNotes?.trim() || null,
      reviewedByStaffUserId: actor.staffUserId, reviewedAt: clock.now, publishedProductId: product.id,
    } });
    await tx.supplierAuditEvent.create({
      data: { supplierId: proposal.supplierId, principalId: proposal.submittedByPrincipalId,
        action: "SUPPLIER_PRODUCT_PROPOSAL_APPROVED", entityType: "SupplierProductProposal",
        entityId: proposal.id, metadata: { reviewedByStaffUserId: actor.staffUserId, productId: product.id, sku: input.sku },
        createdAt: clock.now },
    });
    await assertStaffAuthorizationFresh(tx, actor);
    return { status: "APPROVED" as const, productId: product.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
