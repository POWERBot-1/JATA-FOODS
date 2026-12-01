import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const MISSING_DATABASE_URL = "postgresql://missing:missing@database-not-configured.invalid:5432/jata_foods";

export function createDbClient(connectionString = process.env.DATABASE_URL ?? MISSING_DATABASE_URL): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}

const prismaGlobal = globalThis as typeof globalThis & { jataFoodsPrisma?: PrismaClient };

export const db = prismaGlobal.jataFoodsPrisma ?? createDbClient();

if (process.env.NODE_ENV !== "production") prismaGlobal.jataFoodsPrisma = db;
