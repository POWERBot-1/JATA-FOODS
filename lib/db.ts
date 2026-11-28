import { PrismaClient } from "@prisma/client";

const prismaGlobal = globalThis as typeof globalThis & { jataFoodsPrisma?: PrismaClient };

export const db = prismaGlobal.jataFoodsPrisma ?? new PrismaClient();

if (process.env.NODE_ENV !== "production") prismaGlobal.jataFoodsPrisma = db;
