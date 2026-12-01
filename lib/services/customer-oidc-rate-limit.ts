import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import type { PrismaClient } from "@/generated/prisma/client";
import { consumeSupplierIntakeRateLimit } from "./supplier-intake-rate-limit";

export async function consumeCustomerOidcStartRateLimit(
  db: PrismaClient,
  clientIp: string,
  now = new Date(),
): Promise<boolean> {
  const pepper = process.env.CUSTOMER_OIDC_RATE_LIMIT_HMAC_PEPPER?.trim() ?? "";
  if (isIP(clientIp) === 0 || Buffer.byteLength(pepper, "utf8") < 32 ||
      !Number.isFinite(now.getTime())) return false;

  const keyHash = createHmac("sha256", pepper)
    .update(`customer-oidc-start-ip:${clientIp}`, "utf8")
    .digest("hex");
  const result = await consumeSupplierIntakeRateLimit(db, { keyHash, now });
  return result.allowed;
}
