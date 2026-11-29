import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { sweepExpiredDeliveryAssignments } from "@/lib/services/expire-delivery-assignments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function authorized(request: NextRequest, purpose: "monitor" | "worker") {
  const workerToken = process.env.DELIVERY_EXPIRY_WORKER_TOKEN ?? "";
  const monitorToken = process.env.DELIVERY_EXPIRY_MONITOR_TOKEN ?? "";
  const expected = purpose === "monitor" ? monitorToken : workerToken;
  const supplied = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(request.headers.get("authorization") ?? "");
  // A monitor credential must not also authorize mutations, even through misconfiguration.
  return process.env.DELIVERY_EXPIRY_WORKER_ENABLED === "true" && /^[A-Za-z0-9_-]{32,256}$/.test(expected) &&
    !expected.startsWith("REPLACE_") && (purpose !== "monitor" || monitorToken !== workerToken) &&
    !!supplied && supplied[1].length === expected.length && timingSafeEqual(Buffer.from(supplied[1]), Buffer.from(expected));
}

export async function GET(request: NextRequest) {
  if (!authorized(request, "monitor")) return json({ error: "Not found" }, 404);
  const now = new Date();
  const countThreshold = Number(process.env.DELIVERY_EXPIRY_ALERT_COUNT ?? "50");
  const ageThreshold = Number(process.env.DELIVERY_EXPIRY_ALERT_AGE_SECONDS ?? "300");
  if (!Number.isSafeInteger(countThreshold) || countThreshold < 1 || countThreshold > 100000 ||
      !Number.isSafeInteger(ageThreshold) || ageThreshold < 1 || ageThreshold > 604800) {
    return json({ error: "Worker monitoring configuration invalid" }, 503);
  }
  try {
    const [expiredOffers, expiredProofs, offerExpiry, tokenExpiry, terminalExpiry] = await Promise.all([
      db.deliveryAssignment.count({ where: { status: "OFFERED", OR: [{ expiresAt: { lte: now } }, { responseTokenExpiresAt: { lte: now } }] } }),
      db.deliveryAssignment.count({ where: { status: { not: "OFFERED" }, responseTokenHash: { not: null }, responseTokenExpiresAt: { lte: now } } }),
      db.deliveryAssignment.findFirst({ where: { status: "OFFERED", expiresAt: { lte: now } }, orderBy: { expiresAt: "asc" }, select: { expiresAt: true } }),
      db.deliveryAssignment.findFirst({ where: { status: "OFFERED", responseTokenExpiresAt: { lte: now } }, orderBy: { responseTokenExpiresAt: "asc" }, select: { responseTokenExpiresAt: true } }),
      db.deliveryAssignment.findFirst({ where: { status: { not: "OFFERED" }, responseTokenHash: { not: null }, responseTokenExpiresAt: { lte: now } }, orderBy: { responseTokenExpiresAt: "asc" }, select: { responseTokenExpiresAt: true } }),
    ]);
    const times = [offerExpiry?.expiresAt, tokenExpiry?.responseTokenExpiresAt, terminalExpiry?.responseTokenExpiresAt]
      .filter((date): date is Date => date instanceof Date).map((date) => date.getTime());
    const oldestAgeSeconds = times.length ? Math.max(0, Math.floor((now.getTime() - Math.min(...times)) / 1000)) : 0;
    const alert = expiredOffers + expiredProofs >= countThreshold || oldestAgeSeconds >= ageThreshold;
    return json({ checkedAt: now.toISOString(), expiredOffers, expiredProofs, oldestAgeSeconds, alert }, alert ? 503 : 200);
  } catch { return json({ error: "Worker temporarily unavailable" }, 503); }
}

export async function POST(request: NextRequest) {
  if (!authorized(request, "worker")) return json({ error: "Not found" }, 404);
  const limit = Number(request.nextUrl.searchParams.get("limit") ?? "20");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) return json({ error: "Invalid batch limit" }, 400);
  try {
    return json(await sweepExpiredDeliveryAssignments(db, { limit }), 200);
  } catch {
    // Failed work remains eligible for a later invocation; do not leak database details.
    return json({ error: "Worker temporarily unavailable" }, 503);
  }
}
