import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

// Missing configuration points only to a reserved .invalid host. This keeps
// unit-test imports/build-time module loading safe while every DB operation
// still fails closed until a real DATABASE_URL is supplied.
const connectionString = process.env.DATABASE_URL ?? "postgresql://missing:missing@database-not-configured.invalid:5432/jata_foods";

const adapter = new PrismaPg({ connectionString });
const prismaGlobal = globalThis as typeof globalThis & { jataFoodsPrisma?: PrismaClient };

export const db = prismaGlobal.jataFoodsPrisma ?? new PrismaClient({ adapter });

if (process.env.NODE_ENV !== "production") prismaGlobal.jataFoodsPrisma = db;
