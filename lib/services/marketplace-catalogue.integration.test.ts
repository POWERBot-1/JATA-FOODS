import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbClient } from "../db";
import { listMarketplaceProducts } from "./marketplace-catalogue";

// The catalogue is global and read-only. This test exercises its real database
// predicates; it does not establish tenant isolation or customer authorization.
const ciUrl = "postgresql://ci:ci@127.0.0.1:5432/jata_foods_ci?schema=public";
const enabled = process.env.JATA_FOODS_INTEGRATION === "1" && process.env.DATABASE_URL === ciUrl;
const db = createDbClient();
const stamp = randomUUID().replaceAll("-", "");
const now = new Date();
const categoryId = `catalogue_category_${stamp}`;
const categorySlug = `catalogue-ownership-${stamp}`;
const locationId = `catalogue_location_${stamp}`;
const supplierId = `catalogue_supplier_${stamp}`;
const cases = ["jata", "unclassified", "supplier", "offer_unclassified", "offer_supplier"] as const;
const productId = (kind: (typeof cases)[number]) => `catalogue_${kind}_${stamp}`;
const productIds = cases.map(productId);

describe.skipIf(!enabled)("PostgreSQL marketplace stock ownership", () => {
  beforeAll(async () => {
    await db.productCategory.create({ data: { id: categoryId, name: `Catalogue ownership ${stamp}`, slug: categorySlug } });
    await db.inventoryLocation.create({ data: { id: locationId, name: "Synthetic catalogue location", locationType: "TEST", county: "TEST", isActive: true } });
    await db.supplier.create({ data: {
      id: supplierId, legalName: "Synthetic approved supplier", supplierType: "TEST",
      phoneE164: `fixture-${stamp}`, county: "TEST", locality: "TEST", status: "APPROVED",
    } });
    for (const kind of cases) {
      const id = productId(kind);
      await db.product.create({ data: {
        id, categoryId, sku: id, name: `Synthetic ${kind} ${stamp}`, baseUnit: "kg", storageType: "AMBIENT", status: "ACTIVE",
      } });
      await db.productPrice.create({ data: {
        id: `price_${id}`, productId: id, unitPrice: "123.45", validFrom: new Date(now.getTime() - 60_000),
      } });
      const ownership = kind === "jata" ? "JATA" : kind.endsWith("supplier") ? "SUPPLIER" : "UNCLASSIFIED";
      await db.stockLot.create({ data: {
        id: `lot_${id}`, productId: id, locationId, lotCode: id,
        quantityReceived: "5", quantityAvailable: "5", status: "AVAILABLE",
        // Omission verifies the database's UNCLASSIFIED default for legacy-style lots.
        ...(ownership === "JATA" ? { stockOwnerType: "JATA" as const } :
          ownership === "SUPPLIER" ? { stockOwnerType: "SUPPLIER" as const, ownerSupplierId: supplierId } : {}),
      } });
      if (kind.startsWith("offer_")) {
        await db.supplierProduct.create({ data: {
          id: `offer_${id}`, supplierId, productId: id, unitCost: "90.00",
          minimumOrderQty: "1", available: true,
        } });
      }
    }
  });

  afterAll(async () => {
    await db.supplierProduct.deleteMany({ where: { productId: { in: productIds } } });
    await db.stockLot.deleteMany({ where: { productId: { in: productIds } } });
    await db.productPrice.deleteMany({ where: { productId: { in: productIds } } });
    await db.product.deleteMany({ where: { id: { in: productIds } } });
    await db.inventoryLocation.deleteMany({ where: { id: locationId } });
    await db.supplier.deleteMany({ where: { id: supplierId } });
    await db.productCategory.deleteMany({ where: { id: categoryId } });
    await db.$disconnect();
  });

  it("lists JATA lots but not unclassified or supplier-owned lots without another fulfilment source", async () => {
    expect(await db.stockLot.findUnique({ where: { id: `lot_${productId("unclassified")}` }, select: { stockOwnerType: true } }))
      .toEqual({ stockOwnerType: "UNCLASSIFIED" });
    const result = await listMarketplaceProducts(db, { categorySlug, now });
    expect(result.items.map(item => item.id).sort()).toEqual([
      productId("jata"), productId("offer_unclassified"), productId("offer_supplier"),
    ].sort());
    expect(result.items.find(item => item.id === productId("jata"))?.fulfilmentSources).toEqual([{ type: "JATA_STOCK" }]);
    for (const kind of ["unclassified", "supplier"] as const) {
      expect((await listMarketplaceProducts(db, { productId: productId(kind), pageSize: 1, now })).items).toEqual([]);
    }
  });

  it("keeps an approved offer visible without labelling its non-JATA lots as JATA stock", async () => {
    for (const kind of ["offer_unclassified", "offer_supplier"] as const) {
      const result = await listMarketplaceProducts(db, { productId: productId(kind), pageSize: 1, now });
      expect(result.items).toHaveLength(1);
      expect(result.items[0].fulfilmentSources).toEqual([{
        type: "APPROVED_SUPPLIER", supplierName: "Synthetic approved supplier", county: "TEST", locality: "TEST",
        minimumOrderQty: "1", leadTimeHours: null,
      }]);
      expect(JSON.stringify(result)).not.toContain("90.00");
      expect(JSON.stringify(result)).not.toContain(supplierId);
    }
  });
});
