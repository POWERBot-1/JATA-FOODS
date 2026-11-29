import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { sweepExpiredDeliveryAssignments } from "@/lib/services/expire-delivery-assignments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function authorized(request: NextRequest) {
  const expected = process.env.DELIVERY_EXPIRY_WORKER_TOKEN ?? "";
  const supplied = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(request.headers.get("authorization") ?? "");
  return process.env.DELIVERY_EXPIRY_WORKER_ENABLED === "true" && /^[A-Za-z0-9_-]{32,256}$/.test(expected) &&
    !expected.startsWith("REPLACE_") && !!supplied && supplied[1].length === expected.length &&
    timingSafeEqual(Buffer.from(supplied[1]), Buffer.from(expected));
}

export async function GET(request: NextRequest) {
  if (!authorized(request)) return json({ error: "Not found" }, 404);
  const now = new Date();
  try {
    const [expiredOffers, expiredProofs] = await Promise.all([
      db.deliveryAssignment.count({ where: { status: "OFFERED", OR: [{ expiresAt: { lte: now } }, { responseTokenExpiresAt: { lte: now } }] } }),
      db.deliveryAssignment.count({ where: { status: { not: "OFFERED" }, responseTokenHash: { not: null }, responseTokenExpiresAt: { lte: now } } }),
    ]);
    return json({ checkedAt: now.toISOString(), expiredOffers, expiredProofs }, 200);
  } catch { return json({ error: "Worker temporarily unavailable" }, 503); }
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) return json({ error: "Not found" }, 404);
  const limit = Number(request.nextUrl.searchParams.get("limit") ?? "20");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) return json({ error: "Invalid batch limit" }, 400);
  try {
    return json(await sweepExpiredDeliveryAssignments(db, { limit }), 200);
  } catch {
    // Failed work remains eligible for a later invocation; do not leak database details.
    return json({ error: "Worker temporarily unavailable" }, 503);
  }
}
