// Server-only collection pool. The app-router uses a server-only wrapper;
// the pages router imports this only through getServerSideProps.
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const collectionGlobal = globalThis as typeof globalThis & { jataCollectionPrisma?: PrismaClient };

export function collectionDb(): PrismaClient {
  if (!process.env.DATABASE_URL) throw new Error("Collection database not configured");
  // The separate pool caps sockets even if a broken network never delivers a
  // PostgreSQL timeout response. Startup connection attempts are time-limited.
  return collectionGlobal.jataCollectionPrisma ??= new PrismaClient({
    adapter: new PrismaPg({
      connectionString: process.env.DATABASE_URL,
      max: 8,
      connectionTimeoutMillis: 1500,
      statement_timeout: 6500,
    }),
  });
}
