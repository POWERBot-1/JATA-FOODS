import { describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { sendConsentedWhatsAppTemplate, WHATSAPP_SEND_AUDIT_ACTION, type SendInput } from "./send-consented-whatsapp-template";

// Every transport below is a fake; no test can reach Meta or a customer.
const NOW = new Date("2026-11-28T10:00:00.000Z");
const ENV = {
  WHATSAPP_PROVIDER: "meta_cloud_api", ENABLE_LIVE_WHATSAPP: "true", WHATSAPP_OUTBOUND_ENABLED: "true",
  WHATSAPP_ACCESS_TOKEN: "EAAG" + "x".repeat(100), WHATSAPP_PHONE_NUMBER_ID: "1410689095470986", WHATSAPP_BUSINESS_ACCOUNT_ID: "1577507910876637",
  WHATSAPP_CLOUD_API_VERSION: "v21.0", WHATSAPP_BUSINESS_PHONE_E164: "+254724317010", WHATSAPP_NUMBER_CURRENT_LOCATION: "cloud_api",
};
const INPUT: SendInput = {
  buyerId: "buyer-1", to: "+15550100123", templateName: "approved_template", languageCode: "en",
  components: [{ type: "body", parameters: [{ type: "text", text: "synthetic private parameter" }] }],
  idempotencyKey: "synthetic-intent-key-0001", actorStaffUserId: "owner-1", staffSessionId: "session-1", mfaVerifiedAt: NOW,
};
const dependencies = (fetchImpl: typeof fetch) => ({ env: ENV, fetchImpl, now: () => NOW });

function setup(overrides: {
  role?: string;
  revoked?: boolean;
  consents?: Array<{ buyerId: string; status: string }>;
  contacts?: Array<{ buyerId: string }>;
} = {}) {
  const records = new Map<string, { requestHash: string; response: unknown }>();
  const session = vi.fn().mockResolvedValue({ staffUserId: "owner-1", mfaVerifiedAt: NOW,
    expiresAt: new Date(NOW.getTime() + 60_000), revokedAt: overrides.revoked ? NOW : null });
  const actor = vi.fn().mockResolvedValue({ status: "ACTIVE", role: overrides.role ?? "OWNER", mfaEnforced: true,
    mfaCredential: { verifiedAt: NOW, enabledAt: NOW } });
  const consent = vi.fn().mockResolvedValue(overrides.consents ?? [{ buyerId: "buyer-1", status: "GRANTED" }]);
  const contacts = vi.fn().mockResolvedValue(overrides.contacts ?? [{ buyerId: "buyer-1" }]);
  const audit = vi.fn().mockImplementation(async () => ({ id: `audit-${audit.mock.calls.length}` }));
  const findUnique = vi.fn().mockImplementation(async ({ where }: { where: { scope_key: { key: string; scope: string } } }) => {
    if (where.scope_key.scope === "whatsapp.outbound.control.v1") return { requestHash: "jata-whatsapp-control-v1", response: { state: "ACTIVE" }, expiresAt: null };
    return records.get(where.scope_key.key) ?? null;
  });
  const createRecord = vi.fn().mockImplementation(async ({ data }: { data: { key: string; requestHash: string; response: unknown } }) => {
    records.set(data.key, { requestHash: data.requestHash, response: data.response });
    return {};
  });
  const updateRecord = vi.fn().mockImplementation(async ({ where, data }: { where: { scope_key: { key: string } }; data: { response: unknown } }) => {
    const record = records.get(where.scope_key.key)!;
    record.response = data.response;
    return {};
  });
  const queryRaw = vi.fn().mockResolvedValue([{ blocked: false }]);
  const tx = {
    staffSession: { findUnique: session }, staffUser: { findUnique: actor },
    messagingConsent: { findMany: consent }, buyerContact: { findMany: contacts },
    auditEvent: { create: audit }, idempotencyRecord: { findUnique, create: createRecord, update: updateRecord },
    whatsAppInboundMessage: { findFirst: vi.fn().mockResolvedValue(null) }, $queryRaw: queryRaw,
  };
  const db = { ...tx, $transaction: vi.fn(async (callback: (client: unknown) => unknown) => callback(tx)) } as unknown as PrismaClient;
  return { db, session, actor, consent, contacts, audit, findUnique, createRecord, updateRecord, queryRaw, records };
}

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  return vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;
}
const accepted = () => respond(200, { messages: [{ id: "wamid.synthetic" }] });

describe("owner-authorized WhatsApp outbound template path", () => {
  it("requires all three switches and does not touch the database or network when disarmed", async () => {
    for (const env of [{}, { ...ENV, WHATSAPP_PROVIDER: "mock" }, { ...ENV, ENABLE_LIVE_WHATSAPP: "false" },
      { ...ENV, WHATSAPP_OUTBOUND_ENABLED: "false" }, { ...ENV, WHATSAPP_OUTBOUND_ENABLED: undefined }]) {
      const { db } = setup(); const fetchImpl = accepted();
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, { env, fetchImpl, now: () => NOW }))
        .toMatchObject({ state: "DISABLED", reason: "LIVE_SENDING_DISARMED" });
      expect(db.$transaction).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("rejects missing and placeholder credentials before any attempt", async () => {
    const { db } = setup(); const fetchImpl = accepted();
    const outcome = await sendConsentedWhatsAppTemplate(db, INPUT, {
      env: { ...ENV, WHATSAPP_ACCESS_TOKEN: "REPLACE_WITH_META_SYSTEM_USER_ACCESS_TOKEN" }, fetchImpl, now: () => NOW,
    });
    expect(outcome).toMatchObject({ state: "DISABLED", reason: "CONFIGURATION_INVALID" });
    expect(db.$transaction).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("blocks the reported app location, unimplemented coexistence and a mismatched business number", async () => {
    for (const env of [{ ...ENV, WHATSAPP_NUMBER_CURRENT_LOCATION: "business_app" },
      { ...ENV, WHATSAPP_NUMBER_CURRENT_LOCATION: "coexistence" },
      { ...ENV, WHATSAPP_BUSINESS_PHONE_E164: "+15550100123" },
      { ...ENV, WHATSAPP_BUSINESS_ACCOUNT_ID: "999999999999999" },
      { ...ENV, WHATSAPP_PHONE_NUMBER_ID: "999999999999999" }]) {
      const { db } = setup(); const fetchImpl = accepted();
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, { env, fetchImpl, now: () => NOW }))
        .toMatchObject({ state: "DISABLED", reason: "CONFIGURATION_INVALID" });
      expect(db.$transaction).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("fails closed when the durable control is absent, malformed, paused or unreadable", async () => {
    for (const control of [null, { requestHash: "invalid", response: { state: "ACTIVE" }, expiresAt: null },
      { requestHash: "jata-whatsapp-control-v1", response: { state: "PAUSED" }, expiresAt: null },
      { requestHash: "jata-whatsapp-control-v1", response: { state: "ACTIVE" }, expiresAt: new Date() }]) {
      const { db, findUnique } = setup(); const fetchImpl = accepted();
      const original = findUnique.getMockImplementation()!;
      findUnique.mockImplementation((args) => args.where.scope_key.scope === "whatsapp.outbound.control.v1" ? Promise.resolve(control) : original(args));
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "DISABLED", reason: "OUTBOUND_PAUSED" });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    const { db, findUnique } = setup(); const fetchImpl = accepted();
    findUnique.mockRejectedValue(new Error("unavailable"));
    expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "DISABLED", reason: "DATABASE_UNAVAILABLE" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rechecks pause after committing a claim and before network access", async () => {
    const { db, findUnique } = setup(); const fetchImpl = accepted();
    const original = findUnique.getMockImplementation()!; let reads = 0;
    findUnique.mockImplementation((args) => {
      if (args.where.scope_key.scope === "whatsapp.outbound.control.v1" && ++reads === 2) {
        return Promise.resolve({ requestHash: "jata-whatsapp-control-v1", response: { state: "PAUSED" }, expiresAt: null });
      }
      return original(args);
    });
    expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "DISABLED", reason: "OUTBOUND_PAUSED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects malformed destinations, templates, intent keys and parameter shapes", async () => {
    const bad: SendInput[] = [
      { ...INPUT, to: "0700000000" }, { ...INPUT, templateName: "Bad Template" },
      { ...INPUT, languageCode: "english" }, { ...INPUT, idempotencyKey: "short" },
      { ...INPUT, components: [{ text: "x".repeat(5000) }] },
    ];
    for (const input of bad) {
      const { db } = setup(); const fetchImpl = accepted();
      expect(await sendConsentedWhatsAppTemplate(db, input, dependencies(fetchImpl)))
        .toMatchObject({ state: "REFUSED", reason: "INVALID_REQUEST" });
      expect(db.$transaction).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("requires an active OWNER session and recent, enrolled MFA", async () => {
    for (const options of [{ role: "OPERATIONS" }, { revoked: true }]) {
      const { db, audit } = setup(options); const fetchImpl = accepted();
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl)))
        .toMatchObject({ state: "REFUSED", reason: "AUTHORIZATION_DENIED" });
      expect(audit).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
    }
    const { db } = setup(); const fetchImpl = accepted();
    expect(await sendConsentedWhatsAppTemplate(db, { ...INPUT, mfaVerifiedAt: new Date(NOW.getTime() - 600_000) }, dependencies(fetchImpl)))
      .toMatchObject({ state: "REFUSED", reason: "AUTHORIZATION_DENIED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rechecks owner expiry after lock waits and again immediately before transport", async () => {
    const expired = new Date(NOW.getTime() + 60_000);
    {
      const { db, audit, createRecord } = setup(); const fetchImpl = accepted(); let checks = 0;
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, { env: ENV, fetchImpl, now: () => ++checks === 1 ? NOW : expired }))
        .toMatchObject({ state: "REFUSED", reason: "AUTHORIZATION_DENIED" });
      expect(audit).not.toHaveBeenCalled(); expect(createRecord).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
    }
    {
      const { db, audit } = setup(); const fetchImpl = accepted(); let checks = 0;
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, { env: ENV, fetchImpl, now: () => ++checks <= 3 ? NOW : expired }))
        .toMatchObject({ state: "REFUSED", reason: "AUTHORIZATION_DENIED" });
      expect(audit).toHaveBeenCalledTimes(2); expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("requires the buyer's consent and honors a revocation on any shared address", async () => {
    for (const consents of [[], [{ buyerId: "buyer-2", status: "GRANTED" }],
      [{ buyerId: "buyer-1", status: "GRANTED" }, { buyerId: "buyer-2", status: "REVOKED" }]]) {
      const { db, audit } = setup({ consents }); const fetchImpl = accepted();
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl)))
        .toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
      expect(audit).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("honors a durable inbound opt-out even if a later consent row says granted", async () => {
    const { db } = setup(); const fetchImpl = accepted();
    vi.mocked(db.whatsAppInboundMessage.findFirst).mockResolvedValueOnce({ id: "stop-1" } as never);
    expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl)))
      .toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("honors an address-level opt-out without a valid inbound message row", async () => {
    const { db, findUnique } = setup(); const fetchImpl = accepted();
    const original = findUnique.getMockImplementation()!;
    findUnique.mockImplementation((args) => args.where.scope_key.scope === "whatsapp.consent.address-opt-out.v1"
      ? Promise.resolve({ id: "durable-stop" }) : original(args));
    expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl)))
      .toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses mismatched, inactive or ambiguous buyer contacts", async () => {
    for (const contacts of [[], [{ buyerId: "buyer-2" }], [{ buyerId: "buyer-1" }, { buyerId: "buyer-2" }]]) {
      const { db, audit } = setup({ contacts }); const fetchImpl = accepted();
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl)))
        .toMatchObject({ state: "REFUSED", reason: "RECIPIENT_MISMATCH" });
      expect(audit).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("blocks new sends while an unidentifiable inbound requires review", async () => {
    const { db, queryRaw, audit } = setup(); const fetchImpl = accepted();
    queryRaw.mockResolvedValue([{ blocked: true }]);
    expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl)))
      .toMatchObject({ state: "REFUSED", reason: "UNHANDLED_INBOUND_REQUIRES_REVIEW" });
    expect(audit).not.toHaveBeenCalled(); expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("writes an append-only attempt before one send and a separate result after it", async () => {
    const { db, audit, createRecord, queryRaw } = setup(); const fetchImpl = accepted();
    const outcome = await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl));
    expect(outcome).toMatchObject({ state: "SENT", providerMessageId: "wamid.synthetic", replayed: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1); expect(audit).toHaveBeenCalledTimes(2);
    expect(createRecord.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(fetchImpl).mock.invocationCallOrder[0]);
    expect(audit.mock.calls[0][0].data).toMatchObject({ action: WHATSAPP_SEND_AUDIT_ACTION, metadata: { phase: "ATTEMPTED" } });
    expect(audit.mock.calls[1][0].data.metadata).toMatchObject({ phase: "SENT" });
    expect(JSON.stringify(audit.mock.calls)).not.toContain("wamid.synthetic");
    expect(queryRaw).toHaveBeenCalledTimes(14);
    const persisted = JSON.stringify(audit.mock.calls) + JSON.stringify(createRecord.mock.calls);
    expect(persisted).not.toContain(ENV.WHATSAPP_ACCESS_TOKEN);
    expect(persisted).not.toContain(INPUT.to);
    expect(persisted).not.toContain("synthetic private parameter");
    expect(persisted).not.toContain(INPUT.idempotencyKey);
  });

  it("returns a prior result on the same key and rejects a key reused for a different intent", async () => {
    const { db } = setup(); const fetchImpl = accepted();
    const first = await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl));
    const replay = await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl));
    expect(first).toMatchObject({ state: "SENT", replayed: false });
    expect(replay).toMatchObject({ state: "SENT", replayed: true });
    expect(await sendConsentedWhatsAppTemplate(db, { ...INPUT, templateName: "different_template" }, dependencies(fetchImpl)))
      .toMatchObject({ state: "REFUSED", reason: "IDEMPOTENCY_CONFLICT", replayed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not expose a cached provider result if authorization expires during its read", async () => {
    const { db, audit } = setup(); const fetchImpl = accepted();
    expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "SENT" });
    let checks = 0;
    const replay = await sendConsentedWhatsAppTemplate(db, INPUT, { env: ENV, fetchImpl,
      now: () => ++checks === 1 ? NOW : new Date(NOW.getTime() + 60_000) });
    expect(replay).toMatchObject({ state: "REFUSED", reason: "AUTHORIZATION_DENIED", auditEventId: null });
    expect(replay).not.toHaveProperty("providerMessageId");
    expect(fetchImpl).toHaveBeenCalledTimes(1); expect(audit).toHaveBeenCalledTimes(2);
  });

  it("reauthorizes the owner after an idempotency uniqueness conflict before returning a result", async () => {
    for (const scenario of ["authorized", "revoked", "expired-after-read"] as const) {
      const { db, session, audit } = setup(); const fetchImpl = accepted();
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "SENT" });
      vi.mocked(db.$transaction).mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2002", clientVersion: "test" }));
      if (scenario === "revoked") session.mockResolvedValue({ staffUserId: "owner-1", mfaVerifiedAt: NOW,
        expiresAt: new Date(NOW.getTime() + 60_000), revokedAt: NOW });
      let checks = 0;
      const result = await sendConsentedWhatsAppTemplate(db, INPUT, { env: ENV, fetchImpl, now: () =>
        scenario === "expired-after-read" && ++checks > 1 ? new Date(NOW.getTime() + 60_000) : NOW });
      if (scenario === "authorized") expect(result).toMatchObject({ state: "SENT", replayed: true, providerMessageId: "wamid.synthetic" });
      else {
        expect(result).toMatchObject({ state: "REFUSED", reason: "AUTHORIZATION_DENIED", auditEventId: null });
        expect(result).not.toHaveProperty("providerMessageId");
      }
      expect(fetchImpl).toHaveBeenCalledTimes(1); expect(audit).toHaveBeenCalledTimes(2);
    }
  });

  it("fails closed if conflict recovery cannot read the exact intent", async () => {
    const unique = () => new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2002", clientVersion: "test" });
    const missing = setup(); const missingFetch = accepted();
    vi.mocked(missing.db.$transaction).mockRejectedValueOnce(unique());
    expect(await sendConsentedWhatsAppTemplate(missing.db, INPUT, dependencies(missingFetch)))
      .toMatchObject({ state: "DISABLED", reason: "DATABASE_UNAVAILABLE" });
    expect(missingFetch).not.toHaveBeenCalled();

    const unreadable = setup(); const fetchImpl = accepted();
    expect(await sendConsentedWhatsAppTemplate(unreadable.db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "SENT" });
    vi.mocked(unreadable.db.$transaction).mockRejectedValueOnce(unique()).mockRejectedValueOnce(new Error("synthetic database outage"));
    const result = await sendConsentedWhatsAppTemplate(unreadable.db, INPUT, dependencies(fetchImpl));
    expect(result).toMatchObject({ state: "DISABLED", reason: "DATABASE_UNAVAILABLE" });
    expect(result).not.toHaveProperty("providerMessageId"); expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("records rate limits and retry-after but never retries automatically", async () => {
    const { db } = setup(); const fetchImpl = respond(429, { error: { code: 130429, message: ENV.WHATSAPP_ACCESS_TOKEN } }, { "retry-after": "30" });
    const first = await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl));
    expect(first).toMatchObject({ state: "FAILED", kind: "RETRYABLE", graphCode: 130429, retryAfterSeconds: 30 });
    expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "FAILED", replayed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("records transport errors, 5xx and malformed success as UNKNOWN, without replaying", async () => {
    const fetches = [
      vi.fn().mockRejectedValue(new Error("synthetic transport failure")) as unknown as typeof fetch,
      respond(503, { error: { code: 1 } }), respond(200, { messages: [] }),
    ];
    for (const fetchImpl of fetches) {
      const { db, audit } = setup();
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "FAILED", kind: "UNKNOWN" });
      expect(audit.mock.calls[1][0].data.metadata.phase).toBe("UNKNOWN");
      expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "FAILED", kind: "UNKNOWN", replayed: true });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it("rechecks consent under the same address lock immediately before sending", async () => {
    const { db, consent, audit } = setup(); const fetchImpl = accepted();
    consent.mockResolvedValueOnce([{ buyerId: "buyer-1", status: "GRANTED" }]).mockResolvedValueOnce([{ buyerId: "buyer-1", status: "REVOKED" }]);
    expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "REFUSED", reason: "CONSENT_NOT_GRANTED" });
    expect(audit).toHaveBeenCalledTimes(2); expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("leaves an ambiguous committed intent when recording the final outcome fails", async () => {
    const { db, updateRecord } = setup(); const fetchImpl = accepted();
    updateRecord.mockRejectedValueOnce(new Error("synthetic database outage"));
    expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "FAILED", kind: "UNKNOWN" });
    expect(await sendConsentedWhatsAppTemplate(db, INPUT, dependencies(fetchImpl))).toMatchObject({ state: "IN_PROGRESS_OR_UNKNOWN", replayed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
