/**
 * Credential preflight for WhatsApp Cloud API activation.
 *
 *   npm run whatsapp:preflight
 *   npm run whatsapp:preflight -- --assert-gate number_otp_confirmed ...
 *
 * Reads configuration from the environment only. Never contacts Meta, never
 * writes a file, and never prints a credential value: findings describe the
 * *shape* of a value ("present, shape valid"), not its content.
 *
 * Exit code 0 means every finding is PASS. Exit code 1 means at least one
 * BLOCKED or HUMAN finding remains, which is the normal outcome before the
 * owner has completed Meta's own steps.
 */
import { evaluatePreflight, HUMAN_GATES } from "../../lib/integrations/whatsapp/provisioning-preflight.ts";

const ENV_KEYS = [
  "WHATSAPP_BUSINESS_PHONE_E164",
  "WHATSAPP_NUMBER_CURRENT_LOCATION",
  "WHATSAPP_PHONE_NUMBER_ID",
  "META_PHONE_NUMBER_ID",
  "WHATSAPP_BUSINESS_ACCOUNT_ID",
  "META_WABA_ID",
  "WHATSAPP_WABA_ID",
  "WHATSAPP_CLOUD_API_VERSION",
  "WHATSAPP_API_VERSION",
  "META_API_VERSION",
  "WHATSAPP_ACCESS_TOKEN",
  "META_ACCESS_TOKEN",
  "WHATSAPP_SYSTEM_USER_TOKEN",
  "WHATSAPP_APP_SECRET",
  "META_APP_SECRET",
  "WHATSAPP_VERIFY_TOKEN",
  "META_VERIFY_TOKEN",
  "WHATSAPP_PROVIDER",
  "ENABLE_LIVE_WHATSAPP",
  "WHATSAPP_OUTBOUND_ENABLED",
];

function parseAssertedGates(argv) {
  const asserted = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== "--assert-gate") continue;
    const gate = argv[i + 1];
    if (!gate || !HUMAN_GATES.includes(gate)) {
      throw new Error(
        `unknown gate: ${gate ?? "<none>"}\nvalid gates: ${HUMAN_GATES.join(", ")}`,
      );
    }
    asserted[gate] = true;
  }
  return asserted;
}

const values = {};
for (const key of ENV_KEYS) values[key] = process.env[key];

let ownerAssertions;
try {
  ownerAssertions = parseAssertedGates(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

const report = evaluatePreflight({ values, ownerAssertions });

const symbols = { PASS: "[PASS]   ", BLOCKED: "[BLOCKED]", HUMAN: "[HUMAN]  " };
for (const f of report.findings) {
  console.log(`${symbols[f.status]} ${f.key}: ${f.observed}`);
  if (f.remedy) console.log(`           -> ${f.remedy}`);
}

console.log("");
for (const note of report.notes) console.log(`note: ${note}`);
console.log("");
console.log(report.ready
  ? "PREFLIGHT PASS: configuration is consistent. This says nothing about Meta's own records."
  : "PREFLIGHT NOT READY: resolve every BLOCKED finding and confirm every HUMAN gate.");
process.exit(report.ready ? 0 : 1);
