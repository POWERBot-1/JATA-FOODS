import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getVerifiedStaffPrincipal, hasTrustedRequestOrigin, STAFF_SESSION_COOKIE } from "@/lib/services/staff-http-auth";
import { lockStaffAuthorization, type StaffAuthorization } from "@/lib/services/staff-authorization-transaction";
import { decideBuyerQuoteOffer, ProcurementReviewRejectedError } from "@/lib/services/procurement-review-decisions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 2048;
const DECISIONS = ["APPROVED", "REJECTED"] as const;
const REASONS = [
  "PRICE_AND_TERMS_ACCEPTABLE", "SUPPLIER_COMPLIANCE_VERIFIED", "INCOMPLETE_OFFER",
  "SUPPLIER_COMPLIANCE_FAILURE", "PRICE_OR_QUANTITY_MISMATCH", "AVAILABILITY_UNVERIFIED", "OTHER",
] as const;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: {
    "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  } });
}

function authorization(request: NextRequest, verified: Awaited<ReturnType<typeof getVerifiedStaffPrincipal>>): StaffAuthorization | null {
  if (!verified) return null;
  const sessionToken = request.cookies.get(STAFF_SESSION_COOKIE)?.value ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(sessionToken)) return null;
  return { sessionToken, sessionId: verified.session.id, staffUserId: verified.session.staffUserId,
    staffVersion: verified.session.commerceVersion };
}

async function readBody(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  let raw = "";
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) { await reader.cancel(); return null; }
      raw += decoder.decode(value, { stream: true });
    }
    return raw + decoder.decode();
  } catch { return null; }
  finally { reader.releaseLock(); }
}

export async function GET(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ items: [] }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  const auth = authorization(request, verified);
  if (!auth) return json({ items: [] }, 401);
  try {
    const items = await db.$transaction(async (tx) => {
      await lockStaffAuthorization(tx, auth, "PROCUREMENT_REVIEW");
      const rows = await tx.buyerQuoteOfferSelection.findMany({
        where: { status: "PENDING_REVIEW" },
        orderBy: { selectedAt: "asc" },
        take: 50,
        select: {
          id: true, selectionNumber: true, selectedAt: true, currency: true, subtotal: true,
          request: { select: { requestNumber: true, status: true, lines: { select: {
            productName: true, productSku: true, quantity: true, baseUnit: true,
          } } } },
          offer: { select: { offerNumber: true, status: true, validUntil: true, currency: true, subtotal: true,
            supplier: { select: { tradingName: true, legalName: true, status: true } },
            lines: { select: { productName: true, productSku: true, quantity: true, unitPrice: true, lineTotal: true, leadTimeHours: true } },
          } },
        },
      });
      return rows.map((row) => ({
        id: row.id, selectionNumber: row.selectionNumber, selectedAt: row.selectedAt,
        currency: row.currency, subtotal: row.subtotal.toString(),
        requestNumber: row.request.requestNumber, requestStatus: row.request.status,
        requestedLines: row.request.lines.map((line) => ({ ...line, quantity: line.quantity.toString() })),
        offerNumber: row.offer.offerNumber, offerStatus: row.offer.status, validUntil: row.offer.validUntil,
        offerCurrency: row.offer.currency, offerSubtotal: row.offer.subtotal.toString(),
        supplierName: row.offer.supplier.tradingName || row.offer.supplier.legalName,
        supplierStatus: row.offer.supplier.status,
        offeredLines: row.offer.lines.map((line) => ({ ...line, quantity: line.quantity.toString(),
          unitPrice: line.unitPrice.toString(), lineTotal: line.lineTotal.toString() })),
      }));
    }, { isolationLevel: "Serializable" });
    return json({ items });
  } catch {
    return json({ items: [] }, 503);
  }
}

export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ decided: false }, 403);
  const verified = await getVerifiedStaffPrincipal(request);
  const auth = authorization(request, verified);
  if (!auth) return json({ decided: false }, 401);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ decided: false }, 415);
  }
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return json({ decided: false }, 413);
  let body: unknown;
  try {
    const raw = await readBody(request);
    if (raw === null) return json({ decided: false }, 413);
    body = JSON.parse(raw);
  } catch { return json({ decided: false }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ decided: false }, 400);
  const data = body as Record<string, unknown>;
  if (Object.keys(data).some((key) => !["selectionId", "decision", "reasonCode", "explanation"].includes(key)) ||
      typeof data.selectionId !== "string" || !data.selectionId.trim() || data.selectionId.length > 128 ||
      !DECISIONS.includes(data.decision as typeof DECISIONS[number]) ||
      !REASONS.includes(data.reasonCode as typeof REASONS[number]) ||
      (data.explanation !== undefined && (typeof data.explanation !== "string" || data.explanation.length > 500))) {
    return json({ decided: false }, 400);
  }
  try {
    const result = await decideBuyerQuoteOffer(db, { authorization: auth, selectionId: data.selectionId,
      decision: data.decision as typeof DECISIONS[number], reasonCode: data.reasonCode as typeof REASONS[number],
      explanation: data.explanation as string | undefined });
    return json({ decided: true, decision: result.decision, decisionNumber: result.decisionNumber,
      idempotent: result.idempotent, decidedAt: result.decidedAt }, 200);
  } catch (error) {
    if (error instanceof ProcurementReviewRejectedError) {
      return json({ decided: false, code: error.code }, error.code === "INVALID" ? 400 : error.code === "CONFLICT" ? 409 : 404);
    }
    return json({ decided: false }, 503);
  }
}
