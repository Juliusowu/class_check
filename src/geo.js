/**
 * GPS helpers for class check-in.
 *
 * Browser geolocation is untrusted input: it can be stale, imprecise or
 * spoofed. The server therefore re-computes the distance and applies explicit
 * accuracy and time-window rules. These functions are pure so they can be
 * unit-tested without a database or a browser.
 */

export const EARTH_RADIUS_M = 6_371_008.8;
export const DEFAULT_MAX_ACCURACY_M = 100;
export const DEFAULT_GRACE_MINUTES = 15;

const toRadians = (degrees) => (degrees * Math.PI) / 180;

/**
 * Great-circle distance in metres between two WGS84 points.
 * @returns {number}
 */
export function haversineMeters(lat1, lon1, lat2, lon2) {
  const φ1 = toRadians(Number(lat1));
  const φ2 = toRadians(Number(lat2));
  const Δφ = toRadians(Number(lat2) - Number(lat1));
  const Δλ = toRadians(Number(lon2) - Number(lon1));
  const a =
    Math.sin(Δφ / 2) ** 2 +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
  const clamped = Math.min(1, Math.max(0, a));
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(clamped));
}

/**
 * Validate raw coordinates coming from a JSON body.
 * @returns {{ value: { latitude: number, longitude: number, accuracy: number }, error: string|null }}
 */
export function parseCoordinates(body = {}) {
  const latitude = Number(body.latitude ?? body.lat);
  const longitude = Number(body.longitude ?? body.lng ?? body.lon);
  const accuracy = Number(body.accuracy ?? body.accuracyM);

  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    return { value: null, error: "A valid latitude is required." };
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return { value: null, error: "A valid longitude is required." };
  }
  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100_000) {
    return { value: null, error: "A valid GPS accuracy reading is required." };
  }
  return { value: { latitude, longitude, accuracy }, error: null };
}

/**
 * Decide the outcome of a check-in attempt.
 *
 * Rules, in order:
 *  1. Duplicate  — the student already has an attendance record.
 *  2. TooEarly   — before the session opens.
 *  3. TooLate    — after the session closes.
 *  4. LowAccuracy — the phone's reported accuracy is worse than the limit.
 *  5. OutOfRange — farther from the venue than the class radius.
 *  6. Accepted   — Present, or Late after the grace period.
 *
 * @param {object} input
 * @param {Date} input.now
 * @param {Date} input.opensAt
 * @param {Date} input.closesAt
 * @param {number} input.distanceM
 * @param {number} input.accuracyM
 * @param {number} input.radiusM
 * @param {boolean} [input.alreadyCheckedIn]
 * @param {number} [input.maxAccuracyM]
 * @param {number} [input.graceMinutes]
 */
export function classifyCheckin({
  now,
  opensAt,
  closesAt,
  distanceM,
  accuracyM,
  radiusM,
  alreadyCheckedIn = false,
  maxAccuracyM = DEFAULT_MAX_ACCURACY_M,
  graceMinutes = DEFAULT_GRACE_MINUTES,
}) {
  if (alreadyCheckedIn) {
    return { result: "Duplicate", status: null, message: "You have already checked in for this session." };
  }
  if (now < opensAt) {
    return { result: "TooEarly", status: null, message: "Check-in has not opened yet." };
  }
  if (now > closesAt) {
    return { result: "TooLate", status: null, message: "Check-in has closed for this session." };
  }
  if (!Number.isFinite(accuracyM) || accuracyM > maxAccuracyM) {
    return {
      result: "LowAccuracy",
      status: null,
      message: `Your location is only accurate to ${Math.round(accuracyM)} m. Move outdoors and try again.`,
    };
  }
  if (distanceM > radiusM) {
    return {
      result: "OutOfRange",
      status: null,
      message: `You are ${formatDistance(distanceM)} from the venue (allowed: ${radiusM} m).`,
    };
  }
  const lateAfter = new Date(opensAt.getTime() + graceMinutes * 60_000);
  const status = now > lateAfter ? "Late" : "Present";
  return {
    result: "Accepted",
    status,
    message:
      status === "Late"
        ? `Checked in as late — ${formatDistance(distanceM)} from the venue.`
        : `Checked in — ${formatDistance(distanceM)} from the venue.`,
  };
}

/** Human-readable distance, e.g. "42 m" or "1.2 km". */
export function formatDistance(meters) {
  const value = Number(meters);
  if (!Number.isFinite(value)) return "unknown distance";
  if (value < 1000) return `${Math.max(0, Math.round(value))} m`;
  return `${(value / 1000).toFixed(1)} km`;
}
