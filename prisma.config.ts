import "dotenv/config";
import { defineConfig } from "prisma/config";

// Client generation and builds do not need a database connection. Omit the
// datasource entirely when no URL is configured: database commands then fail
// explicitly rather than falling back to a potentially real local database.
const databaseUrl = process.env.DATABASE_URL?.trim();

export default defineConfig({
  schema: "prisma/schema.prisma",
  ...(databaseUrl ? { datasource: { url: databaseUrl } } : {}),
});
