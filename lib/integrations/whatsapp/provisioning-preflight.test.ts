import { describe, expect, it } from "vitest";
import {
  evaluatePreflight,
  isAppSecret,
  isCloudApiVersion,
  isE164,
  isPhoneNumberId,
  isVerifyToken,
  redact,
  HUMAN_GATES,
} from "./provisioning-preflight";

/**
 * A complete, plausible configuration. Every test starts from a *ready* baseline
 * and breaks exactly one thing, so a passing test proves that one check works
 * rather than that the aggregate happened to be false.
 */
const READY_VALUES: Record<string, string> = {
  WHATSAPP_BUSINESS_PHONE_E164: "+254724317010",
  WHATSAPP_NUMBER_CURRENT_LOCATION: "not_on_whatsapp",
  WHATSAPP_PHONE_NUMBER_ID: "109876543210987",
  WHATSAPP_CLOUD_API_VERSION: "v21.0",
  WHATSAPP_ACCESS_TOKEN: "EAAG" + "x".repeat(120),
  WHATSAPP_APP_SECRET: "a".repeat(32),
  WHATSAPP_VERIFY_TOKEN: "b".repeat(40),
  WHATSAPP_PROVIDER: "mock",
  ENABLE_LIVE_WHATSAPP: "false",
};

const ALL_GATES_ACKNOWLEDGED = Object.fromEntries(
  HUMAN_GATES.map((gate) => [gate, true]),
) as Record<(typeof HUMAN_GATES)[number], boolean>;

function withValues(patch: Record<string, string | undefined>) {
  return evaluatePreflight({ values: { ...READY_VALUES, ...patch } });
}

function statusOf(report: ReturnType<typeof evaluatePreflight>, key: string) {
  return report.findings.find((f) => f.key === key)?.status;
}

describe("WhatsApp provisioning preflight", () => {
  it("passes a complete configuration with every owner gate acknowledged", () => {
    const report = evaluatePreflight({
      values: READY_VALUES,
      ownerAssertions: ALL_GATES_ACKNOWLEDGED,
    });
    expect(report.findings.filter((f) => f.status !== "PASS")).toEqual([]);
    expect(report.ready).toBe(true);
  });

  it("is not ready while any owner-only gate is outstanding, even if everything else passes", () => {
    const report = evaluatePreflight({ values: READY_VALUES });
    expect(report.ready).toBe(false);
    for (const gate of HUMAN_GATES) expect(statusOf(report, gate)).toBe("HUMAN");

    const oneMissing = evaluatePreflight({
      values: READY_VALUES,
      ownerAssertions: { ...ALL_GATES_ACKNOWLEDGED, business_identity_verified: false },
    });
    expect(oneMissing.ready).toBe(false);
    expect(statusOf(oneMissing, "business_identity_verified")).toBe("HUMAN");
  });

  it("blocks a placeholder or malformed credential instead of treating it as set", () => {
    for (const bad of [
      "REPLACE_WITH_META_PHONE_NUMBER_ID",
      "CHANGE_ME",
      "",
      undefined,
    ]) {
      const report = withValues({ WHATSAPP_PHONE_NUMBER_ID: bad });
      expect(statusOf(report, "phone_number_id")).toBe("BLOCKED");
      expect(report.ready).toBe(false);
    }
    expect(statusOf(withValues({ WHATSAPP_CLOUD_API_VERSION: "latest" }), "cloud_api_version")).toBe("BLOCKED");
    expect(statusOf(withValues({ WHATSAPP_VERIFY_TOKEN: "short" }), "verify_token")).toBe("BLOCKED");
    expect(statusOf(withValues({ WHATSAPP_APP_SECRET: "abc" }), "app_secret")).toBe("BLOCKED");
    expect(statusOf(withValues({ WHATSAPP_ACCESS_TOKEN: "EAABshort" }), "access_token")).toBe("BLOCKED");
  });

  it("accepts only the approved dedicated number in E.164 form", () => {
    expect(statusOf(withValues({ WHATSAPP_BUSINESS_PHONE_E164: "0724317010" }), "phone_number_configured")).toBe("BLOCKED");
    expect(statusOf(withValues({ WHATSAPP_BUSINESS_PHONE_E164: "+254724317011" }), "phone_number_configured")).toBe("BLOCKED");
    const ok = withValues({});
    expect(statusOf(ok, "phone_number_configured")).toBe("PASS");
    expect(ok.findings.find((f) => f.key === "phone_number_configured")?.observed).toBe("+254724317010");
  });

  it("refuses to call a number migrated while it is still on the WhatsApp Business app", () => {
    const report = withValues({ WHATSAPP_NUMBER_CURRENT_LOCATION: "business_app" });
    expect(statusOf(report, "number_migrated")).toBe("BLOCKED");
    expect(report.ready).toBe(false);

    expect(statusOf(withValues({ WHATSAPP_NUMBER_CURRENT_LOCATION: undefined }), "number_migrated")).toBe("BLOCKED");
    expect(statusOf(withValues({ WHATSAPP_NUMBER_CURRENT_LOCATION: "cloud_api" }), "number_migrated")).toBe("PASS");
  });

  it("treats live sending armed before the owner gates as a blocking fault", () => {
    const armed = withValues({ WHATSAPP_PROVIDER: "meta_cloud_api", ENABLE_LIVE_WHATSAPP: "true" });
    expect(statusOf(armed, "live_sending_disarmed")).toBe("BLOCKED");
    expect(armed.ready).toBe(false);

    // Both switches are required: one alone must not arm anything.
    expect(statusOf(withValues({ WHATSAPP_PROVIDER: "meta_cloud_api" }), "live_sending_disarmed")).toBe("PASS");
    expect(statusOf(withValues({ ENABLE_LIVE_WHATSAPP: "true" }), "live_sending_disarmed")).toBe("PASS");

    const armedAndApproved = evaluatePreflight({
      values: { ...READY_VALUES, WHATSAPP_PROVIDER: "meta_cloud_api", ENABLE_LIVE_WHATSAPP: "true" },
      ownerAssertions: ALL_GATES_ACKNOWLEDGED,
    });
    expect(statusOf(armedAndApproved, "live_sending_disarmed")).toBe("PASS");
    expect(armedAndApproved.ready).toBe(true);
  });

  it("never echoes a credential value, only its presence", () => {
    const report = withValues({});
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(READY_VALUES.WHATSAPP_ACCESS_TOKEN);
    expect(serialized).not.toContain(READY_VALUES.WHATSAPP_APP_SECRET);
    expect(serialized).not.toContain(READY_VALUES.WHATSAPP_VERIFY_TOKEN);
    expect(serialized).not.toContain(READY_VALUES.WHATSAPP_PHONE_NUMBER_ID);
    expect(redact("secret")).toBe("<set>");
    expect(redact("")).toBe("<absent>");
  });

  it("keeps its claim boundary explicit in the notes", () => {
    const report = withValues({});
    const notes = report.notes.join(" ");
    expect(notes).toMatch(/not a statement about Meta/i);
    expect(notes).toMatch(/eligibility/i);
  });

  it("validates the individual shapes the runbook tells the operator to produce", () => {
    expect(isE164("+254724317010")).toBe(true);
    expect(isE164("254724317010")).toBe(false);
    expect(isCloudApiVersion("v21.0")).toBe(true);
    expect(isCloudApiVersion("v21")).toBe(false);
    expect(isVerifyToken("c".repeat(31))).toBe(false);
    expect(isVerifyToken("c".repeat(32))).toBe(true);
    expect(isAppSecret("f".repeat(32))).toBe(true);
    expect(isPhoneNumberId("12345")).toBe(true);
    expect(isPhoneNumberId("+254724317010")).toBe(false);
  });
});
