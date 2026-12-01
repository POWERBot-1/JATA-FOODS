import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Railway deploy health check: process liveness only; not DB, worker or provider readiness. */
export async function GET() {
  return NextResponse.json({ status: "ok", scope: "process-only" }, { status: 200, headers: { "Cache-Control": "no-store" } });
}
