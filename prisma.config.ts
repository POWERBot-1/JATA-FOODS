import "dotenv/config";
import { defineConfig } from "prisma/config";

// Client generation and Next.js builds do not need a live database connection.
// Keep a deliberately non-routable local placeholder for build-time Prisma
// config loading. Database operations still require DATABASE_URL to be set to
// the intended database explicitly; without it, they fail against this local
// placeholder rather than silently reaching a remote database.
const databaseUrl =
  process.env.DATABASE_URL ||
  "postgresql://build:build@127.0.0.1:5432/jata_foods_build_placeholder?schema=public";

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    url: databaseUrl,
  },
});
