/** Authentication helpers, password hashing and login rate limiting. */

import crypto from "node:crypto";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(password), salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return [
    "scrypt",
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString("hex"),
    derived.toString("hex"),
  ].join("$");
}

export function verifyPassword(password, storedHash) {
  const parts = String(storedHash || "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, nRaw, rRaw, pRaw, saltHex, hashHex] = parts;
  const N = Number.parseInt(nRaw, 10);
  const r = Number.parseInt(rRaw, 10);
  const p = Number.parseInt(pRaw, 10);
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) {
    return false;
  }
  try {
    const expected = Buffer.from(hashHex, "hex");
    if (expected.length === 0) return false;
    const derived = crypto.scryptSync(
      String(password),
      Buffer.from(saltHex, "hex"),
      expected.length,
      { N, r, p }
    );
    return (
      derived.length === expected.length &&
      crypto.timingSafeEqual(derived, expected)
    );
  } catch {
    return false;
  }
}

export function requireAdmin(req, res, next) {
  if (req.session && req.session.admin) return next();
  req.flash("error", "Please log in as administrator.");
  return res.redirect("/admin/login");
}

/**
 * Small in-memory login throttle keyed by client IP address.
 * Suitable for a single-process deployment; use a shared store (e.g. Redis)
 * if you ever run multiple instances behind a load balancer.
 */
export class LoginLimiter {
  constructor({ maxAttempts = 5, windowSeconds = 900 } = {}) {
    this.maxAttempts = maxAttempts;
    this.windowSeconds = windowSeconds;
    this.failures = new Map();
  }

  _prune(key, nowSeconds) {
    const cutoff = nowSeconds - this.windowSeconds;
    const attempts = (this.failures.get(key) || []).filter((t) => t > cutoff);
    if (attempts.length) this.failures.set(key, attempts);
    else this.failures.delete(key);
    return attempts;
  }

  retryAfter(key, now = Date.now() / 1000) {
    const attempts = this._prune(key, now);
    if (attempts.length < this.maxAttempts) return 0;
    return Math.max(1, Math.trunc(attempts[0] + this.windowSeconds - now) + 1);
  }

  recordFailure(key, now = Date.now() / 1000) {
    const attempts = this._prune(key, now);
    attempts.push(now);
    this.failures.set(key, attempts);
  }

  reset(key) {
    this.failures.delete(key);
  }
}
