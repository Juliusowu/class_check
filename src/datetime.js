/** Date/time helpers. All class times are entered and shown in Africa/Accra. */

export const APP_TIME_ZONE = "Africa/Accra";

const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * Parse a `<input type="datetime-local">` value as Africa/Accra time.
 * Ghana is UTC+0 all year, so appending Z is exact.
 * @returns {{ value: string|null, error: string|null }} ISO string for the DB
 */
export function parseLocalDateTime(raw, field = "Time") {
  const text = String(raw ?? "").trim();
  if (!text) return { value: null, error: `${field} is required.` };
  const match = DATE_TIME_RE.exec(text);
  if (!match) {
    return { value: null, error: `${field} must be a valid date and time.` };
  }
  const [, y, mo, d, h, mi, s = "00"] = match;
  const date = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
  if (
    date.getUTCFullYear() !== +y ||
    date.getUTCMonth() !== +mo - 1 ||
    date.getUTCDate() !== +d ||
    date.getUTCHours() !== +h ||
    date.getUTCMinutes() !== +mi
  ) {
    return { value: null, error: `${field} must be a valid date and time.` };
  }
  return { value: date.toISOString(), error: null };
}

/** Format a date/time in Accra, e.g. "Tue, 17 Dec 2026, 09:00". */
export function formatDateTime(value) {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: APP_TIME_ZONE,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

/** Format only the date in Accra, e.g. "17 Dec 2026". */
export function formatDate(value) {
  if (!value) return "—";
  // Date-only values are stored as YYYY-MM-DD; avoid a timezone shift.
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split("-").map(Number);
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(new Date(Date.UTC(y, m - 1, d)));
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: APP_TIME_ZONE,
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
}

/** Format a time in Accra, e.g. "09:00". */
export function formatTime(value) {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: APP_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

/** `datetime-local` input value for a Date, in Accra. */
export function toLocalInputValue(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString().slice(0, 16);
}

/** Today's date as YYYY-MM-DD in Accra. */
export function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

/** A session is upcoming, open or closed relative to now. */
export function sessionState(session, now = new Date()) {
  const opens = new Date(session.opens_at);
  const closes = new Date(session.closes_at);
  if (now < opens) return "upcoming";
  if (now > closes) return "closed";
  return "open";
}
