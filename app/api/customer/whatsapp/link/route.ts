import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { normalizeWhatsAppE164 } from "@/lib/integrations/whatsapp/cloud-api";
import { BuyerAuthorizationRejectedError } from "@/lib/services/buyer-authorization-transaction";
import { CUSTOMER_SESSION_COOKIE, hasCustomerJsonContentType, hasTrustedCustomerOrigin, readCustomerJson } from "@/lib/services/customer-http-auth";
import { createCustomerWhatsAppLink, CustomerWhatsAppLinkError } from "@/lib/services/customer-whatsapp-linking";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ created: false }, 403);
  if (!hasCustomerJsonContentType(request)) return json({ created: false }, 415);
  let phoneE164: string;
  try {
    const body = await readCustomerJson(request);
    if (!body || typeof body.phoneE164 !== "string" || body.phoneE164.length > 32) return json({ created: false }, 400);
    phoneE164 = normalizeWhatsAppE164(body.phoneE164);
  } catch { return json({ created: false }, 400); }
  try {
    const result = await createCustomerWhatsAppLink(db, request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "", phoneE164);
    return json({ created: true, expiresAt: result.expiresAt.toISOString(),
      instruction: "Send this exact message from the WhatsApp number you are linking to the JATA FOODS WhatsApp number.", message: result.message }, 200);
  } catch (error) {
    if (error instanceof BuyerAuthorizationRejectedError) return json({ created: false }, 401);
    if (error instanceof CustomerWhatsAppLinkError) return json({ created: false }, error.code === "DISABLED" ? 503 : 429);
    return json({ created: false }, 503);
  }
}
