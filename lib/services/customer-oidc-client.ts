import * as oidc from "openid-client";
import { loadCustomerOidcConfig, type CustomerOidcConfig } from "./customer-oidc-config";

export class CustomerOidcProviderUnavailableError extends Error {
  constructor() {
    super("Customer identity provider is unavailable");
    this.name = "CustomerOidcProviderUnavailableError";
  }
}

export interface DiscoveredCustomerOidcClient {
  settings: CustomerOidcConfig;
  client: oidc.Configuration;
}

/**
 * Discover only from the configured issuer identifier. openid-client validates
 * the discovery issuer; all endpoints and required flow capabilities are then
 * pinned to the deployment's explicit configuration.
 */
export async function discoverCustomerOidcClient(): Promise<DiscoveredCustomerOidcClient> {
  const settings = loadCustomerOidcConfig();
  if (!settings) throw new CustomerOidcProviderUnavailableError();

  try {
    const client = await oidc.discovery(
      new URL(settings.issuer),
      settings.clientId,
      {
        id_token_signed_response_alg: "RS256",
        token_endpoint_auth_method: "none",
        response_types: ["code"],
        require_auth_time: true,
      },
      oidc.None(),
      { timeout: 10, execute: [oidc.enableNonRepudiationChecks] },
    );
    const metadata = client.serverMetadata();
    if (metadata.issuer !== settings.issuer ||
        metadata.authorization_endpoint !== settings.authorizationEndpoint ||
        metadata.token_endpoint !== settings.tokenEndpoint ||
        metadata.jwks_uri !== settings.jwksUri ||
        !metadata.response_types_supported?.includes("code") ||
        !metadata.code_challenge_methods_supported?.includes("S256") ||
        !metadata.id_token_signing_alg_values_supported?.includes("RS256")) {
      throw new CustomerOidcProviderUnavailableError();
    }
    return { settings, client };
  } catch {
    throw new CustomerOidcProviderUnavailableError();
  }
}

export async function createCustomerOidcAuthorizationUrl(
  discovered: DiscoveredCustomerOidcClient,
  input: { state: string; nonce: string; codeVerifier: string; mode?: "LOGIN" | "STEP_UP" },
): Promise<URL> {
  try {
    const codeChallenge = await oidc.calculatePKCECodeChallenge(input.codeVerifier);
    const stepUp = input.mode === "STEP_UP";
    return oidc.buildAuthorizationUrl(discovered.client, {
      redirect_uri: discovered.settings.redirectUri,
      response_type: "code",
      scope: "openid",
      state: input.state,
      nonce: input.nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      max_age: stepUp ? "0" : "600",
      ...(stepUp ? { prompt: "login" } : {}),
    });
  } catch {
    throw new CustomerOidcProviderUnavailableError();
  }
}

/**
 * openid-client validates the authorization response, state, PKCE, ID-token
 * signature/algorithm, issuer, audience, expiry and nonce. maxAge also requires
 * a recent auth_time claim. This wrapper adds exact issuer and claim-shape
 * checks and returns only the immutable issuer/subject pair.
 */
export async function verifyCustomerOidcAuthorizationResponse(
  discovered: DiscoveredCustomerOidcClient,
  currentUrl: URL,
  input: { state: string; nonce: string; codeVerifier: string; mode?: "LOGIN" | "STEP_UP" },
  now = new Date(),
): Promise<{ issuer: string; subject: string; authenticatedAt: Date }> {
  try {
    const maxAge = input.mode === "STEP_UP" ? 300 : 600;
    const tokens = await oidc.authorizationCodeGrant(discovered.client, currentUrl, {
      expectedState: input.state,
      expectedNonce: input.nonce,
      pkceCodeVerifier: input.codeVerifier,
      maxAge,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims || claims.iss !== discovered.settings.issuer ||
        typeof claims.sub !== "string" || !claims.sub.trim() ||
        typeof claims.auth_time !== "number" || !Number.isFinite(claims.auth_time) ||
        typeof claims.iat !== "number" || !Number.isFinite(claims.iat) ||
        (claims.token_use !== undefined && claims.token_use !== "id") ||
        claims.iat > Math.floor(now.getTime() / 1000) + 60 ||
        claims.auth_time > Math.floor(now.getTime() / 1000) + 60 ||
        now.getTime() - claims.auth_time * 1000 > maxAge * 1000) {
      throw new CustomerOidcProviderUnavailableError();
    }
    return {
      issuer: claims.iss,
      subject: claims.sub,
      authenticatedAt: new Date(claims.auth_time * 1000),
    };
  } catch {
    throw new CustomerOidcProviderUnavailableError();
  }
}
