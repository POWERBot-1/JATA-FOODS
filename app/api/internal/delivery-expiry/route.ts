import { NextResponse } from "next/server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Shared static bearers and a global sweep cannot establish tenant authority.
// Both monitoring and execution remain unavailable, including in tests.
function unavailable() {
  return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
}
export async function GET() { return unavailable(); }
export async function POST() { return unavailable(); }
