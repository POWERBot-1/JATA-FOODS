/**
 * The proposal model exists in Prisma schema and review-only SQL, but no approved,
 * ordered migration can be applied while the repository migration history is
 * incomplete. Keep every proposal API hard-disabled until a reviewed migration
 * is approved and applied; do not use an environment variable to bypass this gate.
 */
export function isSupplierProductProposalSchemaReady(): boolean {
  return false;
}

/**
 * There is no supported supplier login callback or HTTP-only cookie lifecycle.
 * `issueSupplierCommerceSession` is an internal primitive with no production
 * route caller, so supplier workspace APIs remain unavailable until that flow is
 * implemented and reviewed.
 */
export function isSupplierCommerceAuthenticationSupported(): boolean {
  return false;
}
