/**
 * Meta Graph API transport for the WhatsApp Cloud API.
 *
 * Design rules, each of which exists because the alternative is unsafe:
 *
 *  - **Single attempt.** This client never retries a template send. A retry can
 *    deliver twice when the outcome is uncertain. The caller must durably
 *    claim an idempotency key before calling and reconcile unknown outcomes.
 *  - **No provider text in errors.** Responses and exceptions can echo request
 *    data or credentials. Errors contain only bounded codes and generic text.
 *  - **Never invents success or a safe retry.** A 2xx without a usable message
 *    ID, a 5xx, or a transport failure leaves the outcome unknown.
 *  - **Configuration is resolved, not guessed.** Missing or placeholder values
 *    make the client unconstructable rather than sending to a wrong endpoint.
 */

export interface GraphApiConfig {
  phoneNumberId: string;
  accessToken: string;
  apiVersion: string;
  /** Optional; only needed for endpoints that address the WABA directly. */
  wabaId: string | null;
}

export type GraphApiConfigError =
  | "GRAPH_API_NOT_CONFIGURED"
  | "GRAPH_API_PLACEHOLDER_VALUE";

export interface ResolvedGraphApiConfig {
  config: GraphApiConfig | null;
  /** Which environment variable supplied each value; safe to log. */
  sources: Record<string, string>;
  /** Missing variables, by their canonical name. */
  missing: string[];
  error: GraphApiConfigError | null;
}

type Env = Record<string, string | undefined>;

const PLACEHOLDER = /^(REPLACE|CHANGE|TODO|XXX|<|YOUR_|example|placeholder|dummy)/i;

/**
 * Environment names in precedence order.
 *
 * The `WHATSAPP_*` names already used by the repository must keep working.
 * The `META_*` names are the aliases an operator may reasonably expect from
 * Meta's own documentation. Existing names win so a half-completed rename in a
 * secret manager cannot silently change which credential is used.
 */
const ALIASES = {
  accessToken: ["WHATSAPP_ACCESS_TOKEN", "META_ACCESS_TOKEN", "WHATSAPP_SYSTEM_USER_TOKEN"],
  phoneNumberId: ["WHATSAPP_PHONE_NUMBER_ID", "META_PHONE_NUMBER_ID"],
  apiVersion: ["WHATSAPP_CLOUD_API_VERSION", "WHATSAPP_API_VERSION", "META_API_VERSION"],
  wabaId: ["WHATSAPP_BUSINESS_ACCOUNT_ID", "META_WABA_ID", "WHATSAPP_WABA_ID"],
} as const;

function pick(env: Env, names: readonly string[]): { value: string | null; name: string | null } {
  for (const name of names) {
    const raw = env[name]?.trim();
    if (raw) return { value: raw, name };
  }
  return { value: null, name: null };
}

function isPlaceholder(value: string): boolean {
  return PLACEHOLDER.test(value);
}

export function isSupportedApiVersion(value: string): boolean {
  return /^v\d{1,3}\.\d$/.test(value);
}

export function isNumericId(value: string): boolean {
  return /^\d{5,30}$/.test(value);
}

export function resolveGraphApiConfig(env: Env = process.env): ResolvedGraphApiConfig {
  const sources: Record<string, string> = {};
  const missing: string[] = [];

  const token = pick(env, ALIASES.accessToken);
  const phoneNumberId = pick(env, ALIASES.phoneNumberId);
  const apiVersion = pick(env, ALIASES.apiVersion);
  const wabaId = pick(env, ALIASES.wabaId);

  if (token.value) sources.accessToken = token.name!;
  else missing.push("WHATSAPP_ACCESS_TOKEN");

  if (phoneNumberId.value) sources.phoneNumberId = phoneNumberId.name!;
  else missing.push("WHATSAPP_PHONE_NUMBER_ID");

  if (apiVersion.value) sources.apiVersion = apiVersion.name!;
  else missing.push("WHATSAPP_CLOUD_API_VERSION");

  if (wabaId.value) sources.wabaId = wabaId.name!;
  if (missing.length > 0) {
    return { config: null, sources, missing, error: "GRAPH_API_NOT_CONFIGURED" };
  }

  // A placeholder that reaches here would be sent to Meta as though it were a
  // real credential. Refusing is the only safe response.
  for (const [label, picked] of [
    ["accessToken", token],
    ["phoneNumberId", phoneNumberId],
    ["apiVersion", apiVersion],
  ] as const) {
    if (isPlaceholder(picked.value!)) {
      return { config: null, sources, missing: [], error: "GRAPH_API_PLACEHOLDER_VALUE" };
    }
    void label;
  }

  if (token.value!.length < 40 || token.value!.length > 8192 || /[\r\n]/.test(token.value!)) {
    return { config: null, sources, missing: ["WHATSAPP_ACCESS_TOKEN"], error: "GRAPH_API_NOT_CONFIGURED" };
  }
  if (!isNumericId(phoneNumberId.value!)) {
    return { config: null, sources, missing: ["WHATSAPP_PHONE_NUMBER_ID"], error: "GRAPH_API_NOT_CONFIGURED" };
  }
  if (!isSupportedApiVersion(apiVersion.value!)) {
    return { config: null, sources, missing: ["WHATSAPP_CLOUD_API_VERSION"], error: "GRAPH_API_NOT_CONFIGURED" };
  }

  return {
    config: {
      phoneNumberId: phoneNumberId.value!,
      accessToken: token.value!,
      apiVersion: apiVersion.value!,
      wabaId: wabaId.value ?? null,
    },
    sources,
    missing: [],
    error: null,
  };
}

/**
 * The live switch. Both settings are required, and neither is a secret. This
 * mirrors the preflight so configuration and runtime cannot disagree about
 * whether the integration is armed.
 */
export function isLiveSendingArmed(env: Env = process.env): boolean {
  return env.WHATSAPP_PROVIDER?.trim() === "meta_cloud_api"
    && env.ENABLE_LIVE_WHATSAPP?.trim() === "true";
}

export interface SendTemplateRequest {
  to: string;
  templateName: string;
  languageCode: string;
  components?: Array<Record<string, unknown>>;
}

export type GraphErrorKind =
  /** Explicit rate-limit rejection; a later operator-directed retry may be appropriate. */
  | "RETRYABLE"
  /** Never retry without a human: the request or the account is wrong. */
  | "PERMANENT"
  /** The outcome is unknown (timeout, abort, network drop). Retrying may duplicate. */
  | "UNKNOWN";

export class GraphApiError extends Error {
  constructor(
    readonly kind: GraphErrorKind,
    readonly status: number | null,
    readonly graphCode: number | null,
    readonly graphSubcode: number | null,
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "GraphApiError";
  }
}

/** Template payload exactly as Meta documents it; no free-form text path. */
export function buildTemplatePayload(input: SendTemplateRequest): Record<string, unknown> {
  const template: Record<string, unknown> = {
    name: input.templateName,
    language: { code: input.languageCode },
  };
  if (input.components && input.components.length > 0) template.components = input.components;
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: input.to.replace(/^\+/, ""),
    type: "template",
    template,
  };
}

function parseRetryAfter(header: string | null): number | null {
  if (!header || !/^\d{1,6}$/.test(header.trim())) return null;
  const seconds = Number(header);
  return Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 86_400 ? seconds : null;
}

/**
 * Classifies a Graph response. Exported so tests can drive it directly with the
 * exact bodies Meta documents, without a network.
 */
export function classifyGraphFailure(status: number, body: unknown, retryAfter: string | null): GraphApiError {
  const parsed = (body ?? {}) as { error?: { code?: unknown; error_subcode?: unknown } };
  const err = parsed.error ?? {};
  const code = typeof err.code === "number" && Number.isSafeInteger(err.code) && err.code >= 0 ? err.code : null;
  const subcode = typeof err.error_subcode === "number" && Number.isSafeInteger(err.error_subcode) && err.error_subcode >= 0 ? err.error_subcode : null;
  // Never propagate provider text: it may echo tokens, recipients or template parameters.
  const message = `Graph API request failed with status ${status}`;

  // A server or intermediary may have accepted a message before timing out or
  // failing to reply successfully. Never treat these as safe rejections.
  if (status >= 500 || status < 400 || status === 408) {
    return new GraphApiError("UNKNOWN", status, code, subcode, message);
  }
  // Meta documents these as throttling codes, sometimes returned as HTTP 400.
  // This is guidance for human reconciliation, not an automatic resend.
  if (status === 429 || (code !== null && [4, 80007, 130429, 131056].includes(code))) {
    return new GraphApiError("RETRYABLE", status, code, subcode, message, parseRetryAfter(retryAfter));
  }
  return new GraphApiError("PERMANENT", status, code, subcode, message);
}

export interface GraphApiDependencies {
  fetchImpl?: typeof fetch;
  /** Hard deadline for the HTTP exchange. */
  timeoutMs?: number;
}

async function readBoundedResponse(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65_536) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Sends one approved template message. Single attempt, always.
 *
 * The recipient is passed through to Meta as bare digits, which is the format
 * Meta accepts; the caller is responsible for validating E.164 first.
 */
export async function sendWhatsAppTemplateMessage(
  config: GraphApiConfig,
  request: SendTemplateRequest,
  dependencies: GraphApiDependencies = {},
): Promise<{ providerMessageId: string }> {
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const timeoutMs = dependencies.timeoutMs ?? 10000;
  const url = `https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildTemplatePayload(request)),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch {
    // Exception messages and names are untrusted and can contain request data.
    throw new GraphApiError("UNKNOWN", null, null, null, "Graph API transport failed");
  }

  const text = await readBoundedResponse(response);
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }

  if (!response.ok) {
    throw classifyGraphFailure(response.status, body, response.headers.get("retry-after"));
  }

  const messages = (body as { messages?: Array<{ id?: unknown }> } | null)?.messages;
  const id = Array.isArray(messages) ? messages[0]?.id : undefined;
  if (typeof id !== "string" || !/^wamid\.[A-Za-z0-9_+=/.-]{1,1024}$/.test(id) || id.includes(config.accessToken)) {
    // A 2xx may still have delivered; without an ID there is no safe automatic retry.
    throw new GraphApiError("UNKNOWN", response.status, null, null, "Graph API response did not contain a usable message id");
  }
  return { providerMessageId: id };
}

/**
 * Redacts anything that must never reach a log line. Kept deliberately blunt:
 * a partially masked phone number is still personal data.
 */
export function describeGraphConfigForLogs(resolved: ResolvedGraphApiConfig): string {
  const parts = Object.entries(resolved.sources).map(([key, name]) => `${key}<-${name}`);
  return parts.length > 0 ? parts.join(", ") : "no configuration";
}
