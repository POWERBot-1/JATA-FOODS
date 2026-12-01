import { randomBytes, createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveCommerceSession } from "@/lib/services/commerce-sessions";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/services/customer-http-auth";
import { hasTrustedRequestOrigin } from "@/lib/services/staff-http-auth";
import { normalizeWhatsAppE164 } from "@/lib/integrations/whatsapp/cloud-api";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return NextResponse.json({ created: false }, { status: 403 });
  const session = await resolveCommerceSession(db, request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value);
  if (!session) return NextResponse.json({ created: false }, { status: 401 });
  try {
    const body = await request.json() as Record<string, unknown>;
    if (typeof body.phoneE164 !== "string") return NextResponse.json({ created: false }, { status: 400 });
    const phoneE164 = normalizeWhatsAppE164(body.phoneE164);
    const existing = await db.commerceWhatsAppIdentity.findUnique({ where: { phoneE164 }, select: { principalId: true, revokedAt: true } });
    if (existing && existing.principalId !== session.principalId && !existing.revokedAt) return NextResponse.json({ created: false, error: "Phone already linked" }, { status: 409 });
    const token = randomBytes(24).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await db.$transaction(async tx => {
      await tx.commerceWhatsAppLinkChallenge.updateMany({ where: { principalId: session.principalId, consumedAt: null }, data: { consumedAt: new Date() } });
      await tx.commerceWhatsAppLinkChallenge.create({ data: { principalId: session.principalId, tokenHash, phoneE164, expiresAt } });
    });
    return NextResponse.json({ created: true, expiresAt: expiresAt.toISOString(), instruction: "Send this exact message from the WhatsApp number you are linking to the JATA FOODS WhatsApp number.", message: `LINK ${token}` }, { headers: { "Cache-Control": "no-store" } });
  } catch { return NextResponse.json({ created: false }, { status: 400 }); }
}
