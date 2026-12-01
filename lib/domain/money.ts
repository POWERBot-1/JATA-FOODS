export interface OrderAmounts {
  subtotalMinor: number;
  deliveryFeeMinor: number;
  discountMinor: number;
}

function assertMinorAmount(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer in minor currency units`);
  }
}

export function calculateOrderTotal(amounts: OrderAmounts): number {
  assertMinorAmount(amounts.subtotalMinor, "subtotalMinor");
  assertMinorAmount(amounts.deliveryFeeMinor, "deliveryFeeMinor");
  assertMinorAmount(amounts.discountMinor, "discountMinor");
  const gross = amounts.subtotalMinor + amounts.deliveryFeeMinor;
  if (!Number.isSafeInteger(gross)) throw new RangeError("Order gross exceeds safe integer range");
  if (amounts.discountMinor > gross) throw new RangeError("Discount cannot exceed subtotal plus delivery");
  return gross - amounts.discountMinor;
}

export function calculateLineTotal(unitPriceMinor: number, quantityMilliUnits: number): number {
  assertMinorAmount(unitPriceMinor, "unitPriceMinor");
  assertMinorAmount(quantityMilliUnits, "quantityMilliUnits");
  if (quantityMilliUnits === 0) return 0;
  const numerator = unitPriceMinor * quantityMilliUnits;
  if (!Number.isSafeInteger(numerator)) throw new RangeError("Line total exceeds safe integer range");
  // Quantity is expressed in thousandths; round half-up to the nearest minor unit.
  return Math.floor((numerator + 500) / 1000);
}
