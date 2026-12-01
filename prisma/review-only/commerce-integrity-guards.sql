-- REVIEW / DISPOSABLE TEST ONLY. This is not an approved production migration,
-- privilege model, RLS policy, or substitute for a verified identity provider.
-- Deferred constraint triggers independently check the service's final balances
-- and evidence at transaction end; they deliberately do not repair records.

CREATE OR REPLACE FUNCTION ci_assert_stock_integrity(lot_id text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE lot record; total numeric; bad integer;
BEGIN
  SELECT l.*, p.status AS product_status, p."requiresColdChain", loc."isActive" AS location_active,
    loc."custodianSupplierId" AS custodian
    INTO lot FROM "StockLot" l JOIN "Product" p ON p.id = l."productId"
    JOIN "InventoryLocation" loc ON loc.id = l."locationId" WHERE l.id = lot_id;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT COALESCE(SUM(quantity), 0) INTO total FROM "StockReservation" WHERE "lotId" = lot_id AND status = 'ACTIVE';
  IF lot."quantityReserved" <> total OR lot."quantityAvailable" < 0 OR lot."quantityReserved" < 0 OR
     lot."quantityAvailable" + lot."quantityReserved" > lot."quantityReceived" THEN
    RAISE EXCEPTION 'ci_stock_balance_mismatch';
  END IF;
  SELECT COUNT(*) INTO bad FROM "StockReservation" r
    LEFT JOIN "OrderLine" line ON line.id = r."orderLineId"
    LEFT JOIN "CustomerOrder" ord ON ord.id = line."orderId"
    LEFT JOIN "CommerceTenant" tenant ON tenant.id = r."tenantId" AND tenant."buyerId" = r."buyerId"
    WHERE r."lotId" = lot_id AND r.status = 'ACTIVE' AND (
      r.quantity <= 0 OR r."locationId" <> lot."locationId" OR line.id IS NULL OR
      line."productId" <> lot."productId" OR line."fulfilmentMode" <> 'JATA_STOCK' OR
      tenant.id IS NULL OR ord."buyerId" <> r."buyerId" OR r."principalId" IS NULL OR
      NOT EXISTS (SELECT 1 FROM "BuyerMembership" m WHERE m."tenantId" = r."tenantId"
        AND m."buyerId" = r."buyerId" AND m."principalId" = r."principalId") OR
      NOT EXISTS (SELECT 1 FROM "AuditEvent" a WHERE a."entityType" = 'StockReservation'
        AND a."entityId" = r.id AND a.action = 'BUYER_STOCK_RESERVED')
    );
  IF bad > 0 THEN RAISE EXCEPTION 'ci_stock_scope_or_audit_mismatch'; END IF;
  IF total > 0 AND (lot."stockOwnerType" <> 'JATA' OR lot."ownerSupplierId" IS NOT NULL OR
      lot.custodian IS NOT NULL OR NOT lot.location_active OR lot.product_status <> 'ACTIVE' OR
      lot.status NOT IN ('AVAILABLE', 'RESERVED') OR lot."qualityReleasedAt" IS NULL OR
      lot."qualityReleasedByStaffUserId" IS NULL OR lot."qualityReleaseReference" IS NULL OR
      (lot."requiresColdChain" AND lot."temperatureC" IS NULL)) THEN
    RAISE EXCEPTION 'ci_stock_eligibility_mismatch';
  END IF;
  SELECT COUNT(*) INTO bad FROM "OrderLine" line WHERE EXISTS
    (SELECT 1 FROM "StockReservation" r WHERE r."lotId" = lot_id AND r."orderLineId" = line.id)
    AND (SELECT COALESCE(SUM(r.quantity), 0) FROM "StockReservation" r
      WHERE r."orderLineId" = line.id AND r.status IN ('ACTIVE', 'CONSUMED')) > line.quantity;
  IF bad > 0 THEN RAISE EXCEPTION 'ci_order_line_overallocated'; END IF;
END $$;

CREATE OR REPLACE FUNCTION ci_check_stock_integrity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'StockLot' THEN
    PERFORM ci_assert_stock_integrity(COALESCE(NEW.id, OLD.id));
  ELSE
    IF TG_OP = 'UPDATE' AND NEW."lotId" <> OLD."lotId" THEN PERFORM ci_assert_stock_integrity(OLD."lotId"); END IF;
    PERFORM ci_assert_stock_integrity(COALESCE(NEW."lotId", OLD."lotId"));
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION ci_assert_capacity_integrity(offer_id text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE offer record; allocated numeric; bad integer;
BEGIN
  SELECT * INTO offer FROM "SupplierProduct" WHERE id = offer_id;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT COALESCE(SUM(quantity), 0) INTO allocated FROM "SupplierCapacityReservation"
    WHERE "supplierProductId" = offer_id AND status IN ('RESERVED', 'COMMITTED');
  IF offer."allocatedQuantity" <> allocated OR allocated < 0 OR allocated > offer."availableQuantity" OR
     (offer."capacityQuantity" IS NOT NULL AND allocated > offer."capacityQuantity") THEN
    RAISE EXCEPTION 'ci_supplier_capacity_balance_mismatch';
  END IF;
  SELECT COUNT(*) INTO bad FROM "SupplierCapacityReservation" h JOIN "PurchaseOrder" po ON po.id = h."purchaseOrderId"
    WHERE h."supplierProductId" = offer_id AND (
      h.quantity <= 0 OR po."supplierId" <> offer."supplierId" OR
      (SELECT COALESCE(SUM(l.quantity), 0) FROM "PurchaseOrderLine" l
        WHERE l."purchaseOrderId" = po.id AND l."supplierProductId" = offer_id AND l."productId" = offer."productId") <> h.quantity OR
      (h.status = 'RESERVED' AND po.status NOT IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT')) OR
      (h.status = 'COMMITTED' AND (po.status NOT IN ('ACKNOWLEDGED', 'PARTIALLY_RECEIVED', 'RECEIVED') OR h."committedAt" IS NULL)) OR
      (h.status IN ('RELEASED', 'EXPIRED') AND (po.status <> 'CANCELLED' OR h."releasedAt" IS NULL OR h."committedAt" IS NOT NULL)) OR
      NOT EXISTS (SELECT 1 FROM "AuditEvent" a WHERE a."entityType" = 'PurchaseOrder'
        AND a."entityId" = po.id AND a.action = 'SUPPLIER_PROCUREMENT_DRAFT_CREATED')
    );
  IF bad > 0 THEN RAISE EXCEPTION 'ci_supplier_capacity_scope_or_audit_mismatch'; END IF;
END $$;

CREATE OR REPLACE FUNCTION ci_check_capacity_integrity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'SupplierProduct' THEN
    PERFORM ci_assert_capacity_integrity(COALESCE(NEW.id, OLD.id));
  ELSE
    IF TG_OP = 'UPDATE' AND NEW."supplierProductId" <> OLD."supplierProductId" THEN PERFORM ci_assert_capacity_integrity(OLD."supplierProductId"); END IF;
    PERFORM ci_assert_capacity_integrity(COALESCE(NEW."supplierProductId", OLD."supplierProductId"));
  END IF;
  RETURN NULL;
END $$;

-- Changes to the parent records must also recheck already-existing allocations.
CREATE OR REPLACE FUNCTION ci_check_order_line_integrity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE lot_row record; line_id text;
BEGIN
  line_id := COALESCE(NEW.id, OLD.id);
  FOR lot_row IN SELECT DISTINCT "lotId" FROM "StockReservation" WHERE "orderLineId" = line_id LOOP
    PERFORM ci_assert_stock_integrity(lot_row."lotId");
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION ci_check_po_integrity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE offer_row record; po_id text;
BEGIN
  IF TG_TABLE_NAME = 'PurchaseOrder' THEN po_id := COALESCE(NEW.id, OLD.id);
  ELSE
    po_id := COALESCE(NEW."purchaseOrderId", OLD."purchaseOrderId");
    IF TG_OP = 'UPDATE' AND NEW."purchaseOrderId" <> OLD."purchaseOrderId" THEN
      FOR offer_row IN SELECT DISTINCT "supplierProductId" FROM "SupplierCapacityReservation"
        WHERE "purchaseOrderId" = OLD."purchaseOrderId" LOOP
        PERFORM ci_assert_capacity_integrity(offer_row."supplierProductId");
      END LOOP;
    END IF;
  END IF;
  FOR offer_row IN SELECT DISTINCT "supplierProductId" FROM "SupplierCapacityReservation"
    WHERE "purchaseOrderId" = po_id LOOP
    PERFORM ci_assert_capacity_integrity(offer_row."supplierProductId");
  END LOOP;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER ci_order_line_integrity AFTER UPDATE OR DELETE ON "OrderLine"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ci_check_order_line_integrity();
CREATE CONSTRAINT TRIGGER ci_purchase_order_integrity AFTER UPDATE OR DELETE ON "PurchaseOrder"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ci_check_po_integrity();
CREATE CONSTRAINT TRIGGER ci_purchase_line_integrity AFTER INSERT OR UPDATE OR DELETE ON "PurchaseOrderLine"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ci_check_po_integrity();
CREATE CONSTRAINT TRIGGER ci_stock_lot_integrity AFTER INSERT OR UPDATE OR DELETE ON "StockLot"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ci_check_stock_integrity();
CREATE CONSTRAINT TRIGGER ci_stock_reservation_integrity AFTER INSERT OR UPDATE OR DELETE ON "StockReservation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ci_check_stock_integrity();
CREATE CONSTRAINT TRIGGER ci_supplier_offer_integrity AFTER INSERT OR UPDATE OR DELETE ON "SupplierProduct"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ci_check_capacity_integrity();
CREATE CONSTRAINT TRIGGER ci_supplier_hold_integrity AFTER INSERT OR UPDATE OR DELETE ON "SupplierCapacityReservation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ci_check_capacity_integrity();
