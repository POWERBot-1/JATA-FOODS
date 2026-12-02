import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assertBuyerAuthorizationFresh, lockBuyerAuthorization } from "./buyer-authorization-transaction";

export class BuyerDeliverySiteInputError extends Error {
  constructor(message: string) { super(message); this.name = "BuyerDeliverySiteInputError"; }
}

export type BuyerDeliverySiteInput = Record<string, unknown>;

function boundedText(value: unknown, field: string, max: number, required = true): string | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new BuyerDeliverySiteInputError(`${field} is required`);
    return null;
  }
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > max) {
    throw new BuyerDeliverySiteInputError(`${field} must be 1–${max} characters`);
  }
  return value.trim();
}

function coordinate(value: unknown, field: string, min: number, max: number): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new BuyerDeliverySiteInputError(`${field} is outside the valid range`);
  }
  return value;
}

export function validateBuyerDeliverySiteInput(input: BuyerDeliverySiteInput) {
  const latitude = coordinate(input.latitude, "latitude", -90, 90);
  const longitude = coordinate(input.longitude, "longitude", -180, 180);
  if ((latitude === null) !== (longitude === null)) {
    throw new BuyerDeliverySiteInputError("Latitude and longitude must be provided together");
  }
  return {
    label: boundedText(input.label, "label", 80)!,
    county: boundedText(input.county, "county", 80)!,
    locality: boundedText(input.locality, "locality", 100)!,
    addressText: boundedText(input.addressText, "addressText", 500)!,
    instructions: boundedText(input.instructions, "instructions", 500, false),
    latitude,
    longitude,
  };
}

const siteSelect = {
  id: true, label: true, county: true, locality: true, addressText: true,
  instructions: true, latitude: true, longitude: true, isActive: true,
} as const;

/** Active sites in a stable order; the 1-based position is the deterministic site number. */
export async function listActiveBuyerDeliverySitesForLockedScope(tx: Prisma.TransactionClient, buyerId: string) {
  return tx.deliverySite.findMany({
    where: { buyerId, isActive: true },
    orderBy: [{ label: "asc" }, { id: "asc" }],
    take: 20,
    select: { id: true, label: true, county: true, locality: true },
  });
}

export async function listBuyerDeliverySites(db: PrismaClient, sessionToken: string, tenantId: string) {
  return db.$transaction(async (tx) => {
    const authorization = await lockBuyerAuthorization(tx, sessionToken, tenantId, undefined, "SITE_MANAGE");
    const sites = await tx.deliverySite.findMany({
      where: { buyerId: authorization.tenant.buyerId },
      orderBy: [{ isActive: "desc" }, { label: "asc" }, { id: "asc" }],
      select: siteSelect,
    });
    await assertBuyerAuthorizationFresh(tx, authorization);
    return sites.map((site) => ({
      ...site,
      latitude: site.latitude?.toString() ?? null,
      longitude: site.longitude?.toString() ?? null,
    }));
  });
}

export async function createBuyerDeliverySite(
  db: PrismaClient,
  sessionToken: string,
  tenantId: string,
  input: BuyerDeliverySiteInput,
) {
  const data = validateBuyerDeliverySiteInput(input);
  return db.$transaction(async (tx) => {
    const authorization = await lockBuyerAuthorization(tx, sessionToken, tenantId, undefined, "SITE_MANAGE");
    const site = await tx.deliverySite.create({
      data: { ...data, buyerId: authorization.tenant.buyerId },
      select: siteSelect,
    });
    await assertBuyerAuthorizationFresh(tx, authorization);
    return {
      ...site,
      latitude: site.latitude?.toString() ?? null,
      longitude: site.longitude?.toString() ?? null,
    };
  });
}
