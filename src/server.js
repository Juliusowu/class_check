/** Express application for ClassCheck — GPS-verified class attendance. */

import "dotenv/config";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import express from "express";
import session from "express-session";
import pgSession from "connect-pg-simple";
import nunjucks from "nunjucks";

import { LoginLimiter, hashPassword, verifyPassword } from "./auth.js";
import { createConfig } from "./config.js";
import { createDb, runMigrations } from "./db.js";
import { formatDate, formatDateTime, formatTime } from "./datetime.js";
import { formatDistance } from "./geo.js";
import { adminRouter, publicRouter } from "./attendance.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS_DIR = path.join(__dirname, "..", "views");
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const MIGRATIONS_DIR = path.join(__dirname, "..", "supabase", "migrations");

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** Create the first administrator from the environment if none exists. */
export async function seedAdmin(db, config, { quiet = false } = {}) {
  const existing = await db.one("select id from admin_users limit 1");
  if (existing) return false;

  const username = config.adminUsername || "admin";
  const password = config.adminPassword || "admin123";
  await db.query(
    "insert into admin_users (username, password_hash) values ($1, $2) on conflict (username) do nothing",
    [username, hashPassword(password)]
  );
  if (!quiet) {
    console.log(`[auth] created administrator "${username}"`);
    if (!config.adminPassword) {
      console.warn(
        "[auth] ADMIN_PASSWORD was not set; the initial password is admin123. Change it before deploying."
      );
    }
  }
  return true;
}

function sessionStateForView(session, now = new Date()) {
  const opens = new Date(session.opens_at);
  const closes = new Date(session.closes_at);
  if (now < opens) return "upcoming";
  if (now > closes) return "closed";
  return "open";
}

/**
 * Build the Express app.
 * @param {object} options
 * @param {ReturnType<import('./config.js').createConfig>} options.config
 * @param {ReturnType<import('./db.js').createDb>} options.db
 * @param {object} [options.sessionStore]
 */
export function createApp({ config, db, sessionStore = null }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy ? 1 : false);

  const env = nunjucks.configure(VIEWS_DIR, {
    autoescape: true,
    express: app,
    noCache: Boolean(config.testing),
    watch: false,
  });
  env.addFilter("datetime", formatDateTime);
  env.addFilter("date", formatDate);
  env.addFilter("time", formatTime);
  env.addFilter("distance", (meters) => formatDistance(meters));
  env.addFilter("sessionState", sessionStateForView);
  env.addFilter("percent", (value) => `${Math.round(Number(value) || 0)}%`);
  env.addGlobal("siteName", config.siteName);

  app.use(
    express.static(PUBLIC_DIR, {
      maxAge: config.nodeEnv === "production" ? "7d" : 0,
      fallthrough: true,
    })
  );
  app.use(express.urlencoded({ extended: false, limit: "100kb" }));
  app.use(express.json({ limit: "32kb" }));

  if (!config.secretKey) {
    console.warn(
      "[server] SECRET_KEY is not set; using an ephemeral key. Set it before deploying."
    );
  }
  app.use(
    session({
      name: "classcheck.sid",
      secret: config.secretKey || crypto.randomBytes(32).toString("hex"),
      store: sessionStore || undefined,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: Boolean(config.sessionCookieSecure),
        maxAge: config.sessionMaxAgeMs,
      },
    })
  );

  // Security headers.
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader(
      "Permissions-Policy",
      "geolocation=(self), camera=(), microphone=(), payment=()"
    );
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "img-src 'self' data:",
        "style-src 'self'",
        "script-src 'self'",
        "connect-src 'self'",
        "font-src 'self'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; ")
    );
    if (config.sessionCookieSecure) {
      res.setHeader(
        "Strict-Transport-Security",
        "max-age=31536000; includeSubDomains"
      );
    }
    next();
  });

  // Flash messages + CSRF tokens (double-submit stored in the session).
  app.use((req, res, next) => {
    req.flash = (type, message) => {
      const list = req.session.flash || [];
      list.push({ type, message });
      req.session.flash = list;
    };

    if (!req.session.csrfToken) {
      req.session.csrfToken = crypto.randomBytes(24).toString("hex");
    }

    res.locals.csrfToken = req.session.csrfToken;
    res.locals.flash = req.session.flash || [];
    res.locals.admin = req.session.admin || null;
    res.locals.currentPath = req.path;
    res.locals.year = new Date().getFullYear();
    delete req.session.flash;

    if (req.method === "POST") {
      const submitted = req.get("x-csrf-token") || req.body?._csrf;
      if (!safeEqual(submitted, req.session.csrfToken)) {
        const wantsJson =
          req.is("application/json") || req.path.startsWith("/checkin/");
        if (wantsJson) {
          return res.status(403).json({ ok: false, error: "Your session expired. Refresh the page and try again." });
        }
        return res.status(403).render("errors/403.html", { title: "Session expired" });
      }
    }

    next();
  });

  const loginLimiter = new LoginLimiter({
    maxAttempts: config.loginMaxAttempts,
    windowSeconds: config.loginLockoutSeconds,
  });
  app.locals.loginLimiter = loginLimiter;

  app.get("/healthz", (req, res) => res.json({ ok: true }));

  app.get("/", (req, res) => {
    res.render("home.html", {
      title: "GPS-verified class attendance",
      showPublicHeader: true,
    });
  });

  app.get("/admin", (req, res) => {
    res.redirect(req.session.admin ? "/admin/attendance" : "/admin/login");
  });

  app.get("/admin/login", (req, res) => {
    if (req.session.admin) return res.redirect("/admin/attendance");
    res.render("admin/login.html", { title: "Admin sign in", error: null, username: "" });
  });

  app.post("/admin/login", async (req, res, next) => {
    try {
      const key = req.ip || "unknown";
      const retryAfter = loginLimiter.retryAfter(key);
      if (retryAfter > 0) {
        res.setHeader("Retry-After", String(retryAfter));
        return res.status(429).render("admin/login.html", {
          title: "Admin sign in",
          error: `Too many attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).`,
          username: "",
        });
      }

      const username = String(req.body.username ?? "").trim();
      const password = String(req.body.password ?? "");
      const user = username
        ? await db.one("select id, username, password_hash from admin_users where username = $1", [username])
        : null;

      if (!user || !verifyPassword(password, user.password_hash)) {
        loginLimiter.recordFailure(key);
        return res.status(401).render("admin/login.html", {
          title: "Admin sign in",
          error: "Incorrect username or password.",
          username,
        });
      }

      loginLimiter.reset(key);
      req.session.regenerate((error) => {
        if (error) return next(error);
        req.session.admin = { id: user.id, username: user.username };
        req.session.csrfToken = crypto.randomBytes(24).toString("hex");
        req.session.save((saveError) => {
          if (saveError) return next(saveError);
          res.redirect("/admin/attendance");
        });
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/admin/logout", (req, res, next) => {
    req.session.destroy((error) => {
      if (error) return next(error);
      res.clearCookie("classcheck.sid");
      res.redirect("/admin/login");
    });
  });

  app.use("/admin/attendance", adminRouter({ config, db }));
  app.use("/checkin", publicRouter({ config, db }));

  app.use((req, res) => {
    res.status(404).render("errors/404.html", { title: "Page not found" });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    console.error("[server]", error);
    if (req.path.startsWith("/checkin/") || req.is("application/json")) {
      return res.status(500).json({ ok: false, error: "Something went wrong. Please try again." });
    }
    res.status(500).render("errors/500.html", { title: "Something went wrong" });
  });

  return app;
}

/**
 * Build the app for a running process (local server or a serverless function).
 * Migrations and the admin seed are idempotent, so this is safe on every cold
 * start. The returned db handle is kept open for the lifetime of the process.
 */
export async function createRuntimeApp() {
  const config = createConfig();
  let db;

  if (config.databaseUrl) {
    db = createDb({ connectionString: config.databaseUrl, ssl: config.dbSsl });
  } else {
    if (process.env.VERCEL) {
      throw new Error(
        "DATABASE_URL is required on Vercel. Add your Supabase Postgres connection string in Project Settings → Environment Variables."
      );
    }
    console.warn(
      "[db] DATABASE_URL is not set — falling back to a local PGlite database in .pglite-data/."
    );
    console.warn(
      "[db] This is for local development only. Set DATABASE_URL to your Supabase connection string for production."
    );
    const { PGlite } = await import("@electric-sql/pglite");
    const pglite = new PGlite(".pglite-data");
    await pglite.waitReady;
    db = createDb({ executor: pglite });
  }

  await runMigrations(db, MIGRATIONS_DIR);
  await seedAdmin(db, config);

  let sessionStore;
  if (db.pool) {
    const PgStore = pgSession(session);
    sessionStore = new PgStore({ pool: db.pool, createTableIfMissing: true });
  } else {
    console.warn("[session] Using the in-memory session store (development only).");
  }

  return { app: createApp({ config, db, sessionStore }), config, db };
}

let serverlessAppPromise = null;

function getServerlessApp() {
  if (!serverlessAppPromise) {
    serverlessAppPromise = createRuntimeApp().catch((error) => {
      serverlessAppPromise = null;
      throw error;
    });
  }
  return serverlessAppPromise;
}

/**
 * Default export for platforms such as Vercel that import this module as the
 * serverless entrypoint. Local `npm start` uses main() below.
 */
export default async function serverlessHandler(req, res) {
  try {
    const { app } = await getServerlessApp();
    return app(req, res);
  } catch (error) {
    console.error("[serverless]", error);
    if (res.headersSent) return;
    const missingDatabase = /DATABASE_URL is required/.test(String(error?.message));
    res.statusCode = 500;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end(
      missingDatabase
        ? "ClassCheck is not configured: add DATABASE_URL in the Vercel project's environment variables, then redeploy."
        : "ClassCheck could not start. Check the deployment logs for details."
    );
  }
}

/** Start the HTTP server (used by `npm start` and `npm run dev`). */
async function main() {
  const { app, config, db } = await createRuntimeApp();
  const server = app.listen(config.port, config.host, () => {
    console.log(`\n${config.siteName} is running`);
    console.log(`  Home:   http://127.0.0.1:${config.port}/`);
    console.log(`  Admin:  http://127.0.0.1:${config.port}/admin/login\n`);
  });

  const shutdown = async () => {
    server.close(async () => {
      try {
        await db.close();
      } finally {
        process.exit(0);
      }
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
