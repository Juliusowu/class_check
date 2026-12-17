/**
 * Vercel serverless entrypoint.
 *
 * Vercel invokes this handler for every request. The Express app (and its
 * Postgres pool) is created once per warm function instance and reused.
 */

import { createRuntimeApp } from "../src/server.js";

let appPromise = null;

function getApp() {
  if (!appPromise) {
    appPromise = createRuntimeApp().catch((error) => {
      appPromise = null;
      throw error;
    });
  }
  return appPromise;
}

export default async function handler(req, res) {
  const { app } = await getApp();
  return app(req, res);
}
