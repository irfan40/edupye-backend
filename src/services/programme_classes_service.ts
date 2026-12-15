/**
 * Programme classes: the weekly timetable expanded into dated classes, with the per-class changes
 * teachers make in the EduPye app (owner decision, 2026-12-14: teachers cancel and reschedule
 * classes; admins only view). The weekly timetable itself is never changed here.
 *
 * A class is named by its ORIGINAL date and start time ("HH:mm") in the programme's timezone.
 */
import mongoose from "mongoose";
import { ITuitionProgram, IProgramClassChange } from "../models/TuitionProgram";
import { DEFAULT_SCHEDULE_TIMEZONE, isValidTimeZone, zonedParts, zonedTimeToUtc } from "../utils/timezone";

const DAY_MAP: Record<string, number> = {
  sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, wednesday: 3, wed: 3,
  thursday: 4, thu: 4, friday: 5, fri: 5, saturday: 6, sat: 6,
};
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** Join window around a class (unchanged from the existing schedule). */
const JOIN_BUFFER_MS = 15 * 60 * 1000;
/** How far a class may be moved from its original date. */
export const MAX_RESCHEDULE_DAYS = 60;

export class ClassChangeError extends Error {
  constructor(message: string, public statusCode = 400) {
    super(message);
  }
}

/** "5:00 PM", "17:00" or "9:5" → "HH:mm" (24-hour). */
export function normaliseTime(value: string): string {
  const clean = String(value || "").trim();
  const isPM = /pm$/i.test(clean);
  const isAM = /am$/i.test(clean);
  const parts = clean.replace(/am|pm/i, "").trim().split(":");
  let hours = parseInt(parts[0], 10) || 0;
  const minutes = parseInt(parts[1], 10) || 0;
  if (isPM && hours < 12) hours += 12;
  if (isAM && hours === 12) hours = 0;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

const hm = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return { h, m };
};
const ymd = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return { y, m, d };
};
const isoDate = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const programTz = (program: ITuitionProgram) =>
  isValidTimeZone(program.timezone) ? program.timezone : DEFAULT_SCHEDULE_TIMEZONE;
const atTime = (date: string, time: string, tz: string) => {
  const { y, m, d } = ymd(date);
  const { h, m: min } = hm(time);
  return zonedTimeToUtc(y, m, d, h, min, tz);
};
const keyOf = (date: string, startTime: string) => `${date}|${startTime}`;

export interface ProgrammeClass {
  id: string;
  programId: string;
  programCode: string;
  programTitle: string;
  subject: string;
  grade?: string;
  date: string;
  dayOfWeek: string;
  startTime: string;
  endTime: string;
  timezone: string;
  startDateTime: string;
  endDateTime: string;
  liveRoomUrl: string;
  canJoinNow: boolean;
  status: "scheduled" | "live" | "completed" | "cancelled";
  /** The timetable slot this class came from (what teachers name when changing it). */
  originalDate: string;
  originalStartTime: string;
  change: null | {
    action: "cancelled" | "rescheduled";
    reason: string;
    changedAt: Date;
    originalStartDateTime: string;
  };
}

interface RawClass {
  date: string;
  startTime: string;
  endTime: string;
}

/** Original (unchanged) classes whose date falls in [fromDate, toDate] in the programme's timezone. */
function originalClasses(program: ITuitionProgram, fromDate: string, toDate: string): RawClass[] {
  const out: RawClass[] = [];
  const slots = Array.isArray(program.schedule) ? program.schedule : [];
  if (!slots.length) return out;
  const start = ymd(fromDate);
  const end = ymd(toDate);
  const endUtc = Date.UTC(end.y, end.m - 1, end.d);
  for (let t = Date.UTC(start.y, start.m - 1, start.d); t <= endUtc; t += 86400000) {
    const day = new Date(t);
    const date = isoDate(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate());
    for (const slot of slots) {
      if (DAY_MAP[String(slot.day || "").toLowerCase().trim()] !== day.getUTCDay()) continue;
      out.push({ date, startTime: normaliseTime(slot.startTime), endTime: normaliseTime(slot.endTime) });
    }
  }
  return out;
}

const shiftDate = (date: string, days: number) => {
  const { y, m, d } = ymd(date);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return isoDate(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
};

/**
 * Dated classes of a programme whose (effective) start is within [from, to], changes applied.
 * Cancelled classes are included with status "cancelled" so learners see what changed.
 */
export function buildProgrammeClasses(
  program: ITuitionProgram,
  options: { from: Date; to: Date; now?: Date }
): ProgrammeClass[] {
  const now = options.now || new Date();
  const tz = programTz(program);
  const fromParts = zonedParts(options.from, tz);
  const toParts = zonedParts(options.to, tz);
  // Look wider than the window so classes moved into it are found.
  const fromDate = shiftDate(isoDate(fromParts.year, fromParts.month, fromParts.day), -MAX_RESCHEDULE_DAYS);
  const toDate = shiftDate(isoDate(toParts.year, toParts.month, toParts.day), MAX_RESCHEDULE_DAYS);
  const changes = new Map<string, IProgramClassChange>();
  for (const c of program.classChanges || []) changes.set(keyOf(c.date, c.startTime), c);

  const result: ProgrammeClass[] = [];
  for (const raw of originalClasses(program, fromDate, toDate)) {
    const change = changes.get(keyOf(raw.date, raw.startTime)) || null;
    const originalStart = atTime(raw.date, raw.startTime, tz);
    let date = raw.date;
    let startTime = raw.startTime;
    let endTime = raw.endTime;
    if (change?.action === "rescheduled" && change.newDate && change.newStartTime && change.newEndTime) {
      date = change.newDate;
      startTime = change.newStartTime;
      endTime = change.newEndTime;
    }
    const start = atTime(date, startTime, tz);
    const end = atTime(date, endTime, tz);
    if (start < options.from || start > options.to) continue;

    const cancelled = change?.action === "cancelled";
    const canJoinNow = !cancelled && now.getTime() >= start.getTime() - JOIN_BUFFER_MS && now.getTime() <= end.getTime() + JOIN_BUFFER_MS;
    const isPast = now.getTime() > end.getTime() + JOIN_BUFFER_MS;
    result.push({
      id: `${program._id}_${raw.date}_${raw.startTime.replace(/[^0-9]/g, "")}`,
      programId: String(program._id),
      programCode: program.code,
      programTitle: program.title,
      subject: program.subject,
      grade: program.grade,
      date,
      dayOfWeek: DAY_NAMES[new Date(Date.UTC(ymd(date).y, ymd(date).m - 1, ymd(date).d)).getUTCDay()],
      startTime,
      endTime,
      timezone: tz,
      startDateTime: start.toISOString(),
      endDateTime: end.toISOString(),
      liveRoomUrl: `/live/${encodeURIComponent(program.code)}`,
      canJoinNow,
      status: cancelled ? "cancelled" : canJoinNow ? "live" : isPast ? "completed" : "scheduled",
      originalDate: raw.date,
      originalStartTime: raw.startTime,
      change: change
        ? { action: change.action, reason: change.reason, changedAt: change.changedAt, originalStartDateTime: originalStart.toISOString() }
        : null,
    });
  }
  return result.sort((a, b) => a.startDateTime.localeCompare(b.startDateTime));
}

function findOriginal(program: ITuitionProgram, date: unknown, startTime: unknown): RawClass {
  if (typeof date !== "string" || !DATE_RE.test(date) || typeof startTime !== "string" || !TIME_RE.test(startTime)) {
    throw new ClassChangeError("Name the class by its date (YYYY-MM-DD) and start time (HH:mm).");
  }
  const match = originalClasses(program, date, date).find((c) => c.startTime === startTime);
  if (!match) throw new ClassChangeError("There is no class at that date and time in this programme's timetable.", 404);
  return match;
}

function cleanReason(reason: unknown): string {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (!text) throw new ClassChangeError("Give a reason; your students will see it.");
  if (text.length > 500) throw new ClassChangeError("The reason must be at most 500 characters.");
  return text;
}

function assertNotStarted(program: ITuitionProgram, original: RawClass, now: Date) {
  const tz = programTz(program);
  const existing = (program.classChanges || []).find((c) => c.date === original.date && c.startTime === original.startTime);
  const effectiveStart =
    existing?.action === "rescheduled" && existing.newDate && existing.newStartTime
      ? atTime(existing.newDate, existing.newStartTime, tz)
      : atTime(original.date, original.startTime, tz);
  if (effectiveStart <= now) throw new ClassChangeError("This class has already started or ended, so it cannot be changed.", 409);
}

function upsertChange(program: ITuitionProgram, change: IProgramClassChange) {
  const list = (program.classChanges || []).filter((c) => !(c.date === change.date && c.startTime === change.startTime));
  list.push(change);
  program.classChanges = list as any;
}

export function cancelClass(
  program: ITuitionProgram,
  input: { date: unknown; startTime: unknown; reason: unknown },
  teacherId: mongoose.Types.ObjectId,
  now = new Date()
): IProgramClassChange {
  const original = findOriginal(program, input.date, input.startTime);
  const reason = cleanReason(input.reason);
  assertNotStarted(program, original, now);
  const change: IProgramClassChange = {
    date: original.date,
    startTime: original.startTime,
    action: "cancelled",
    reason,
    changedBy: teacherId,
    changedAt: now,
  };
  upsertChange(program, change);
  return change;
}

export function rescheduleClass(
  program: ITuitionProgram,
  input: { date: unknown; startTime: unknown; newDate: unknown; newStartTime: unknown; newEndTime: unknown; reason: unknown },
  teacherId: mongoose.Types.ObjectId,
  now = new Date()
): IProgramClassChange {
  const original = findOriginal(program, input.date, input.startTime);
  const reason = cleanReason(input.reason);
  assertNotStarted(program, original, now);
  const { newDate, newStartTime, newEndTime } = input;
  if (typeof newDate !== "string" || !DATE_RE.test(newDate)) throw new ClassChangeError("Choose the new date (YYYY-MM-DD).");
  if (typeof newStartTime !== "string" || !TIME_RE.test(newStartTime) || typeof newEndTime !== "string" || !TIME_RE.test(newEndTime)) {
    throw new ClassChangeError("Choose the new start and end times (HH:mm, 24-hour).");
  }
  if (newStartTime >= newEndTime) throw new ClassChangeError("The class must end after it starts.");
  const tz = programTz(program);
  const start = atTime(newDate, newStartTime, tz);
  const end = atTime(newDate, newEndTime, tz);
  if (start <= now) throw new ClassChangeError("The new time must be in the future.");
  const shift = Math.abs(Date.UTC(ymd(newDate).y, ymd(newDate).m - 1, ymd(newDate).d) - Date.UTC(ymd(original.date).y, ymd(original.date).m - 1, ymd(original.date).d)) / 86400000;
  if (shift > MAX_RESCHEDULE_DAYS) throw new ClassChangeError(`A class can be moved at most ${MAX_RESCHEDULE_DAYS} days.`);

  // The new time must not overlap another class of this programme (as currently scheduled).
  const others = buildProgrammeClasses(program, { from: new Date(start.getTime() - 86400000), to: new Date(end.getTime() + 86400000), now }).filter(
    (c) => c.status !== "cancelled" && !(c.originalDate === original.date && c.originalStartTime === original.startTime)
  );
  const clash = others.find((c) => new Date(c.startDateTime) < end && start < new Date(c.endDateTime));
  if (clash) {
    throw new ClassChangeError(`That time overlaps this programme's class on ${clash.date} at ${clash.startTime}.`, 409);
  }

  const change: IProgramClassChange = {
    date: original.date,
    startTime: original.startTime,
    action: "rescheduled",
    newDate,
    newStartTime,
    newEndTime,
    reason,
    changedBy: teacherId,
    changedAt: now,
  };
  upsertChange(program, change);
  return change;
}

/** Undoes a cancellation or reschedule, putting the class back at its timetable time. */
export function restoreClass(program: ITuitionProgram, input: { date: unknown; startTime: unknown }, now = new Date()): void {
  const original = findOriginal(program, input.date, input.startTime);
  const exists = (program.classChanges || []).some((c) => c.date === original.date && c.startTime === original.startTime);
  if (!exists) throw new ClassChangeError("This class has not been changed.", 404);
  if (atTime(original.date, original.startTime, programTz(program)) <= now) {
    throw new ClassChangeError("The class's original time has passed, so it cannot be put back.", 409);
  }
  program.classChanges = (program.classChanges || []).filter(
    (c) => !(c.date === original.date && c.startTime === original.startTime)
  ) as any;
}
