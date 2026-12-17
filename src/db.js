/**
 * PostgreSQL access for Supabase.
 *
 * The app talks to Supabase Postgres directly with `pg`. The Supabase JS
 * client is intentionally not used for writes: GPS check-ins must be validated
 * on the server, and the anon key must never be able to write attendance.
 *
 * `createDb` also accepts a PGlite executor so the test suite can run against
 * a real in-memory Postgres without a network connection.
 */

import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const MIGRATIONS_TABLE = `
  create table if not exists schema_migrations (
    name text primary key,
    applied_at timestamptz not null default now()
  )
`;

/**
 * @param {object} options
 * @param {string} [options.connectionString]
 * @param {{ query: Function, exec?: Function, close?: Function }} [options.executor]
 * @param {boolean} [options.ssl]
 */
export function createDb({ connectionString = "", executor = null, ssl = false } = {}) {
  let run;
  let runMany;
  let close = async () => {};
  let pool = null;

  if (executor) {
    run = (sql, params = []) => executor.query(sql, params);
    runMany = (sql) => (executor.exec ? executor.exec(sql) : executor.query(sql));
    if (typeof executor.close === "function") close = () => executor.close();
  } else {
    if (!connectionString) {
      throw new Error(
        "DATABASE_URL is not set. Add your Supabase Postgres connection string to .env."
      );
    }
    pool = new pg.Pool({
      connectionString,
      ssl: ssl ? { rejectUnauthorized: false } : undefined,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    run = (sql, params = []) => pool.query(sql, params);
    runMany = (sql) => pool.query(sql);
    close = () => pool.end();
  }

  return {
    pool,
    /** Run a parameterised query and return the pg result. */
    query: (sql, params = []) => run(sql, params),
    /** Return the first row (or null). */
    one: async (sql, params = []) => {
      const result = await run(sql, params);
      return result.rows[0] ?? null;
    },
    /** Return all rows. */
    many: async (sql, params = []) => {
      const result = await run(sql, params);
      return result.rows;
    },
    /** Execute one or more statements (used by migrations). */
    exec: (sql) => runMany(sql),
    close,
  };
}

/**
 * Apply every `*.sql` file in `directory` exactly once, in filename order.
 * @param {ReturnType<typeof createDb>} db
 * @param {string} directory
 */
export async function runMigrations(db, directory) {
  await db.exec(MIGRATIONS_TABLE);
  const applied = new Set(
    (await db.many("select name from schema_migrations")).map((row) => row.name)
  );
  const entries = (await fs.readdir(directory))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const name of entries) {
    if (applied.has(name)) continue;
    const sql = await fs.readFile(path.join(directory, name), "utf8");
    try {
      // A multi-statement query runs as a single implicit transaction.
      await db.exec(sql);
      await db.query("insert into schema_migrations (name) values ($1)", [name]);
      console.log(`[db] applied migration ${name}`);
    } catch (error) {
      throw new Error(`Migration ${name} failed: ${error.message}`, { cause: error });
    }
  }
}
