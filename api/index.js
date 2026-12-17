/**
 * Vercel serverless entrypoint.
 *
 * The Express app (and its Postgres pool) is created once per warm function
 * instance and reused. The handler itself lives in src/server.js so both this
 * file and Vercel's fallback entrypoint behave identically.
 */

export { default } from "../src/server.js";
