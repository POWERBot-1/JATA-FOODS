import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { resolveRuntimeDatabaseUrl } from "@/lib/db-url";

export function createDbClient(connectionString?: string): PrismaClient {
  const resolvedConnectionString = resolveRuntimeDatabaseUrl(connectionString ?? process.env.DATABASE_URL);
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: resolvedConnectionString }) });
}

const prismaGlobal = globalThis as typeof globalThis & { jataFoodsPrisma?: PrismaClient };

export const db = prismaGlobal.jataFoodsPrisma ?? createDbClient();

if (process.env.NODE_ENV !== "production") prismaGlobal.jataFoodsPrisma = db;
