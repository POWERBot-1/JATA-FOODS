import { calculateLineTotal, calculateOrderTotal } from "./money";

export type BuyerAccountStatus = "PENDING" | "ACTIVE" | "SUSPENDED" | "CLOSED";
export type CatalogueProductStatus = "DRAFT" | "ACTIVE" | "PAUSED" | "ARCHIVED";

export interface QuoteBuyer {
  id: string;
  status: BuyerAccountStatus;
}

export interface CatalogueOffer {
  productId: string;
  productName: string;
  productStatus: CatalogueProductStatus;
  buyerId: string | null; // null means standard catalogue price
  unitPriceMinor: number;
  currency: string;
  minimumQtyMilli: number;
  validFrom: Date;
  validUntil: Date | null;
  active: boolean;
}

export interface RequestedQuoteLine {
  productId: string;
  quantityMilli: number;
}

export interface QuoteDraftLine {
  productId: string;
  productName: string;
  quantityMilli: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
}

export interface QuoteDraft {
  buyerId: string;
  currency: "KES";
  lines: QuoteDraftLine[];
  subtotalMinor: number;
  deliveryFeeMinor: number;
  discountMinor: number;
  totalMinor: number;
  validUntil: Date;
}

export interface BuildQuoteInput {
  buyer: QuoteBuyer;
  offers: CatalogueOffer[];
  requestedLines: RequestedQuoteLine[];
  deliveryFeeMinor: number;
  discountMinor: number;
  now: Date;
  quoteValidityMinutes: number;
}

export class QuoteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuoteValidationError";
  }
}

export function buildQuoteDraft(input: BuildQuoteInput): QuoteDraft {
  if (input.buyer.status !== "ACTIVE") {
    throw new QuoteValidationError("Buyer account must be active before quoting");
  }
  if (input.requestedLines.length === 0) {
    throw new QuoteValidationError("At least one product line is required");
  }
  if (!Number.isFinite(input.quoteValidityMinutes) || input.quoteValidityMinutes <= 0) {
    throw new QuoteValidationError("Quote validity must be a positive number of minutes");
  }

  const seen = new Set<string>();
  const lines: QuoteDraftLine[] = [];

  for (const requested of input.requestedLines) {
    if (seen.has(requested.productId)) {
      throw new QuoteValidationError("Duplicate product lines must be combined before quoting");
    }
    seen.add(requested.productId);

    if (!Number.isSafeInteger(requested.quantityMilli) || requested.quantityMilli <= 0) {
      throw new QuoteValidationError("Requested quantity must be a positive integer in thousandths");
    }

    const candidates = input.offers.filter((offer) =>
      offer.productId === requested.productId &&
      offer.active &&
      offer.productStatus === "ACTIVE" &&
      (offer.buyerId === input.buyer.id || offer.buyerId === null) &&
      offer.currency === "KES" &&
      offer.validFrom.getTime() <= input.now.getTime() &&
      (offer.validUntil === null || offer.validUntil.getTime() > input.now.getTime())
    );

    const selected = candidates
      .filter((offer) => Number.isSafeInteger(offer.unitPriceMinor) && offer.unitPriceMinor >= 0 &&
        Number.isSafeInteger(offer.minimumQtyMilli) && offer.minimumQtyMilli > 0 &&
        requested.quantityMilli >= offer.minimumQtyMilli)
      .sort((a, b) => Number(b.buyerId === input.buyer.id) - Number(a.buyerId === input.buyer.id))[0];

    if (!selected) {
      throw new QuoteValidationError(`No valid active KES price for product ${requested.productId} at the requested quantity`);
    }

    lines.push({
      productId: selected.productId,
      productName: selected.productName,
      quantityMilli: requested.quantityMilli,
      unitPriceMinor: selected.unitPriceMinor,
      lineTotalMinor: calculateLineTotal(selected.unitPriceMinor, requested.quantityMilli),
    });
  }

  const subtotalMinor = lines.reduce((sum, line) => sum + line.lineTotalMinor, 0);
  if (!Number.isSafeInteger(subtotalMinor)) throw new QuoteValidationError("Quote subtotal exceeds safe integer range");
  const totalMinor = calculateOrderTotal({
    subtotalMinor,
    deliveryFeeMinor: input.deliveryFeeMinor,
    discountMinor: input.discountMinor,
  });

  return {
    buyerId: input.buyer.id,
    currency: "KES",
    lines,
    subtotalMinor,
    deliveryFeeMinor: input.deliveryFeeMinor,
    discountMinor: input.discountMinor,
    totalMinor,
    validUntil: new Date(input.now.getTime() + input.quoteValidityMinutes * 60_000),
  };
}
