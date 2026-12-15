import { Request, Response } from "express";
import mongoose from "mongoose";
import TuitionProgram from "../models/TuitionProgram";
import LiveClassSession from "../models/LiveClassSession";
import { DEFAULT_SCHEDULE_TIMEZONE, zonedTimeToUtc } from "../utils/timezone";
import { checkSessionIdleAutoLogout } from "../services/live_class_service";
import { recordAudit } from "../services/audit_service";

/**
 * Phase 5: scheduling and live-class oversight for the admin app (read-only).
 *  - Programme timetable with teacher / student clashes.
 *  - Live classes, including ones still marked live long after they should have ended.
 * Recordings and complaints keep their existing endpoints (/tuition/recordings, /tuition/complaints).
 */

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MAX_WINDOW_DAYS = 92;

const isId = (v: unknown): v is string => typeof v === "string" && mongoose.Types.ObjectId.isValid(v);
const personName = (u: any) => (u ? u.displayName || u.name || u.fullName || u.email || "" : "");
const toMinutes = (hhmm: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

/** A live room left open: an hour past its scheduled end, or 6 hours after it started. */
const isStaleRoom = (c: any, nowMs = Date.now()) =>
  c.status === "live" &&
  Boolean(
    (c.scheduledEndTime && new Date(c.scheduledEndTime).getTime() + 3600000 < nowMs) ||
      (c.startedAt && new Date(c.startedAt).getTime() + 6 * 3600000 < nowMs)
  );

/** Parses ?from=YYYY-MM-DD&to=YYYY-MM-DD (inclusive) with a default window and a size cap. */
function readWindow(req: Request, defaultBackDays: number, defaultForwardDays: number) {
  const now = new Date();
  const dayMs = 86400000;
  const parse = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00.000Z`) : null);
  const from = parse(req.query.from) || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - defaultBackDays * dayMs);
  const toStart = parse(req.query.to) || new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + defaultForwardDays * dayMs);
  const to = new Date(toStart.getTime() + dayMs - 1);
  if (to < from) return { error: "'to' must be on or after 'from'." } as const;
  if ((to.getTime() - from.getTime()) / dayMs > MAX_WINDOW_DAYS) return { error: `Choose a window of at most ${MAX_WINDOW_DAYS} days.` } as const;
  return { from, to } as const;
}

type Interval = { key: string; start: number; end: number };

/** Pairs of overlapping intervals inside each group. */
function findOverlaps(groups: Map<string, Interval[]>) {
  const pairs: Array<{ group: string; a: string; b: string }> = [];
  for (const [group, list] of groups) {
    const sorted = [...list].sort((x, y) => x.start - y.start);
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length && sorted[j].start < sorted[i].end; j++) {
        if (sorted[i].key !== sorted[j].key) pairs.push({ group, a: sorted[i].key, b: sorted[j].key });
      }
    }
  }
  return pairs;
}

export const adminOversightController = {
  /**
   * GET /api/admin/tuition/timetable
   * The weekly timetable of every programme that is not archived or completed, and the clashes in
   * it: a teacher or a student booked into two programmes at overlapping times. Programmes in
   * different timezones are compared at the same instant.
   */
  async getTimetable(req: Request, res: Response): Promise<void> {
    try {
      const programs = await TuitionProgram.find({ status: { $nin: ["archived", "completed"] } })
        .select("title code subject grade status schedule timezone teacherIds enrolledStudentIds")
        .populate("teacherIds", "name displayName email teacherCode")
        .lean();

      // Reference week: weekday slots are placed on this week's dates to compare across timezones.
      const now = new Date();
      const mondayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - ((now.getUTCDay() + 6) % 7));
      const slots: any[] = [];
      const byTeacher = new Map<string, Interval[]>();
      const byStudent = new Map<string, Interval[]>();
      const invalid: any[] = [];

      for (const p of programs as any[]) {
        const tz = p.timezone || DEFAULT_SCHEDULE_TIMEZONE;
        (p.schedule || []).forEach((s: any, idx: number) => {
          const dayIndex = DAYS.findIndex((d) => d.toLowerCase() === String(s.day || "").trim().toLowerCase());
          const startMin = toMinutes(s.startTime);
          const endMin = toMinutes(s.endTime);
          const key = `${p._id}#${idx}`;
          if (dayIndex < 0 || Number.isNaN(startMin) || Number.isNaN(endMin) || endMin <= startMin) {
            invalid.push({ programId: String(p._id), title: p.title, day: s.day, startTime: s.startTime, endTime: s.endTime });
            return;
          }
          const ref = new Date(mondayUtc + dayIndex * 86400000);
          const start = zonedTimeToUtc(ref.getUTCFullYear(), ref.getUTCMonth() + 1, ref.getUTCDate(), Math.floor(startMin / 60), startMin % 60, tz).getTime();
          const end = start + (endMin - startMin) * 60000;
          slots.push({
            key,
            programId: String(p._id),
            title: p.title,
            code: p.code,
            subject: p.subject,
            grade: p.grade || null,
            status: p.status,
            day: DAYS[dayIndex],
            startTime: s.startTime,
            endTime: s.endTime,
            timezone: tz,
            teachers: (p.teacherIds || []).map((t: any) => ({ id: String(t._id || t), name: personName(t) })),
            studentCount: (p.enrolledStudentIds || []).length,
          });
          for (const t of p.teacherIds || []) {
            const id = String(t._id || t);
            byTeacher.set(id, [...(byTeacher.get(id) || []), { key, start, end }]);
          }
          for (const st of p.enrolledStudentIds || []) {
            const id = String(st);
            byStudent.set(id, [...(byStudent.get(id) || []), { key, start, end }]);
          }
        });
      }

      const slotByKey = new Map(slots.map((s) => [s.key, s]));
      const teacherNames = new Map<string, string>();
      for (const s of slots) for (const t of s.teachers) teacherNames.set(t.id, t.name);
      const describe = (k: string) => {
        const s = slotByKey.get(k);
        return { programId: s.programId, title: s.title, day: s.day, startTime: s.startTime, endTime: s.endTime, timezone: s.timezone };
      };
      const teacherClashes = findOverlaps(byTeacher).map((c) => ({ teacherId: c.group, teacherName: teacherNames.get(c.group) || "", a: describe(c.a), b: describe(c.b) }));
      const studentClashCount = new Map<string, number>();
      for (const c of findOverlaps(byStudent)) studentClashCount.set(`${c.a}|${c.b}`, (studentClashCount.get(`${c.a}|${c.b}`) || 0) + 1);
      const studentClashes = [...studentClashCount.entries()].map(([pair, students]) => {
        const [a, b] = pair.split("|");
        return { students, a: describe(a), b: describe(b) };
      });

      res.json({
        success: true,
        programmes: programs.length,
        slots: slots
          .sort((x, y) => DAYS.indexOf(x.day) - DAYS.indexOf(y.day) || toMinutes(x.startTime) - toMinutes(y.startTime))
          .map(({ key: _key, ...s }) => s),
        teacherClashes,
        studentClashes,
        invalidSlots: invalid,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Could not load the timetable." });
    }
  },

  /**
   * GET /api/admin/tuition/live-classes?status=&from=&to=&page=&limit=
   * Live classrooms (default: last 7 days to next 7 days). A class still marked live more than an
   * hour after its scheduled end, or 6 hours after it started, is flagged "stale".
   * Chat messages are never returned.
   */
  async listLiveClasses(req: Request, res: Response): Promise<void> {
    try {
      const window = readWindow(req, 7, 7);
      if ("error" in window) {
        res.status(400).json({ success: false, message: window.error });
        return;
      }
      const status = String(req.query.status || "all");
      if (status !== "all" && !["scheduled", "live", "ended"].includes(status)) {
        res.status(400).json({ success: false, message: "status must be scheduled, live, ended or all." });
        return;
      }
      const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "50"), 10) || 50));
      const filter: Record<string, any> = {
        $or: [
          { startedAt: { $gte: window.from, $lte: window.to } },
          { createdAt: { $gte: window.from, $lte: window.to } },
          { status: "live" }, // a class that is live now is always shown
        ],
      };
      if (status !== "all") filter.status = status;

      const [total, rows, counts] = await Promise.all([
        LiveClassSession.countDocuments(filter),
        LiveClassSession.find(filter)
          .select("title hostId hostRole status sessionType tuitionSessionId authorizedStudentIds activeParticipants attendanceLogs totalDurationMinutes startedAt endedAt scheduledEndTime autoEndedAt createdAt")
          .populate("hostId", "name displayName email")
          .sort({ startedAt: -1, createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        LiveClassSession.aggregate([{ $match: filter }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
      ]);

      const nowMs = Date.now();
      res.json({
        success: true,
        from: window.from.toISOString().slice(0, 10),
        to: window.to.toISOString().slice(0, 10),
        total,
        page,
        limit,
        counts: Object.fromEntries(counts.map((c: any) => [c._id || "unknown", c.count])),
        liveClasses: rows.map((c: any) => {
          const stale = isStaleRoom(c, nowMs);
          return {
            id: String(c._id),
            title: c.title,
            host: c.hostId ? { id: String(c.hostId._id || c.hostId), name: personName(c.hostId) } : null,
            hostRole: c.hostRole,
            sessionType: c.sessionType,
            status: c.status,
            tuitionSessionId: c.tuitionSessionId ? String(c.tuitionSessionId) : null,
            invited: (c.authorizedStudentIds || []).length,
            inRoomNow: (c.activeParticipants || []).length,
            attendees: new Set((c.attendanceLogs || []).filter((l: any) => l.role === "student").map((l: any) => String(l.userId))).size,
            totalDurationMinutes: c.totalDurationMinutes || 0,
            startedAt: c.startedAt || null,
            endedAt: c.endedAt || null,
            scheduledEndTime: c.scheduledEndTime || null,
            autoEnded: Boolean(c.autoEndedAt),
            stale: Boolean(stale),
          };
        }),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Could not load live classes." });
    }
  },
};

/**
 * POST /api/admin/tuition/live-classes/:id/end   { reason }
 * Owner decision (Phase 5): admins may force-end a room left open (no background job). Only
 * stale rooms qualify. A room tied to a tuition session that is past the existing 15-minute
 * post-session rule is ended by that same rule (the tuition session completes exactly as it would
 * have on the next visit); otherwise only the room is closed and the tuition session is untouched.
 */
export async function forceEndLiveClass(req: Request, res: Response): Promise<void> {
  try {
    const id = String(req.params.id);
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!isId(id)) {
      res.status(400).json({ success: false, message: "Invalid live class id." });
      return;
    }
    if (reason.length < 3 || reason.length > 1000) {
      res.status(400).json({ success: false, message: "Give a reason (3–1000 characters) for ending this room." });
      return;
    }
    const room: any = await LiveClassSession.findById(id).select("status startedAt scheduledEndTime tuitionSessionId title").lean();
    if (!room) {
      res.status(404).json({ success: false, message: "Live class not found." });
      return;
    }
    if (room.status !== "live") {
      res.status(409).json({ success: false, message: `This room is already ${room.status}.` });
      return;
    }
    if (!isStaleRoom(room)) {
      res.status(409).json({ success: false, message: "This room is not overdue: only rooms left open can be ended from here." });
      return;
    }

    let tuitionSessionCompleted = false;
    if (room.tuitionSessionId) {
      const check = await checkSessionIdleAutoLogout(String(room.tuitionSessionId));
      tuitionSessionCompleted = Boolean(check.expired);
    }
    const now = new Date();
    const durationMinutes = room.startedAt ? Math.max(0, Math.round((now.getTime() - new Date(room.startedAt).getTime()) / 60000)) : 0;
    // Conditional on still being live: the auto-end above, or another admin, may have ended it.
    const ended = await LiveClassSession.findOneAndUpdate(
      { _id: room._id, status: "live" },
      {
        $set: {
          status: "ended",
          endedAt: now,
          isForceLoggedOut: true,
          forceLogoutReason: `Ended by EduPye: ${reason}`,
          activeParticipants: [],
          totalDurationMinutes: durationMinutes,
        },
      },
      { returnDocument: "after" }
    ).lean();
    if (!ended && !tuitionSessionCompleted) {
      res.status(409).json({ success: false, message: "The room was ended meanwhile. Reload to see it." });
      return;
    }

    const actor = req.user as any;
    void recordAudit({
      action: "admin.live_class_force_ended",
      actor: { userId: actor?._id, email: actor?.email, kind: "admin" },
      target: { type: "LiveClassSession", id: room._id },
      details: { title: room.title, reason, tuitionSessionId: room.tuitionSessionId ? String(room.tuitionSessionId) : undefined, tuitionSessionCompleted },
    });
    res.json({
      success: true,
      tuitionSessionCompleted,
      message: tuitionSessionCompleted
        ? "Room ended. Its tuition session was completed by the usual 15-minute post-session rule."
        : "Room ended. The tuition session (if any) was not changed.",
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Could not end the room." });
  }
}

export default adminOversightController;
