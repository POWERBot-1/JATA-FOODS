/**
 * A deliberately unroutable fallback for server imports during builds and
 * fail-closed behavior when the runtime database is not configured. Database
 * migrations and other real database commands must use an explicit DATABASE_URL
 * through prisma.config.ts; this value is never a database target.
 */
export const MISSING_DATABASE_URL = "postgresql://missing:missing@database-not-configured.invalid:5432/jata_foods";

export function resolveRuntimeDatabaseUrl(configured: string | undefined): string {
  const normalized = configured?.trim();
  return normalized || MISSING_DATABASE_URL;
}
