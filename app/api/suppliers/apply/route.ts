import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import type { SupplierAcquisitionSource } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { hasTrustedRequestOrigin, resolveSignedClientIp } from "@/lib/services/staff-http-auth";
import {
  SupplierApplicationConflictError,
  SupplierApplicationValidationError,
  submitSupplierApplication,
} from "@/lib/services/submit-supplier-application";
import { consumeSupplierIntakeRateLimit } from "@/lib/services/supplier-intake-rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 8192;

async function readBodyLimited(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function json(body: unknown, status: number, headers: Record<string, string> = {}) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

function readString(body: Record<string, unknown>, key: string): string | undefined {
  return typeof body[key] === "string" ? body[key] as string : undefined;
}

export async function POST(request: NextRequest) {
  if (!hasTrustedRequestOrigin(request)) return json({ submitted: false }, 403);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ submitted: false }, 415);
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return json({ submitted: false }, 413);
  }

  const clientIp = resolveSignedClientIp(request);
  const pepper = process.env.AUTH_RATE_LIMIT_PEPPER ?? "";
  const trustedProxySecret = process.env.TRUSTED_PROXY_IP_HMAC_SECRET ?? "";
  if (!clientIp || Buffer.byteLength(pepper, "utf8") < 32 || Buffer.byteLength(trustedProxySecret, "utf8") < 32) {
    return json({ submitted: false }, 503);
  }

  const keyHash = createHash("sha256").update(`${pepper}:supplier-application:${clientIp}`, "utf8").digest("hex");
  try {
    const rate = await consumeSupplierIntakeRateLimit(db, { keyHash });
    if (!rate.allowed) {
      return json({ submitted: false }, 429, { "Retry-After": String(rate.retryAfterSeconds) });
    }
  } catch {
    return json({ submitted: false }, 503);
  }

  const idempotencyKey = request.headers.get("idempotency-key") ?? "";
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) {
    return json({ submitted: false }, 400);
  }

  let body: unknown;
  try {
    const raw = await readBodyLimited(request);
    if (raw === null) return json({ submitted: false }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ submitted: false }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ submitted: false }, 400);
  }

  const data = body as Record<string, unknown>;
  const referralToken = new URL(request.url).searchParams.get("ref");
  let referralCodeId: string | undefined;
  if (referralToken) {
    if (!/^[A-Za-z0-9_-]{32,64}$/.test(referralToken)) return json({ submitted: false }, 400);
    const tokenHash = createHash("sha256").update(referralToken).digest("hex");
    const referralCode = await db.supplierReferralCode.findUnique({
      where: { tokenHash },
      select: { id: true, expiresAt: true, maxUses: true, useCount: true },
    });
    if (!referralCode || referralCode.expiresAt <= new Date() ||
        (referralCode.maxUses !== null && referralCode.useCount >= referralCode.maxUses)) {
      return json({ submitted: false }, 400);
    }
    referralCodeId = referralCode.id;
  }
  const acquisitionSource: SupplierAcquisitionSource = referralCodeId ? "REFERRAL" : "WEBSITE";

  try {
    const result = await submitSupplierApplication(db, {
      legalName: readString(data, "legalName") ?? "",
      contactName: readString(data, "contactName"),
      businessDescription: readString(data, "businessDescription"),
      tradingName: readString(data, "tradingName"),
      supplierType: readString(data, "supplierType") ?? "",
      productCategories: (readString(data, "productCategories") ?? "").split(",").map((value) => value.trim()).filter(Boolean),
      phoneE164: readString(data, "phoneE164") ?? "",
      email: readString(data, "email"),
      county: readString(data, "county") ?? "",
      locality: readString(data, "locality") ?? "",
      acquisitionSource,
      acquisitionRef: referralCodeId,
      referralCodeId,
      idempotencyKey,
    });
    return json({
      submitted: true,
      applicationId: result.supplierId,
      status: result.status,
      replayed: result.replayed,
    }, result.replayed ? 200 : 201);
  } catch (error) {
    if (error instanceof SupplierApplicationValidationError) return json({ submitted: false }, 400);
    if (error instanceof SupplierApplicationConflictError) return json({ submitted: false }, 409);
    return json({ submitted: false }, 503);
  }
}
