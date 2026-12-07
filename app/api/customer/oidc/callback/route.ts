import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { CUSTOMER_SESSION_COOKIE, customerCookieIsSecure } from "@/lib/services/customer-http-auth";
import { completeCommerceSessionStepUp, issueCommerceSession } from "@/lib/services/commerce-sessions";
import { discoverCustomerOidcClient, verifyCustomerOidcAuthorizationResponse } from "@/lib/services/customer-oidc-client";
import { consumeCustomerOidcLoginTransaction } from "@/lib/services/customer-oidc-login-transactions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const TRANSACTION_COOKIE = "jata_customer_oidc_tx";
const COOKIE_PATH = "/api/customer/oidc";

function failure(status = 401) {
  const response = NextResponse.json({ authenticated: false }, {
    status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
  response.cookies.set({
    name: TRANSACTION_COOKIE, value: "", httpOnly: true,
    secure: customerCookieIsSecure(), sameSite: "lax", path: COOKIE_PATH,
    expires: new Date(0),
  });
  return response;
}

export async function GET(request: NextRequest) {
  const currentUrl = new URL(request.url);
  const states = currentUrl.searchParams.getAll("state");
  const codes = currentUrl.searchParams.getAll("code");
  const errors = currentUrl.searchParams.getAll("error");
  const state = states.length === 1 ? states[0] : "";
  const browserBinding = request.cookies.get(TRANSACTION_COOKIE)?.value ?? "";

  if (!state || !browserBinding) return failure();

  let transaction;
  try {
    transaction = await consumeCustomerOidcLoginTransaction(db, { state, browserBinding });
  } catch {
    return failure(503);
  }
  if (!transaction) return failure();

  // Consume state before handling provider errors or exchanging the code.
  // This makes failed callbacks and concurrent replay attempts one-shot too.
  if (errors.length > 0 || codes.length !== 1 || !codes[0]) return failure();

  try {
    const discovered = await discoverCustomerOidcClient();
    const expectedCallback = new URL(discovered.settings.redirectUri);
    if (currentUrl.origin !== expectedCallback.origin ||
        currentUrl.pathname !== expectedCallback.pathname) return failure();

    const purpose = transaction.purpose === "STEP_UP" ? "STEP_UP" : "LOGIN";
    const identity = await verifyCustomerOidcAuthorizationResponse(
      discovered,
      currentUrl,
      { state, nonce: transaction.nonce, codeVerifier: transaction.codeVerifier, mode: purpose },
    );

    if (purpose === "STEP_UP") {
      const sessionToken = request.cookies.get(CUSTOMER_SESSION_COOKIE)?.value ?? "";
      if (!transaction.sessionId || !sessionToken) return failure();
      await completeCommerceSessionStepUp(db, {
        sessionId: transaction.sessionId,
        sessionToken,
        identity,
      });
      const response = NextResponse.redirect(new URL("/account", expectedCallback.origin), { status: 303 });
      response.headers.set("Cache-Control", "no-store");
      response.headers.set("Referrer-Policy", "no-referrer");
      response.cookies.set({
        name: TRANSACTION_COOKIE, value: "", httpOnly: true,
        secure: customerCookieIsSecure(), sameSite: "lax", path: COOKIE_PATH,
        expires: new Date(0),
      });
      return response;
    }

    // The issuer/subject pair must already map to an ACTIVE CUSTOMER principal.
    // No email, phone, username or unverified profile claim is used for linking.
    const verifiedAt = new Date();
    const session = await issueCommerceSession(db, {
      issuer: identity.issuer,
      subject: identity.subject,
      verifiedAt,
      authenticatedAt: identity.authenticatedAt,
      assurance: "OIDC_VERIFIED",
    }, verifiedAt);

    const response = NextResponse.redirect(new URL("/account", expectedCallback.origin), { status: 303 });
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.cookies.set({
      name: CUSTOMER_SESSION_COOKIE,
      value: session.token,
      httpOnly: true,
      secure: customerCookieIsSecure(),
      sameSite: "lax",
      path: "/",
      expires: session.expiresAt,
    });
    response.cookies.set({
      name: TRANSACTION_COOKIE, value: "", httpOnly: true,
      secure: customerCookieIsSecure(), sameSite: "lax", path: COOKIE_PATH,
      expires: new Date(0),
    });
    return response;
  } catch {
    return failure();
  }
}
