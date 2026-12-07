import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  discovery: vi.fn(),
  none: vi.fn(() => "public-client-auth"),
  calculatePKCECodeChallenge: vi.fn(),
  buildAuthorizationUrl: vi.fn(),
  authorizationCodeGrant: vi.fn(),
  enableNonRepudiationChecks: vi.fn(() => "signature-verification"),
}));

vi.mock("openid-client", () => ({
  discovery: mocks.discovery,
  None: mocks.none,
  calculatePKCECodeChallenge: mocks.calculatePKCECodeChallenge,
  buildAuthorizationUrl: mocks.buildAuthorizationUrl,
  authorizationCodeGrant: mocks.authorizationCodeGrant,
  enableNonRepudiationChecks: mocks.enableNonRepudiationChecks,
}));

import {
  createCustomerOidcAuthorizationUrl,
  discoverCustomerOidcClient,
  verifyCustomerOidcAuthorizationResponse,
} from "./customer-oidc-client";

const issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example";
const authorizationEndpoint = "https://jata-foods.auth.us-east-1.amazoncognito.com/oauth2/authorize";
const tokenEndpoint = "https://jata-foods.auth.us-east-1.amazoncognito.com/oauth2/token";
const jwksUri = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example/.well-known/jwks.json";
const redirectUri = "https://jata.example/api/customer/oidc/callback";
const env = {
  CUSTOMER_OIDC_ENABLED: "true",
  CUSTOMER_OIDC_ISSUER: issuer,
  CUSTOMER_IDENTITY_TRUSTED_ISSUERS: issuer,
  CUSTOMER_OIDC_CLIENT_ID: "public-client-id",
  CUSTOMER_OIDC_AUTHORIZATION_ENDPOINT: authorizationEndpoint,
  CUSTOMER_OIDC_TOKEN_ENDPOINT: tokenEndpoint,
  CUSTOMER_OIDC_JWKS_URI: jwksUri,
  CUSTOMER_OIDC_REDIRECT_URI: redirectUri,
  PUBLIC_BASE_URL: "https://jata.example",
};
const metadata = {
  issuer,
  authorization_endpoint: authorizationEndpoint,
  token_endpoint: tokenEndpoint,
  jwks_uri: jwksUri,
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
  id_token_signing_alg_values_supported: ["RS256"],
};
const client = { serverMetadata: () => metadata };
const state = "s".repeat(43);
const nonce = "n".repeat(43);
const codeVerifier = "v".repeat(64);
const now = new Date("2026-12-01T12:00:00.000Z");

describe("customer OIDC client", () => {
  beforeEach(() => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    mocks.discovery.mockResolvedValue(client);
    mocks.none.mockReturnValue("public-client-auth");
    mocks.calculatePKCECodeChallenge.mockResolvedValue("challenge-value");
    mocks.buildAuthorizationUrl.mockImplementation((_client, params) => {
      const url = new URL(authorizationEndpoint);
      for (const [key, value] of Object.entries(params as Record<string, string>)) url.searchParams.set(key, value);
      return url;
    });
    mocks.authorizationCodeGrant.mockResolvedValue({
      claims: () => ({
        iss: issuer, sub: "immutable-subject-123",
        auth_time: Math.floor(now.getTime() / 1000) - 120,
        iat: Math.floor(now.getTime() / 1000) - 60,
      }),
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("discovers only from the configured issuer as a public PKCE client", async () => {
    const result = await discoverCustomerOidcClient();
    expect(result.settings.issuer).toBe(issuer);
    expect(result.client).toBe(client);
    expect(mocks.discovery).toHaveBeenCalledWith(
      new URL(issuer), "public-client-id", {
        id_token_signed_response_alg: "RS256",
        token_endpoint_auth_method: "none",
        response_types: ["code"],
        require_auth_time: true,
      }, "public-client-auth", {
        timeout: 10, execute: [mocks.enableNonRepudiationChecks],
      },
    );
  });

  it("fails closed when discovery changes any pinned endpoint or omits code/PKCE S256", async () => {
    for (const change of [
      { issuer: "https://attacker.example" },
      { authorization_endpoint: "https://attacker.example/authorize" },
      { token_endpoint: "https://attacker.example/token" },
      { jwks_uri: "https://attacker.example/jwks" },
      { response_types_supported: ["token"] },
      { code_challenge_methods_supported: ["plain"] },
      { id_token_signing_alg_values_supported: ["HS256"] },
    ]) {
      mocks.discovery.mockResolvedValueOnce({ serverMetadata: () => ({ ...metadata, ...change }) });
      await expect(discoverCustomerOidcClient()).rejects.toThrow();
    }
  });

  it("does not discover when provider activation is disabled", async () => {
    vi.stubEnv("CUSTOMER_OIDC_ENABLED", "false");
    await expect(discoverCustomerOidcClient()).rejects.toThrow();
    expect(mocks.discovery).not.toHaveBeenCalled();
  });

  it("builds authorization-code requests with exact callback, nonce, state and PKCE S256", async () => {
    const discovered = await discoverCustomerOidcClient();
    const url = await createCustomerOidcAuthorizationUrl(discovered, { state, nonce, codeVerifier });
    expect(mocks.calculatePKCECodeChallenge).toHaveBeenCalledWith(codeVerifier);
    expect(mocks.buildAuthorizationUrl).toHaveBeenCalledWith(client, {
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid",
      state,
      nonce,
      code_challenge: "challenge-value",
      code_challenge_method: "S256",
      max_age: "600",
    });
    expect(url.origin).toBe(new URL(authorizationEndpoint).origin);
  });

  it("requests fresh provider authentication for step-up and enforces the shorter auth_time bound", async () => {
    const discovered = await discoverCustomerOidcClient();
    await createCustomerOidcAuthorizationUrl(discovered, { state, nonce, codeVerifier, mode: "STEP_UP" });
    expect(mocks.buildAuthorizationUrl).toHaveBeenCalledWith(client, expect.objectContaining({
      state, nonce, max_age: "0", prompt: "login",
    }));
    const result = await verifyCustomerOidcAuthorizationResponse(
      discovered,
      new URL(`${redirectUri}?code=authorization-code&state=${state}`),
      { state, nonce, codeVerifier, mode: "STEP_UP" },
      now,
    );
    expect(mocks.authorizationCodeGrant).toHaveBeenCalledWith(client, expect.any(URL), expect.objectContaining({ maxAge: 300 }));
    expect(result.authenticatedAt).toEqual(new Date((Math.floor(now.getTime() / 1000) - 120) * 1000));
    const nowSeconds = Math.floor(now.getTime() / 1000);
    mocks.authorizationCodeGrant.mockResolvedValueOnce({ claims: () => ({
      iss: issuer, sub: "immutable-subject-123", auth_time: nowSeconds - 301, iat: nowSeconds - 60,
    }) });
    await expect(verifyCustomerOidcAuthorizationResponse(
      discovered,
      new URL(`${redirectUri}?code=stale-code&state=${state}`),
      { state, nonce, codeVerifier, mode: "STEP_UP" },
      now,
    )).rejects.toThrow();
  });

  it("requires the library to validate state, nonce, PKCE, ID token and recent auth_time", async () => {
    const discovered = await discoverCustomerOidcClient();
    const result = await verifyCustomerOidcAuthorizationResponse(
      discovered,
      new URL(`${redirectUri}?code=authorization-code&state=${state}`),
      { state, nonce, codeVerifier },
      now,
    );
    expect(mocks.authorizationCodeGrant).toHaveBeenCalledWith(client, expect.any(URL), {
      expectedState: state,
      expectedNonce: nonce,
      pkceCodeVerifier: codeVerifier,
      maxAge: 600,
      idTokenExpected: true,
    });
    expect(result).toEqual({
      issuer,
      subject: "immutable-subject-123",
      authenticatedAt: new Date((Math.floor(now.getTime() / 1000) - 120) * 1000),
    });
  });

  it("rejects wrong issuer, missing subject, future issued-at and stale auth_time claims", async () => {
    const discovered = await discoverCustomerOidcClient();
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const invalidClaims = [
      { iss: "https://attacker.example", sub: "subject", auth_time: nowSeconds - 120, iat: nowSeconds - 60 },
      { iss: issuer, sub: " ", auth_time: nowSeconds - 120, iat: nowSeconds - 60 },
      { iss: issuer, sub: "subject", auth_time: nowSeconds - 120, iat: nowSeconds + 61 },
      { iss: issuer, sub: "subject", auth_time: nowSeconds - 601, iat: nowSeconds - 60 },
      { iss: issuer, sub: "subject", auth_time: nowSeconds - 120, iat: nowSeconds - 60, token_use: "access" },
    ];
    for (const claims of invalidClaims) {
      mocks.authorizationCodeGrant.mockResolvedValueOnce({ claims: () => claims });
      await expect(verifyCustomerOidcAuthorizationResponse(
        discovered,
        new URL(`${redirectUri}?code=code&state=${state}`),
        { state, nonce, codeVerifier },
        now,
      )).rejects.toThrow();
    }
  });
});
