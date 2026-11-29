export type StaffRole =
  | "OWNER"
  | "SECURITY"
  | "OPERATIONS"
  | "PROCUREMENT"
  | "FINANCE"
  | "SUPPORT"
  | "AUDITOR";

export type StaffAccountStatus = "PENDING" | "ACTIVE" | "SUSPENDED" | "CLOSED";

export type StaffPermission =
  | "catalogue:read"
  | "catalogue:write"
  | "buyer:read"
  | "buyer:write"
  | "quote:read"
  | "quote:create"
  | "supplier:read"
  | "supplier:review"
  | "procurement:read"
  | "procurement:create"
  | "procurement:approve"
  | "inventory:read"
  | "inventory:write"
  | "delivery:read"
  | "delivery:dispatch"
  | "payment:read"
  | "payment:reconcile"
  | "security:manage"
  | "staff:manage"
  | "audit:read";

export interface VerifiedStaffPrincipal {
  subject: string;
  role: StaffRole;
  status: StaffAccountStatus;
  authenticated: boolean;
  mfaVerified: boolean;
}

const rolePermissions: Record<StaffRole, readonly StaffPermission[]> = {
  OWNER: [
    "catalogue:read", "catalogue:write", "buyer:read", "buyer:write",
    "quote:read", "quote:create", "supplier:read", "supplier:review",
    "procurement:read", "procurement:create", "procurement:approve",
    "inventory:read", "inventory:write", "delivery:read", "delivery:dispatch",
    "payment:read", "payment:reconcile", "security:manage", "staff:manage",
    "audit:read",
  ],
  SECURITY: ["security:manage", "staff:manage", "audit:read"],
  OPERATIONS: [
    "catalogue:read", "buyer:read", "quote:read", "quote:create",
    "supplier:read", "procurement:read", "inventory:read", "inventory:write",
    "delivery:read", "delivery:dispatch", "audit:read",
  ],
  PROCUREMENT: [
    "catalogue:read", "buyer:read", "quote:read", "quote:create",
    "supplier:read", "supplier:review", "procurement:read", "procurement:create",
    "inventory:read", "audit:read",
  ],
  FINANCE: ["buyer:read", "quote:read", "procurement:read", "payment:read", "payment:reconcile", "audit:read"],
  SUPPORT: ["buyer:read", "quote:read", "catalogue:read", "delivery:read"],
  AUDITOR: [
    "catalogue:read", "buyer:read", "quote:read", "supplier:read",
    "procurement:read", "inventory:read", "delivery:read", "payment:read",
    "audit:read",
  ],
};

export class AuthorizationDeniedError extends Error {
  constructor() {
    super("Access denied");
    this.name = "AuthorizationDeniedError";
  }
}

/**
 * This policy accepts only a principal already verified by a trusted server-side
 * authentication adapter. Never construct this object from request JSON, headers,
 * query parameters or browser-controlled role claims.
 */
export function hasStaffPermission(
  principal: VerifiedStaffPrincipal | null | undefined,
  permission: StaffPermission,
): boolean {
  if (!principal || principal.authenticated !== true) return false;
  if (principal.status !== "ACTIVE" || principal.mfaVerified !== true) return false;
  if (!(principal.role in rolePermissions)) return false;

  // Financial disbursement is intentionally not a permission in this RBAC model.
  // Payouts require a separately approved, dual-control workflow.
  return rolePermissions[principal.role].includes(permission);
}

export function requireStaffPermission(
  principal: VerifiedStaffPrincipal | null | undefined,
  permission: StaffPermission,
): VerifiedStaffPrincipal {
  if (!hasStaffPermission(principal, permission)) throw new AuthorizationDeniedError();
  return principal as VerifiedStaffPrincipal;
}

export function canAccessBuyerRecord(
  principal: VerifiedStaffPrincipal | null | undefined,
  requestedBuyerId: string,
  permission: "buyer:read" | "buyer:write",
  ownBuyerId?: string,
): boolean {
  void ownBuyerId; // retained for compatibility; never used as proof of authority.
  if (!principal || principal.authenticated !== true || principal.status !== "ACTIVE") return false;
  if (!requestedBuyerId || !principal.mfaVerified) return false;

  // Staff access is governed by explicit staff permissions. Buyer principals are
  // not represented by StaffRole and must use a separate verified buyer session.
  if (principal.subject.startsWith("buyer:")) {
    // There is no verified customer-session authority yet; a subject prefix
    // and a caller-supplied buyer ID are not proof of buyer membership.
    return false;
  }
  return hasStaffPermission(principal, permission);
}
