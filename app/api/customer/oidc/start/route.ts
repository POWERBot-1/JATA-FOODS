import { randomBytes } from "node:crypto";
import * as oidc from "openid-client";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { customerCookieIsSecure, hasTrustedCustomerOrigin } from "@/lib/services/customer-http-auth";
import { resolveSignedClientIp } from "@/lib/services/staff-http-auth";
import { consumeCustomerOidcStartRateLimit } from "@/lib/services/customer-oidc-rate-limit";
import { loadCustomerOidcConfig } from "@/lib/services/customer-oidc-config";
import { discoverCustomerOidcClient, createCustomerOidcAuthorizationUrl } from "@/lib/services/customer-oidc-client";
import { createCustomerOidcLoginTransaction } from "@/lib/services/customer-oidc-login-transactions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const CUSTOMER_OIDC_TRANSACTION_COOKIE = "jata_customer_oidc_tx";
const COOKIE_PATH = "/api/customer/oidc";
const json = (body: unknown, status: number) => NextResponse.json(body, {
  status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
});

export async function POST(request: NextRequest) {
  if (!hasTrustedCustomerOrigin(request)) return json({ started: false }, 403);
  const clientIp = resolveSignedClientIp(request);
  if (!clientIp) return json({ started: false }, 403);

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
      secrets: { nonce, codeVerifier },
    });
    const authorizationUrl = await createCustomerOidcAuthorizationUrl(discovered, {
      state, nonce, codeVerifier,
    });

    const response = NextResponse.redirect(authorizationUrl, { status: 303 });
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.cookies.set({
      name: CUSTOMER_OIDC_TRANSACTION_COOKIE,
      value: browserBinding,
      httpOnly: true,
      secure: customerCookieIsSecure(),
      sameSite: "lax",
      path: COOKIE_PATH,
      expires: transaction.expiresAt,
    });
    return response;
  } catch {
    return json({ started: false, message: "Customer sign-in is temporarily unavailable." }, 503);
  }
}
