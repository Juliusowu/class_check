/** Input validation helpers shared by public and admin routes. */

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export const DONATION_PURPOSES = [
  "General Support",
  "Education",
  "Health",
  "Community Support",
  "Other",
];

export const PAYMENT_METHODS = [
  "Mobile Money",
  "Bank Transfer",
  "Cash",
  "Paystack",
];

export const PROJECT_STATUSES = ["Active", "Completed", "Upcoming"];

export const VOLUNTEER_AVAILABILITY = [
  "Weekdays",
  "Weekends",
  "Both",
  "Occasionally",
];

/** Strip whitespace and optionally cap length. Mirrors Python str.strip(). */
export function cleanText(value, maxLength = null) {
  if (value === null || value === undefined) return "";
  let text = String(value).trim();
  if (maxLength !== null) text = Array.from(text).slice(0, maxLength).join("");
  return text;
}

export function isValidEmail(email) {
  if (!email) return false;
  if (String(email).length > 254) return false;
  return EMAIL_RE.test(String(email));
}

/** Parse an optional non-negative integer. Returns { value, error }. */
export function parseNonNegativeInt(raw, field = "Value", maximum = 1_000_000_000) {
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return { value: 0, error: null };
  }
  const text = String(raw).trim();
  if (!/^[+-]?\d+$/.test(text)) {
    return { value: null, error: `${field} must be a whole number.` };
  }
  const value = Number(text);
  if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
    return { value: null, error: `${field} is too large.` };
  }
  if (value < 0) {
    return { value: null, error: `${field} cannot be negative.` };
  }
  if (value > maximum) {
    return { value: null, error: `${field} is too large.` };
  }
  return { value, error: null };
}

/** Validate a YYYY-MM-DD date. Returns { value, error }. */
export function parseIsoDate(raw, field = "Date") {
  const text = cleanText(raw);
  if (!text) return { value: null, error: `${field} is required.` };
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) {
    return { value: null, error: `${field} must be a valid date (YYYY-MM-DD).` };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return { value: null, error: `${field} must be a valid date (YYYY-MM-DD).` };
  }
  return { value: text, error: null };
}

export function isValidChoice(value, choices) {
  return choices.includes(value);
}
