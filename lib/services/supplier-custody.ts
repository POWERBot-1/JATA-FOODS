/**
 * A partner-hub label alone is not evidence that a supplier may place stock in
 * another supplier's custody. A neutral hub or the supplier's own location is
 * allowed; cross-supplier custody needs a separate, reviewed entitlement model.
 */
export function isSupplierReceiptCustodyAllowed(
  location: { custodianSupplierId: string | null; locationType: string },
  supplierId: string,
): boolean {
  return location.custodianSupplierId === supplierId ||
    (location.custodianSupplierId === null && location.locationType === "PARTNER_HUB");
}
