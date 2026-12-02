import { describe, expect, it } from "vitest";
import {
  assertCustomerOidcDiscovery, buildCustomerOidcAuthorizationUrl,
  CustomerOidcConfigurationError, loadCustomerOidcConfig,
} from "./customer-oidc-config";

const validEnv = {
  CUSTOMER_OIDC_ENABLED: "true",
  CUSTOMER_OIDC_ISSUER: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example",
  CUSTOMER_IDENTITY_TRUSTED_ISSUERS: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example",
  CUSTOMER_OIDC_CLIENT_ID: "example-public-client",
  CUSTOMER_OIDC_AUTHORIZATION_ENDPOINT: "https://jata-foods.auth.us-east-1.amazoncognito.com/oauth2/authorize",
  CUSTOMER_OIDC_TOKEN_ENDPOINT: "https://jata-foods.auth.us-east-1.amazoncognito.com/oauth2/token",
  CUSTOMER_OIDC_JWKS_URI: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example/.well-known/jwks.json",
  CUSTOMER_OIDC_REDIRECT_URI: "https://jata.example/api/customer/oidc/callback",
  PUBLIC_BASE_URL: "https://jata.example",
};

const randomValue = "a".repeat(43);

describe("customer OIDC configuration boundary", () => {
  it("is disabled unless explicitly enabled", () => {
    expect(loadCustomerOidcConfig({ ...validEnv, CUSTOMER_OIDC_ENABLED: "false" } as Record<string, string | undefined>)).toBeNull();
    expect(loadCustomerOidcConfig({} as Record<string, string | undefined>)).toBeNull();
  });

  it("requires complete canonical HTTPS endpoints and an exact application callback", () => {
    expect(loadCustomerOidcConfig(validEnv as Record<string, string | undefined>)).toMatchObject({
      issuer: validEnv.CUSTOMER_OIDC_ISSUER,
      clientId: validEnv.CUSTOMER_OIDC_CLIENT_ID,
      redirectUri: validEnv.CUSTOMER_OIDC_REDIRECT_URI,
      responseType: "code",
      codeChallengeMethod: "S256",
      scopes: ["openid"],
    });
    for (const change of [
      { CUSTOMER_IDENTITY_TRUSTED_ISSUERS: "https://attacker.example" },
      { CUSTOMER_OIDC_CLIENT_ID: "" },
      { CUSTOMER_OIDC_CLIENT_ID: "public client" },
      { CUSTOMER_OIDC_ISSUER: "http://identity.example.test/tenant" },
      { CUSTOMER_OIDC_TOKEN_ENDPOINT: "http://identity.example.test/token" },
      { CUSTOMER_OIDC_JWKS_URI: "https://user:password@example.test/keys" },
      { CUSTOMER_OIDC_AUTHORIZATION_ENDPOINT: "https://auth.example.test/authorize?next=https://evil.example" },
      { CUSTOMER_OIDC_REDIRECT_URI: "https://evil.example/api/customer/oidc/callback" },
      { CUSTOMER_OIDC_REDIRECT_URI: "https://jata.example/api/customer/oidc/callback?next=https://evil.example" },
      { PUBLIC_BASE_URL: "http://jata.example" },
      { CUSTOMER_OIDC_ISSUER: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example/" },
    ]) {
      expect(() => loadCustomerOidcConfig({ ...validEnv, ...change } as Record<string, string | undefined>))
        .toThrow(CustomerOidcConfigurationError);
    }
  });

  it("rejects discovery metadata that changes issuer or any security endpoint", () => {
    const config = loadCustomerOidcConfig(validEnv as Record<string, string | undefined>)!;
    assertCustomerOidcDiscovery(config, {
      issuer: config.issuer,
      authorization_endpoint: config.authorizationEndpoint,
      token_endpoint: config.tokenEndpoint,
      jwks_uri: config.jwksUri,
    });
    for (const change of [
      { issuer: "https://attacker.example" },
      { authorization_endpoint: "https://attacker.example/authorize" },
      { token_endpoint: "https://attacker.example/token" },
      { jwks_uri: "https://attacker.example/jwks" },
    ]) {
      expect(() => assertCustomerOidcDiscovery(config, {
        issuer: config.issuer,
        authorization_endpoint: config.authorizationEndpoint,
        token_endpoint: config.tokenEndpoint,
        jwks_uri: config.jwksUri,
        ...change,
      })).toThrow(CustomerOidcConfigurationError);
    }
  });

  it("builds authorization-code requests with PKCE S256, state, nonce and fixed callback", () => {
    const config = loadCustomerOidcConfig(validEnv as Record<string, string | undefined>)!;
    const url = new URL(buildCustomerOidcAuthorizationUrl(config, {
      state: randomValue, nonce: "b".repeat(43), codeChallenge: "c".repeat(43),
    }));
    expect(url.origin).toBe("https://jata-foods.auth.us-east-1.amazoncognito.com");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe(validEnv.CUSTOMER_OIDC_REDIRECT_URI);
    expect(url.searchParams.get("scope")).toBe("openid");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe("c".repeat(43));
    expect(url.searchParams.get("state")).toBe(randomValue);
    expect(url.searchParams.get("nonce")).toBe("b".repeat(43));
    expect(url.searchParams.get("max_age")).toBe("600");
    for (const value of ["short", "contains spaces", "x".repeat(44)]) {
      expect(() => buildCustomerOidcAuthorizationUrl(config, {
        state: value, nonce: "b".repeat(43), codeChallenge: "c".repeat(43),
      })).toThrow(CustomerOidcConfigurationError);
    }
  });
});
