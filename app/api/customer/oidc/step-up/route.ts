import { randomBytes } from "node:crypto";
import * as oidc from "openid-client";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { CUSTOMER_SESSION_COOKIE, customerCookieIsSecure, hasTrustedCustomerOrigin } from "@/lib/services/customer-http-auth";
import { resolveSignedClientIp } from "@/lib/services/staff-http-auth";
import { consumeCustomerOidcStartRateLimit } from "@/lib/services/customer-oidc-rate-limit";
import { loadCustomerOidcConfig } from "@/lib/services/customer-oidc-config";
import { createCustomerOidcAuthorizationUrl, discoverCustomerOidcClient } from "@/lib/services/customer-oidc-client";
import { createCustomerOidcLoginTransaction } from "@/lib/services/customer-oidc-login-transactions";
import { resolveCommerceSession } from "@/lib/services/commerce-sessions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const TRANSACTION_COOKIE = "jata_customer_oidc_tx";
const COOKIE_PATH = "/api/customer/oidc";

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

/** Starts a browser-bound OIDC reauthentication; it never accepts client-selected identity or tenant data. */
export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ started: false }, 403);
  const clientIp = resolveSignedClientIp(request);
  if (!clientIp) return json({ started: false }, 403);

  const sessionToken = request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value;
  let session;
  try { session = await resolveCommerceSession(db, sessionToken); }
  catch { return json({ started: false }, 503); }
  if (!session) return json({ started: false }, 401);

  try {
    const settings = loadCustomerOidcConfig();
    if (!settings) return json({ started: false }, 503);
    if (!await consumeCustomerOidcStartRateLimit(db, clientIp)) return json({ started: false }, 429);
    const discovered = await discoverCustomerOidcClient();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const browserBinding = randomBytes(32).toString("base64url");
    const transaction = await createCustomerOidcLoginTransaction(db, {
      state,
      browserBinding,
      secrets: { nonce, codeVerifier, purpose: "STEP_UP", sessionId: session.id },
    });
    const authorizationUrl = await createCustomerOidcAuthorizationUrl(discovered, {
      state, nonce, codeVerifier, mode: "STEP_UP",
    });

    const response = NextResponse.redirect(authorizationUrl, { status: 303 });
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.cookies.set({
      name: TRANSACTION_COOKIE,
      value: browserBinding,
      httpOnly: true,
      secure: customerCookieIsSecure(),
      sameSite: "lax",
      path: COOKIE_PATH,
      expires: transaction.expiresAt,
    });
    return response;
  } catch {
    return json({ started: false, message: "Secure customer verification is temporarily unavailable." }, 503);
  }
}
