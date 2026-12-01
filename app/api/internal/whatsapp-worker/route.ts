import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { dispatchOutboxEvent } from "@/lib/services/dispatch-outbox-event";
import { claimOutboxEvents, completeOutboxEvent, failOutboxEvent } from "@/lib/services/outbox-lease";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const scope = { aggregateType: "WHATSAPP_WEBHOOK", eventType: "whatsapp.webhook.received" } as const;

function authorized(request: NextRequest): boolean {
  const expected = process.env.WHATSAPP_WORKER_TOKEN ?? "";
  const supplied = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(supplied);
  if (process.env.WHATSAPP_WORKER_ENABLED !== "true" ||
      !/^[A-Za-z0-9_-]{32,256}$/.test(expected) || expected.startsWith("REPLACE_") ||
      !match || match[1].length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(match[1]), Buffer.from(expected));
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  const rawLimit = Number(request.nextUrl.searchParams.get("limit") ?? "20");
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) {
    return NextResponse.json({ error: "Invalid batch limit" }, { status: 400 });
  }

  let events: Awaited<ReturnType<typeof claimOutboxEvents>>;
  try {
    events = await claimOutboxEvents(db, { scope, limit: rawLimit, leaseSeconds: 60, maxAttempts: 8 });
  } catch {
    return NextResponse.json({ error: "Worker temporarily unavailable" }, { status: 503 });
  }

  const result = { claimed: events.length, completed: 0, rescheduled: 0, deadLettered: 0, leaseLost: 0 };
  for (const event of events) {
    try {
      await dispatchOutboxEvent(db, event);
      const completed = await completeOutboxEvent(db, { id: event.id, leaseToken: event.leaseToken, scope });
      if (completed) result.completed += 1;
      else result.leaseLost += 1;
    } catch (error) {
      try {
        const failure = await failOutboxEvent(db, {
          id: event.id,
          leaseToken: event.leaseToken,
          scope,
          error,
          maxAttempts: 8,
        });
        if (failure === "rescheduled") result.rescheduled += 1;
        else if (failure === "dead-lettered") result.deadLettered += 1;
        else result.leaseLost += 1;
      } catch {
        // Do not surface database or webhook payload details. An expired lease
        // is safely reclaimed by a later worker invocation.
        return NextResponse.json({ error: "Worker temporarily unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
      }
    }
  }

  try {
    // This is evidence of one completed invocation, not a continuous liveness monitor.
    // No payload, address, error text or token is written.
    await db.auditEvent.create({ data: { action: "WHATSAPP_WORKER_COMPLETED", entityType: "WhatsAppChannel",
      entityId: "jata-foods-approved-channel", metadata: { claimed: result.claimed, completed: result.completed,
        rescheduled: result.rescheduled, deadLettered: result.deadLettered, leaseLost: result.leaseLost } } });
  } catch {
    return NextResponse.json({ error: "Worker completion could not be recorded" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.json(result, { status: 200, headers: { "Cache-Control": "no-store" } });
}
