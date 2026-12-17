/** Environment-driven configuration for ClassCheck. */

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === null) return defaultValue;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

function parseIntOr(value, fallback) {
  const parsed = Number.parseInt(String(value ?? "").trim(), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function createConfig(env = process.env, overrides = {}) {
  const config = {
    nodeEnv: env.NODE_ENV || "development",
    testing: false,
    port: parseIntOr(env.PORT, 5000),
    host: env.HOST || "0.0.0.0",
    siteName: env.APP_NAME || "ClassCheck",

    databaseUrl: env.DATABASE_URL ?? "",
    dbSsl: parseBool(
      env.DB_SSL,
      Boolean(env.DATABASE_URL) && !/localhost|127\.0\.0\.1/.test(env.DATABASE_URL ?? "")
    ),
    publicBaseUrl: (env.PUBLIC_BASE_URL ?? "").replace(/\/+$/, ""),
    trustProxy: parseBool(env.TRUST_PROXY, true),

    secretKey: env.SECRET_KEY ?? "",
    adminUsername: env.ADMIN_USERNAME || "admin",
    adminPassword: env.ADMIN_PASSWORD ?? "",
    sessionCookieSecure: parseBool(env.SESSION_COOKIE_SECURE, false),
    sessionMaxAgeMs: 8 * 60 * 60 * 1000,
    loginMaxAttempts: parseIntOr(env.LOGIN_MAX_ATTEMPTS, 5),
    loginLockoutSeconds: parseIntOr(env.LOGIN_LOCKOUT_SECONDS, 900),

    checkinMaxAccuracyM: parseIntOr(env.CHECKIN_MAX_ACCURACY_M, 100),
    checkinGraceMinutes: parseIntOr(env.CHECKIN_GRACE_MINUTES, 15),
    attendanceRetentionDays: parseIntOr(env.ATTENDANCE_RETENTION_DAYS, 90),
  };

  for (const [key, value] of Object.entries(overrides || {})) {
    if (value !== undefined) config[key] = value;
  }
  return config;
}
