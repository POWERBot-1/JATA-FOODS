/**
 * Customer OIDC configuration boundary.
 *
 * This module validates deployment-supplied endpoints and callback origin.
 * OIDC discovery and ID-token validation are delegated to the pinned
 * openid-client integration. Provider activation remains explicit and default-off.
 */
export interface CustomerOidcConfig {
  issuer: string;
  clientId: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  redirectUri: string;
  scopes: readonly ["openid"];
  responseType: "code";
  codeChallengeMethod: "S256";
}

export class CustomerOidcConfigurationError extends Error {
  constructor() {
    super("Customer identity provider is unavailable");
    this.name = "CustomerOidcConfigurationError";
  }
}

function required(value: string | undefined): string {
  const normalized = value?.trim() ?? "";
  if (!normalized || normalized.length > 2048) throw new CustomerOidcConfigurationError();
  return normalized;
}

function httpsUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new CustomerOidcConfigurationError(); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (url.port && url.port !== "443") || url.href !== value) throw new CustomerOidcConfigurationError();
  return url;
}

/**
 * Returns null when the provider is not explicitly enabled. No fallback
 * issuer, client ID, callback, or endpoint is supplied by application code.
 */
export function loadCustomerOidcConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CustomerOidcConfig | null {
  if (env.CUSTOMER_OIDC_ENABLED !== "true") return null;

  const issuer = required(env.CUSTOMER_OIDC_ISSUER);
  const trustedIssuers = new Set((env.CUSTOMER_IDENTITY_TRUSTED_ISSUERS ?? "")
    .split(",").map(value => value.trim()).filter(Boolean));
  if (!trustedIssuers.has(issuer)) throw new CustomerOidcConfigurationError();
  const clientId = required(env.CUSTOMER_OIDC_CLIENT_ID);
  const authorizationEndpoint = required(env.CUSTOMER_OIDC_AUTHORIZATION_ENDPOINT);
  const tokenEndpoint = required(env.CUSTOMER_OIDC_TOKEN_ENDPOINT);
  const jwksUri = required(env.CUSTOMER_OIDC_JWKS_URI);
  const redirectUri = required(env.CUSTOMER_OIDC_REDIRECT_URI);
  const publicBase = required(env.PUBLIC_BASE_URL);

  const issuerUrl = httpsUrl(issuer);
  if (issuerUrl.search || issuerUrl.pathname === "/" || issuerUrl.pathname.endsWith("/")) {
    throw new CustomerOidcConfigurationError();
  }
  const authorizationUrl = httpsUrl(authorizationEndpoint);
  const tokenUrl = httpsUrl(tokenEndpoint);
  const jwksUrl = httpsUrl(jwksUri);
  const callbackUrl = httpsUrl(redirectUri);
  let baseUrl: URL;
  try { baseUrl = new URL(publicBase); } catch { throw new CustomerOidcConfigurationError(); }
  if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password ||
      (baseUrl.port && baseUrl.port !== "443") || baseUrl.pathname !== "/" ||
      baseUrl.search || baseUrl.hash) {
    throw new CustomerOidcConfigurationError();
  }

  // The callback is fixed to this application route. Configuration cannot
  // redirect authentication codes to an arbitrary host or path.
  const expectedCallback = new URL("/api/customer/oidc/callback", baseUrl.origin);
  if (callbackUrl.origin !== expectedCallback.origin ||
      callbackUrl.pathname !== expectedCallback.pathname ||
      callbackUrl.search || callbackUrl.hash || clientId.length > 256 || /\s/.test(clientId)) {
    throw new CustomerOidcConfigurationError();
  }

  // Do not silently normalize the issuer. OIDC issuer comparison is exact.
  if (issuerUrl.href !== issuer) throw new CustomerOidcConfigurationError();

  return {
    issuer,
    clientId,
    authorizationEndpoint: authorizationUrl.href,
    tokenEndpoint: tokenUrl.href,
    jwksUri: jwksUrl.href,
    redirectUri: callbackUrl.href,
    scopes: ["openid"],
    responseType: "code",
    codeChallengeMethod: "S256",
  };
}

export interface CustomerOidcDiscoveryDocument {
  issuer?: unknown;
  authorization_endpoint?: unknown;
  token_endpoint?: unknown;
  jwks_uri?: unknown;
}

/** Exact metadata comparison; this is not token or signature verification. */
export function assertCustomerOidcDiscovery(
  config: CustomerOidcConfig,
  discovery: CustomerOidcDiscoveryDocument,
): void {
  if (discovery.issuer !== config.issuer ||
      discovery.authorization_endpoint !== config.authorizationEndpoint ||
      discovery.token_endpoint !== config.tokenEndpoint ||
      discovery.jwks_uri !== config.jwksUri) {
    throw new CustomerOidcConfigurationError();
  }
}

export function buildCustomerOidcAuthorizationUrl(
  config: CustomerOidcConfig,
  input: { state: string; nonce: string; codeChallenge: string },
): string {
  for (const value of [input.state, input.nonce, input.codeChallenge]) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new CustomerOidcConfigurationError();
  }
  const url = new URL(config.authorizationEndpoint);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("response_type", config.responseType);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", config.scopes.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("nonce", input.nonce);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", config.codeChallengeMethod);
  url.searchParams.set("max_age", "600");
  return url.href;
}
