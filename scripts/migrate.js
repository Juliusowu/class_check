/**
 * Apply SQL migrations to the configured Supabase/Postgres database and seed
 * the first administrator if needed.
 *
 *   npm run db:migrate
 *
 * Uses DIRECT_URL (direct port 5432) when available — migrations should not go
 * through the transaction pooler unless necessary.
 */

import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createConfig } from "../src/config.js";
import { createDb, runMigrations } from "../src/db.js";
import { seedAdmin } from "../src/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, "..", "supabase", "migrations");

async function main() {
  const config = createConfig();
  const connectionString = process.env.DIRECT_URL || config.databaseUrl;
  if (!connectionString) {
    console.error("Set DATABASE_URL (and optionally DIRECT_URL) in .env first.");
    process.exitCode = 1;
    return;
  }

  const db = createDb({ connectionString, ssl: config.dbSsl });
  try {
    await runMigrations(db, MIGRATIONS_DIR);
    await seedAdmin(db, config);
    console.log("Database is up to date.");
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
