/**
 * WhatsApp Cloud API provisioning preflight.
 *
 * This module judges whether a set of *supplied configuration values* is
 * structurally eligible for Meta WhatsApp Cloud API activation. It never
 * contacts Meta, never activates anything, and never writes a credential.
 *
 * Two rules shape every check here:
 *
 *  1. A preflight verdict is not a fact about Meta. It says "these values are
 *     internally consistent and look like the real thing". Only Meta's own
 *     responses can establish that a WABA, phone number ID or business is real.
 *     Callers must not promote a PASS here into a compatibility claim.
 *  2. Fail closed. A missing, placeholder or malformed value is a BLOCKED
 *     finding, never a warning that activation can ignore.
 */

export type PreflightStatus = "PASS" | "BLOCKED" | "HUMAN";

export interface PreflightFinding {
  /** Stable identifier; tests and the runbook both key off this. */
  key: string;
  status: PreflightStatus;
  /** What was observed, safe to log: never a secret, only a shape. */
  observed: string;
  /** What must happen next. Empty for PASS. */
  remedy: string;
}

export interface PreflightReport {
  /** True only when every finding is PASS and no HUMAN gate is outstanding. */
  ready: boolean;
  findings: PreflightFinding[];
  /** Non-blocking notes that qualify how the verdict may be read. */
  notes: string[];
}

export interface PreflightInput {
  values: Record<string, string | undefined>;
  /** Values the operator asserts are already satisfied outside the environment. */
  ownerAssertions?: Partial<Record<HumanGate, boolean>>;
}

/**
 * Steps that only the portfolio owner can complete inside Meta's own UI. No
 * amount of configuration or code can substitute for these, so they are
 * reported as HUMAN rather than PASS/BLOCKED.
 */
export const HUMAN_GATES = [
  "portfolio_owned_by_operator",
  "business_identity_verified",
  "legal_terms_accepted",
  "number_otp_confirmed",
  "display_name_approved",
  "number_onboarding_path_confirmed",
] as const;

export type HumanGate = (typeof HUMAN_GATES)[number];

export const HUMAN_GATE_LABELS: Record<HumanGate, string> = {
  portfolio_owned_by_operator:
    "The operator holds admin rights on the Meta Business Portfolio that will own the WABA.",
  business_identity_verified:
    "Meta's business verification for the legal entity has been approved (document review).",
  legal_terms_accepted:
    "Meta Business Terms and WhatsApp Business Terms have been accepted by the owner.",
  number_otp_confirmed:
    "The OTP sent to the dedicated number has been entered in WhatsApp Manager.",
  display_name_approved:
    "The WhatsApp display name has passed Meta review.",
  number_onboarding_path_confirmed:
    "The owner has verified the number's eligibility and explicitly approved the coexistence or migration path and its consequences.",
};

const PLACEHOLDER = /^(REPLACE|CHANGE|TODO|XXX|<|YOUR_|example|placeholder|test-|dummy)/i;

/** Same alias precedence as the runtime, so preflight and runtime cannot disagree. */
const ENV_ALIASES: Record<string, string[]> = {
  WHATSAPP_APP_SECRET: ["WHATSAPP_APP_SECRET", "META_APP_SECRET"],
  WHATSAPP_VERIFY_TOKEN: ["WHATSAPP_VERIFY_TOKEN", "META_VERIFY_TOKEN"],
  WHATSAPP_ACCESS_TOKEN: ["WHATSAPP_ACCESS_TOKEN", "META_ACCESS_TOKEN", "WHATSAPP_SYSTEM_USER_TOKEN"],
  WHATSAPP_PHONE_NUMBER_ID: ["WHATSAPP_PHONE_NUMBER_ID", "META_PHONE_NUMBER_ID"],
  WHATSAPP_BUSINESS_ACCOUNT_ID: ["WHATSAPP_BUSINESS_ACCOUNT_ID", "META_WABA_ID", "WHATSAPP_WABA_ID"],
  WHATSAPP_CLOUD_API_VERSION: ["WHATSAPP_CLOUD_API_VERSION", "WHATSAPP_API_VERSION", "META_API_VERSION"],
};

function withAliases(values: Record<string, string | undefined>): Record<string, string | undefined> {
  const resolved = { ...values };
  for (const [canonical, names] of Object.entries(ENV_ALIASES)) {
    if (resolved[canonical]?.trim()) continue;
    for (const name of names) {
      const candidate = resolved[name]?.trim();
      if (candidate) { resolved[canonical] = candidate; break; }
    }
  }
  return resolved;
}

function isPlaceholder(value: string): boolean {
  return PLACEHOLDER.test(value.trim());
}

/** A value that is present, non-placeholder and at least `min` chars long. */
function hasReal(values: Record<string, string | undefined>, key: string, min = 1): boolean {
  const value = values[key]?.trim();
  return Boolean(value) && value!.length >= min && !isPlaceholder(value!);
}

function finding(
  key: string,
  status: PreflightStatus,
  observed: string,
  remedy: string,
): PreflightFinding {
  return { key, status, observed, remedy };
}

/** E.164 shape only; this does not prove the number is reachable or eligible. */
export function isE164(value: string | undefined): boolean {
  return Boolean(value) && /^\+[1-9]\d{7,14}$/.test(value!.trim());
}

/**
 * Meta's Cloud API version strings are `v<major>.<minor>`, and the major must be
 * pinned: a floating or dated value silently changes behaviour mid-flight.
 */
export function isCloudApiVersion(value: string | undefined): boolean {
  return Boolean(value) && /^v\d{1,3}\.\d$/.test(value!.trim());
}

/**
 * Webhook verify tokens are compared byte-for-byte by Meta's challenge request.
 * Requiring the same shape the route already enforces keeps configuration and
 * runtime from disagreeing; short or guessable tokens are unusable regardless.
 */
export function isVerifyToken(value: string | undefined): boolean {
  return Boolean(value) && /^[A-Za-z0-9_-]{32,256}$/.test(value!.trim());
}

/** Meta app secrets are 32 hex characters in practice; enforce a floor only. */
export function isAppSecret(value: string | undefined): boolean {
  return Boolean(value) && /^[A-Za-z0-9]{32,256}$/.test(value!.trim());
}

/** Phone Number IDs are numeric; length varies, so only the character class is fixed. */
export function isPhoneNumberId(value: string | undefined): boolean {
  return Boolean(value) && /^\d{5,30}$/.test(value!.trim());
}

/**
 * The transport is armed only when both switches are explicit. A single switch
 * flipped by mistake must never be enough to send to a real customer.
 */
function isLiveArmed(values: Record<string, string | undefined>): boolean {
  return values.WHATSAPP_PROVIDER?.trim() === "meta_cloud_api"
    && values.ENABLE_LIVE_WHATSAPP?.trim() === "true";
}

const EXPECTED_NUMBER = "+254724317010";

export function evaluatePreflight(input: PreflightInput): PreflightReport {
  const { ownerAssertions = {} } = input;
  const values = withAliases(input.values);
  const findings: PreflightFinding[] = [];
  const notes: string[] = [];

  // --- Number eligibility -------------------------------------------------
  const configuredNumber = values.WHATSAPP_BUSINESS_PHONE_E164?.trim();
  if (!configuredNumber) {
    findings.push(finding(
      "phone_number_configured", "BLOCKED", "absent",
      "Set WHATSAPP_BUSINESS_PHONE_E164 to the dedicated number in E.164 form.",
    ));
  } else if (!isE164(configuredNumber)) {
    findings.push(finding(
      "phone_number_configured", "BLOCKED", "present but not E.164",
      "Use E.164: a leading +, country code, no spaces, brackets or dashes.",
    ));
  } else if (configuredNumber !== EXPECTED_NUMBER) {
    findings.push(finding(
      "phone_number_configured", "BLOCKED", "E.164 but not the approved number",
      `The approved dedicated number is ${EXPECTED_NUMBER}. A different number needs a fresh owner decision.`,
    ));
  } else {
    findings.push(finding(
      "phone_number_configured", "PASS", EXPECTED_NUMBER,
      "",
    ));
  }

  // An app association is not proof that migration is required. Meta may offer
  // coexistence for an eligible number. The owner must verify the actual path;
  // the declared location is configuration, never proof of eligibility.
  const numberLocation = values.WHATSAPP_NUMBER_CURRENT_LOCATION?.trim();
  if (numberLocation === "cloud_api") {
    findings.push(finding("number_migrated", "PASS", "owner-configured as Cloud API", ""));
  } else if (numberLocation === "coexistence") {
    findings.push(finding("number_migrated", "BLOCKED", "coexistence declared; repository synchronization is incomplete",
      "Do not activate coexistence until Meta eligibility is confirmed and history, app-state and message-echo webhooks are implemented and verified."));
  } else if (numberLocation === "not_on_whatsapp") {
    findings.push(finding("number_migrated", "BLOCKED", "owner-configured as not yet on WhatsApp",
      "The owner must verify and approve the correct registration path before the runtime can send."));
  } else if (numberLocation === "business_app") {
    findings.push(finding(
      "number_migrated", "BLOCKED", "reported on the WhatsApp Business mobile app; path unconfirmed",
      "Ask Meta about coexistence and migration consequences. Do not delete or disconnect the app; obtain explicit owner approval before any irreversible action.",
    ));
  } else {
    findings.push(finding(
      "number_migrated", "BLOCKED", numberLocation ? "unrecognised value" : "absent",
      "Set WHATSAPP_NUMBER_CURRENT_LOCATION to business_app, cloud_api, coexistence or not_on_whatsapp only after owner verification.",
    ));
  }

  // --- Credentials and identifiers ---------------------------------------
  const credentialChecks: Array<[string, keyof PreflightValues, (v: string | undefined) => boolean, string]> = [
    ["phone_number_id", "WHATSAPP_PHONE_NUMBER_ID", (v) => v?.trim() === "1410689095470986",
      "Set the owner-reported Phone Number ID and independently verify its association at Meta."],
    ["business_account_id", "WHATSAPP_BUSINESS_ACCOUNT_ID", (v) => v?.trim() === "1577507910876637",
      "Set the owner-reported WABA ID and independently verify its association at Meta."],
    ["cloud_api_version", "WHATSAPP_CLOUD_API_VERSION", isCloudApiVersion,
      "Pin a Graph API version currently supported by Meta; shape alone does not verify support."],
    ["access_token", "WHATSAPP_ACCESS_TOKEN", (v) => hasReal({ v } as never, "v", 40) && v!.trim().length <= 8192 && !/[\r\n]/.test(v!),
      "Supply a server-side system-user token; never a temporary developer token."],
    ["app_secret", "WHATSAPP_APP_SECRET", isAppSecret,
      "Copy the app secret from the Meta app's Basic Settings."],
    ["verify_token", "WHATSAPP_VERIFY_TOKEN", isVerifyToken,
      "Generate at least 32 URL-safe random characters; the same value must be set in Meta's webhook config."],
  ];

  for (const [key, envKey, validate, remedy] of credentialChecks) {
    const value = values[envKey];
    if (!value || !value.trim()) {
      findings.push(finding(key, "BLOCKED", "absent", remedy));
    } else if (isPlaceholder(value)) {
      findings.push(finding(key, "BLOCKED", "placeholder value", remedy));
    } else if (!validate(value)) {
      findings.push(finding(key, "BLOCKED", "present but wrong shape or not the approved identifier", remedy));
    } else {
      // Report shape, never content.
      findings.push(finding(key, "PASS", "present, shape valid", ""));
    }
  }

  // Meta requires business-scoped user ID support even for direct Cloud API
  // integrations. The current phone-only model can flag, but cannot process,
  // phone-less identities. Owner assertions cannot substitute for this code.
  findings.push(finding(
    "business_scoped_identity", "BLOCKED", "phone-less business-scoped users require manual review",
    "Implement and verify business-scoped identity, consent and status processing before activation.",
  ));

  // --- Safety switches ----------------------------------------------------
  if (isLiveArmed(values) || values.WHATSAPP_OUTBOUND_ENABLED?.trim() === "true") {
    // Even a partially armed setup is a blocking fault until the owner gates
    // have been confirmed. Runtime still requires all three switches.
    const gatesOutstanding = HUMAN_GATES.some((gate) => !ownerAssertions[gate]);
    if (gatesOutstanding) {
      findings.push(finding(
        "live_sending_disarmed", "BLOCKED", "live or outbound setting is armed while owner gates are outstanding",
        "Set WHATSAPP_PROVIDER=mock, ENABLE_LIVE_WHATSAPP=false and WHATSAPP_OUTBOUND_ENABLED=false until every owner gate is confirmed.",
      ));
    } else {
      findings.push(finding(
        "live_sending_disarmed", "PASS", "one or more live settings enabled with owner gates asserted; runtime requires all three",
        "",
      ));
    }
  } else {
    findings.push(finding(
      "live_sending_disarmed", "PASS", "live sending disarmed", "",
    ));
  }

  // --- Human gates --------------------------------------------------------
  for (const gate of HUMAN_GATES) {
    if (ownerAssertions[gate]) {
      findings.push(finding(gate, "PASS", "owner asserted", ""));
    } else {
      findings.push(finding(gate, "HUMAN", "not yet confirmed", HUMAN_GATE_LABELS[gate]));
    }
  }

  notes.push(
    "A preflight PASS is not a statement about Meta. It only records that the supplied "
    + "values are consistent; only Meta can confirm that a WABA, number or business exists.",
  );
  notes.push(
    "The number's coexistence or migration eligibility and registration status are not measurable "
    + "without Meta and are therefore never asserted by this preflight.",
  );
  notes.push(
    "Preflight is advisory, not a runtime kill switch: the outbound service can still be armed "
    + "through its configuration. Keep it disarmed until the implementation gaps and operational safety gates are resolved.",
  );

  const ready = findings.every((f) => f.status === "PASS");
  return { ready, findings, notes };
}

type PreflightValues = Record<string, string | undefined>;

/** Redacts a value entirely; used so no log line can leak a credential. */
export function redact(value: string | undefined): string {
  return value && value.trim() ? "<set>" : "<absent>";
}
