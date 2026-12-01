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
 * the discovery issuer; we additionally pin all security endpoints to the
 * deployment's explicit allow-list and require code + PKCE S256 support.
 */
export async function discoverCustomerOidcClient(): Promise<DiscoveredCustomerOidcClient> {
  const settings = loadCustomerOidcConfig();
  if (!settings) throw new CustomerOidcProviderUnavailableError();

  try {
    const client = await oidc.discovery(
      new URL(settings.issuer),
      settings.clientId,
      undefined,
      oidc.None(),
      { timeout: 10 },
    );
    const metadata = client.serverMetadata();
    if (metadata.issuer !== settings.issuer ||
        metadata.authorization_endpoint !== settings.authorizationEndpoint ||
        metadata.token_endpoint !== settings.tokenEndpoint ||
        metadata.jwks_uri !== settings.jwksUri ||
        !metadata.response_types_supported?.includes("code") ||
        !metadata.code_challenge_methods_supported?.includes("S256")) {
      throw new CustomerOidcProviderUnavailableError();
    }
    return { settings, client };
  } catch {
    throw new CustomerOidcProviderUnavailableError();
  }
}

export function buildCustomerOidcAuthorizationRequest(
  discovered: DiscoveredCustomerOidcClient,
  input: { state: string; nonce: string; codeVerifier: string },
): URL {
  try {
    const challenge = oidc.calculatePKCECodeChallenge(input.codeVerifier);
    // The challenge calculation is asynchronous; callers should use the async
    // helper below. This guard prevents accidental use of an unresolved value.
    void challenge;
    throw new CustomerOidcProviderUnavailableError();
  } catch {
    throw new CustomerOidcProviderUnavailableError();
  }
}

export async function createCustomerOidcAuthorizationUrl(
  discovered: DiscoveredCustomerOidcClient,
  input: { state: string; nonce: string; codeVerifier: string },
): Promise<URL> {
  try {
    const codeChallenge = await oidc.calculatePKCECodeChallenge(input.codeVerifier);
    return oidc.buildAuthorizationUrl(discovered.client, {
      redirect_uri: discovered.settings.redirectUri,
      response_type: "code",
      scope: "openid",
      state: input.state,
      nonce: input.nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      max_age: "600",
    });
  } catch {
    throw new CustomerOidcProviderUnavailableError();
  }
}

export async function verifyCustomerOidcAuthorizationResponse(
  discovered: DiscoveredCustomerOidcClient,
  currentUrl: URL,
  input: { state: string; nonce: string; codeVerifier: string },
  now = new Date(),
): Promise<{ issuer: string; subject: string; authenticatedAt: Date }> {
  try {
    const tokens = await oidc.authorizationCodeGrant(discovered.client, currentUrl, {
      expectedState: input.state,
      expectedNonce: input.nonce,
      pkceCodeVerifier: input.codeVerifier,
      maxAge: 600,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims || claims.iss !== discovered.settings.issuer ||
        typeof claims.sub !== "string" || !claims.sub.trim() ||
        typeof claims.auth_time !== "number" || !Number.isFinite(claims.auth_time) ||
        typeof claims.iat !== "number" || !Number.isFinite(claims.iat) ||
        claims.iat > Math.floor(now.getTime() / 1000) + 60 ||
        claims.auth_time > Math.floor(now.getTime() / 1000) + 60) {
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
