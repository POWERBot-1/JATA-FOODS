import { Prisma, PrismaClient } from "@/generated/prisma/client";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;

export interface SupplierIntakeRateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export async function consumeSupplierIntakeRateLimit(
  db: PrismaClient,
  input: { keyHash: string; now?: Date },
): Promise<SupplierIntakeRateLimitResult> {
  const now = input.now ?? new Date();
  if (!/^[a-f0-9]{64}$/.test(input.keyHash) || !Number.isFinite(now.getTime())) {
    throw new Error("Valid hashed rate-limit key and timestamp are required");
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        const current = await tx.publicIntakeRateLimitBucket.findUnique({
          where: { keyHash: input.keyHash },
        });
        if (!current) {
          await tx.publicIntakeRateLimitBucket.create({
            data: { keyHash: input.keyHash, windowStartedAt: now, attempts: 1 },
          });
          return { allowed: true, retryAfterSeconds: 0 };
        }

        if (current.blockedUntil && current.blockedUntil > now) {
          return {
            allowed: false,
            retryAfterSeconds: Math.max(1, Math.ceil((current.blockedUntil.getTime() - now.getTime()) / 1000)),
          };
        }

        if (now.getTime() - current.windowStartedAt.getTime() >= WINDOW_MS) {
          await tx.publicIntakeRateLimitBucket.update({
            where: { id: current.id },
            data: { windowStartedAt: now, attempts: 1, blockedUntil: null },
          });
          return { allowed: true, retryAfterSeconds: 0 };
        }

        if (current.attempts >= MAX_ATTEMPTS) {
          const blockedUntil = new Date(now.getTime() + WINDOW_MS);
          await tx.publicIntakeRateLimitBucket.update({
            where: { id: current.id },
            data: { blockedUntil },
          });
          return {
            allowed: false,
            retryAfterSeconds: Math.ceil(WINDOW_MS / 1000),
          };
        }

        await tx.publicIntakeRateLimitBucket.update({
          where: { id: current.id },
          data: { attempts: { increment: 1 } },
        });
        return { allowed: true, retryAfterSeconds: 0 };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError &&
          (error.code === "P2034" || error.code === "P2002") && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Supplier intake rate-limit transaction retry limit exceeded");
}
