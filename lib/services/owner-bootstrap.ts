import { timingSafeEqual } from "node:crypto";
import { PrismaClient } from "@/generated/prisma/client";
import { hashPassword } from "./auth-crypto";

const BOOTSTRAP_STATE_ID = "initial-owner";

export class OwnerBootstrapRejectedError extends Error {
  constructor() {
    super("Initial owner bootstrap is unavailable or has already been completed");
    this.name = "OwnerBootstrapRejectedError";
  }
}

function validBootstrapSecret(provided: string, configured: string): boolean {
  if (typeof provided !== "string" || typeof configured !== "string") return false;
  const providedBytes = Buffer.from(provided, "utf8");
  const configuredBytes = Buffer.from(configured, "utf8");
  if (configuredBytes.length < 32 || providedBytes.length !== configuredBytes.length) return false;
  return timingSafeEqual(providedBytes, configuredBytes);
}

function isUniqueOrSerializationConflict(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "P2002" || error.code === "P2034";
}

/**
 * One-time bootstrap for the first OWNER principal.
 *
 * The bootstrap token must come from a secret manager and is never persisted.
 * The owner is created PENDING with MFA enforced and cannot issue a session
 * until a separate, reviewed MFA enrolment and activation flow is completed.
 * This function deliberately does not issue a session or activate the account.
 */
export async function bootstrapInitialOwner(
  db: PrismaClient,
  input: {
    bootstrapToken: string;
    configuredBootstrapToken: string;
    email: string;
    displayName: string;
    password: string;
    now?: Date;
  },
): Promise<{ staffUserId: string; email: string; status: "PENDING" }> {
  if (!validBootstrapSecret(input.bootstrapToken, input.configuredBootstrapToken)) {
    throw new OwnerBootstrapRejectedError();
  }

  const email = input.email.trim().toLowerCase();
  const displayName = input.displayName.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      displayName.length < 2 || displayName.length > 120) {
    throw new Error("Valid owner email and display name are required");
  }

  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid bootstrap timestamp");
  const passwordHash = await hashPassword(input.password);

  try {
    return await db.$transaction(async (tx) => {
      const completed = await tx.ownerBootstrapState.findUnique({
        where: { id: BOOTSTRAP_STATE_ID },
        select: { id: true },
      });
      if (completed) throw new OwnerBootstrapRejectedError();

      const owner = await tx.staffUser.create({
        data: {
          email,
          displayName,
          role: "OWNER",
          status: "PENDING",
          mfaEnforced: true,
          passwordHash,
        },
        select: { id: true, email: true, status: true },
      });

      await tx.ownerBootstrapState.create({
        data: {
          id: BOOTSTRAP_STATE_ID,
          ownerUserId: owner.id,
          completedAt: now,
        },
      });

      await tx.auditEvent.create({
        data: {
          actorId: null,
          action: "INITIAL_OWNER_BOOTSTRAPPED",
          entityType: "StaffUser",
          entityId: owner.id,
          metadata: { role: "OWNER", status: "PENDING", mfaEnforced: true },
          createdAt: now,
        },
      });

      return { staffUserId: owner.id, email: owner.email, status: "PENDING" as const };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error instanceof OwnerBootstrapRejectedError) throw error;
    if (isUniqueOrSerializationConflict(error)) throw new OwnerBootstrapRejectedError();
    throw error;
  }
}
