import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required to initialize JATA FOODS database access");

const adapter = new PrismaPg({ connectionString });
const prismaGlobal = globalThis as typeof globalThis & { jataFoodsPrisma?: PrismaClient };

export const db = prismaGlobal.jataFoodsPrisma ?? new PrismaClient({ adapter });

if (process.env.NODE_ENV !== "production") prismaGlobal.jataFoodsPrisma = db;
