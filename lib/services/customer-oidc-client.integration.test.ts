import { createServer, type Server } from "node:http";
import { generateKeyPairSync, randomBytes, sign as signJwt } from "node:crypto";
import * as oidc from "openid-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLIENT_ID = "jata-local-oidc-test-client";
const REDIRECT_URI = "https://rp.example.test/api/customer/oidc/callback";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const forgedKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: "jwk" });
const jwks = {
  keys: [{
    kty: "RSA", use: "sig", alg: "RS256", kid: "jata-test-rsa",
    n: publicJwk.n, e: publicJwk.e,
  }],
};

let server: Server;
let issuer = "";
let client: oidc.Configuration;
let expectedCode = "";
let expectedCodeVerifier = "";
let tokenClaims: Record<string, unknown> = {};
let signatureMode: "valid" | "forged" | "unknown-kid" = "valid";
const consumedCodes = new Set<string>();
let tokenRequests = 0;

function json(response: import("node:http").ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function jwt(claims: Record<string, unknown>): string {
  const header = {
    alg: "RS256",
    kid: signatureMode === "unknown-kid" ? "unknown-key" : "jata-test-rsa",
    typ: "JWT",
  };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode(header)}.${encode(claims)}`;
  const signer = signatureMode === "forged" ? forgedKeys.privateKey : privateKey;
  return `${input}.${signJwt("RSA-SHA256", Buffer.from(input), signer).toString("base64url")}`;
}

async function readForm(request: import("node:http").IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

async function createLogin(overrides: Record<string, unknown> = {}) {
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const codeVerifier = oidc.randomPKCECodeVerifier();
  const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
  expectedCode = `code-${randomBytes(16).toString("hex")}`;
  expectedCodeVerifier = codeVerifier;
  signatureMode = "valid";
  const now = Math.floor(Date.now() / 1000);
  tokenClaims = {
    iss: issuer,
    aud: CLIENT_ID,
    sub: "immutable-test-subject",
    exp: now + 300,
    iat: now,
    auth_time: now - 30,
    nonce,
    ...overrides,
  };
  return {
    state,
    nonce,
    codeVerifier,
    callback: new URL(`${REDIRECT_URI}?code=${encodeURIComponent(expectedCode)}&state=${encodeURIComponent(state)}`),
    checks: {
      expectedState: state,
      expectedNonce: nonce,
      pkceCodeVerifier: codeVerifier,
      maxAge: 600,
      idTokenExpected: true,
    },
    codeChallenge,
  };
}

beforeAll(async () => {
  server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/.well-known/openid-configuration") {
      return json(response, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["none"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (request.method === "GET" && request.url === "/jwks") return json(response, 200, jwks);
    if (request.method === "POST" && request.url === "/token") {
      tokenRequests += 1;
      const form = await readForm(request);
      const code = form.get("code") ?? "";
      if (code !== expectedCode || consumedCodes.has(code) ||
          form.get("code_verifier") !== expectedCodeVerifier ||
          form.get("redirect_uri") !== REDIRECT_URI ||
          form.get("client_id") !== CLIENT_ID) {
        return json(response, 400, { error: "invalid_grant" });
      }
      consumedCodes.add(code);
      return json(response, 200, {
        access_token: "synthetic-access-token-not-persisted",
        token_type: "Bearer",
        expires_in: 300,
        id_token: jwt(tokenClaims),
      });
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Local OIDC test server did not bind");
  issuer = `http://127.0.0.1:${address.port}`;
  // HTTP is allowed only in this isolated loopback test. Production discovery
  // never enables allowInsecureRequests and rejects non-HTTPS configuration.
  client = await oidc.discovery(
    new URL(issuer),
    CLIENT_ID,
    undefined,
    oidc.None(),
    { execute: [oidc.allowInsecureRequests, oidc.enableNonRepudiationChecks], timeout: 5 },
  );
});

afterAll(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) =>
    server.close(error => error ? reject(error) : resolve()));
});

describe("openid-client cryptographic OIDC integration against a local test issuer", () => {
  it("accepts a valid RS256 ID token after state, nonce, PKCE, audience and auth_time checks", async () => {
    const login = await createLogin();
    const tokens = await oidc.authorizationCodeGrant(client, login.callback, login.checks);
    expect(tokens.claims()?.sub).toBe("immutable-test-subject");
  });

  it("rejects a forged ID-token signature", async () => {
    const login = await createLogin();
    signatureMode = "forged";
    await expect(oidc.authorizationCodeGrant(client, login.callback, login.checks)).rejects.toThrow();
  });

  it("rejects an unknown signing key identifier", async () => {
    const login = await createLogin();
    signatureMode = "unknown-kid";
    await expect(oidc.authorizationCodeGrant(client, login.callback, login.checks)).rejects.toThrow();
  });

  it("rejects wrong issuer, wrong audience and wrong nonce", async () => {
    for (const claims of [
      { iss: "https://attacker.example.test" },
      { aud: "different-client" },
      { nonce: "different-nonce" },
    ]) {
      const login = await createLogin(claims);
      await expect(oidc.authorizationCodeGrant(client, login.callback, login.checks)).rejects.toThrow();
    }
  });

  it("rejects expired ID tokens and stale auth_time", async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = await createLogin({ exp: now - 3600 });
    await expect(oidc.authorizationCodeGrant(client, expired.callback, expired.checks)).rejects.toThrow();

    const stale = await createLogin({ auth_time: now - 1200 });
    await expect(oidc.authorizationCodeGrant(client, stale.callback, stale.checks)).rejects.toThrow();
  });

  it("rejects mismatched state before contacting the token endpoint", async () => {
    const login = await createLogin();
    const before = tokenRequests;
    const callback = new URL(login.callback);
    callback.searchParams.set("state", "attacker-state");
    await expect(oidc.authorizationCodeGrant(client, callback, login.checks)).rejects.toThrow();
    expect(tokenRequests).toBe(before);
  });

  it("rejects an incorrect PKCE verifier and consumes an authorization code only once", async () => {
    const wrongVerifierLogin = await createLogin();
    await expect(oidc.authorizationCodeGrant(client, wrongVerifierLogin.callback, {
      ...wrongVerifierLogin.checks, pkceCodeVerifier: "incorrect-verifier",
    })).rejects.toThrow();

    const replayLogin = await createLogin();
    await oidc.authorizationCodeGrant(client, replayLogin.callback, replayLogin.checks);
    await expect(oidc.authorizationCodeGrant(client, replayLogin.callback, replayLogin.checks)).rejects.toThrow();
  });
});
