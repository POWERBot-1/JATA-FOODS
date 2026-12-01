import type { NextRequest } from "next/server";
import { hasTrustedRequestOrigin } from "./staff-http-auth";

export const CUSTOMER_SESSION_COOKIE = "jata_customer_session";
const MAX_CUSTOMER_JSON_BYTES = 8192;

export function hasTrustedCustomerOrigin(request: NextRequest): boolean {
  if (!hasTrustedRequestOrigin(request)) return false;
  try {
    // Never allow authentication traffic over HTTP in production, regardless
    // of whether an operator accidentally configured an HTTP public origin.
    return process.env.NODE_ENV !== "production" || new URL(process.env.PUBLIC_BASE_URL ?? "").protocol === "https:";
  } catch { return false; }
}

export function customerCookieIsSecure(): boolean {
  if (process.env.NODE_ENV === "production") return true;
  try { return new URL(process.env.PUBLIC_BASE_URL ?? "").protocol === "https:"; } catch { return false; }
}

export function hasCustomerJsonContentType(request: NextRequest): boolean {
  return /^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "");
}

/** Bound the streamed body as well as the advertised Content-Length. */
export async function readCustomerJson(request: NextRequest): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_CUSTOMER_JSON_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_CUSTOMER_JSON_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}
