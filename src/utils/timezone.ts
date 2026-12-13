/**
 * Timezone helpers for tuition schedules.
 *
 * Schedules are stored as wall-clock times ("17:00") together with the IANA timezone
 * of the tutor who set them (e.g. "Asia/Kolkata"). These helpers turn a wall-clock time
 * in that zone into an exact instant, so students in other zones see the correct time.
 * Only the built-in Intl API is used (no extra dependency).
 */

/** Used when a client does not send a timezone (older clients, API callers). */
export const DEFAULT_SCHEDULE_TIMEZONE = (process.env.DEFAULT_SCHEDULE_TIMEZONE || "Asia/Kolkata").trim();

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz.trim() || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

/** Returns a valid IANA timezone: the given one, or the default when none was sent. Throws 400 when invalid. */
export function resolveTimeZone(input: unknown): string {
  if (input === undefined || input === null || input === "") return DEFAULT_SCHEDULE_TIMEZONE;
  if (!isValidTimeZone(input)) {
    const err: any = new Error("Invalid timezone: use an IANA name such as Asia/Kolkata");
    err.statusCode = 400;
    throw err;
  }
  return (input as string).trim();
}

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Calendar parts of an instant as seen in the given timezone. */
export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const get = (type: string) => Number(fmt.formatToParts(date).find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

/** Offset of the timezone from UTC at the given instant, in milliseconds. */
function offsetMs(instant: number, timeZone: string): number {
  const p = zonedParts(new Date(instant), timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** The exact instant of a wall-clock time in the given timezone (handles DST changes). */
export function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  let result = guess - offsetMs(guess, timeZone);
  const corrected = guess - offsetMs(result, timeZone);
  if (corrected !== result) result = corrected;
  return new Date(result);
}

/** "YYYY-MM-DD" of today in the given timezone. */
export function todayInZone(timeZone: string, now: Date = new Date()): string {
  const p = zonedParts(now, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}
