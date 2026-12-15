/**
 * Programme classes in the EduPye app (owner decision D-12, 2026-12-14):
 * - members (teachers and enrolled students) see the dated classes, with cancellations and reschedules;
 * - the programme's teachers cancel, reschedule or restore a single class, giving a reason;
 * - the programme's teachers record attendance for a class that has been held.
 * The admin app only reads these (attendance report). The weekly timetable is unchanged here.
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import TuitionProgram, { ITuitionProgram } from "../models/TuitionProgram";
import LiveClassSession from "../models/LiveClassSession";
import TuitionAttendance from "../models/TuitionAttendance";
import User from "../models/User";
import { recordAudit } from "../services/audit_service";
import {
  buildProgrammeClasses,
  cancelClass,
  ClassChangeError,
  rescheduleClass,
  restoreClass,
} from "../services/programme_classes_service";
import { DEFAULT_SCHEDULE_TIMEZONE, isValidTimeZone, zonedParts, zonedTimeToUtc } from "../utils/timezone";

const ATTENDANCE_STATUSES = new Set(["present", "absent", "late"]);
const MAX_HELD_CLASSES = 50;
const PAST_DAYS = 14;
const AHEAD_DAYS = 30;

const authUserId = (req: Request): string | undefined =>
  (req.user as any)?._id?.toString() || (req.user as any)?.userId?.toString();
const param = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] || "" : value || "");

type Membership = { program: ITuitionProgram; userId: string; isTeacher: boolean };

/** Loads the programme and the caller's place in it; answers the request itself on failure. */
async function loadMembership(req: Request, res: Response, need: "member" | "teacher"): Promise<Membership | null> {
  const userId = authUserId(req);
  if (!userId) {
    res.status(401).json({ success: false, message: "Authentication required." });
    return null;
  }
  const programId = param(req.params.programId);
  if (!mongoose.Types.ObjectId.isValid(programId)) {
    res.status(400).json({ success: false, message: "Invalid programme id." });
    return null;
  }
  const program = await TuitionProgram.findById(programId);
  if (!program) {
    res.status(404).json({ success: false, message: "Programme not found." });
    return null;
  }
  const isTeacher = (program.teacherIds || []).some((id) => String(id) === userId);
  const isStudent = (program.enrolledStudentIds || []).some((id) => String(id) === userId);
  if (need === "teacher" ? !isTeacher : !isTeacher && !isStudent) {
    res.status(403).json({
      success: false,
      message: need === "teacher" ? "Only this programme's teachers can do this." : "You are not a member of this programme.",
    });
    return null;
  }
  return { program, userId, isTeacher };
}

function sendError(res: Response, error: any, fallback: string) {
  if (error instanceof ClassChangeError) {
    res.status(error.statusCode).json({ success: false, message: error.message });
    return;
  }
  if (error?.name === "ValidationError") {
    res.status(400).json({ success: false, message: error.message });
    return;
  }
  res.status(500).json({ success: false, message: fallback });
}

const dayStart = (program: ITuitionProgram, now: Date, offsetDays: number) => {
  const tz = isValidTimeZone(program.timezone) ? program.timezone : DEFAULT_SCHEDULE_TIMEZONE;
  const p = zonedParts(now, tz);
  return zonedTimeToUtc(p.year, p.month, p.day + offsetDays, 0, 0, tz);
};

/** GET /api/tuition/programs/:programId/classes */
export async function listProgrammeClasses(req: Request, res: Response): Promise<void> {
  try {
    const m = await loadMembership(req, res, "member");
    if (!m) return;
    const now = new Date();
    const classes = buildProgrammeClasses(m.program, {
      from: dayStart(m.program, now, -PAST_DAYS),
      to: new Date(dayStart(m.program, now, AHEAD_DAYS + 1).getTime() - 1),
      now,
    });

    let heldClasses: any[] | undefined;
    if (m.isTeacher) {
      const sessions: any[] = await LiveClassSession.find({ batchId: m.program._id, status: "ended" })
        .select("title hostId startedAt endedAt totalDurationMinutes attendanceLogs")
        .sort({ startedAt: -1 })
        .limit(MAX_HELD_CLASSES)
        .lean();
      const marked: any[] = await TuitionAttendance.find({ sessionId: { $in: sessions.map((s) => s._id) } })
        .select("sessionId records updatedAt")
        .lean();
      const markedBy = new Map(marked.map((a) => [String(a.sessionId), a]));
      heldClasses = sessions.map((s) => {
        const record = markedBy.get(String(s._id));
        return {
          sessionId: String(s._id),
          title: s.title,
          startedAt: s.startedAt || null,
          endedAt: s.endedAt || null,
          durationMinutes: s.totalDurationMinutes ?? null,
          joinedStudents: (s.attendanceLogs || []).filter((l: any) => l.role === "student").length,
          attendanceMarked: Boolean(record),
          markedPresent: record
            ? (record.records || []).filter((r: any) => r.status === "present" || r.status === "late").length
            : null,
          markedAt: record?.updatedAt || null,
        };
      });
    }

    res.json({
      success: true,
      programId: String(m.program._id),
      timezone: isValidTimeZone(m.program.timezone) ? m.program.timezone : DEFAULT_SCHEDULE_TIMEZONE,
      canManage: m.isTeacher && m.program.status === "active",
      classes,
      heldClasses,
    });
  } catch (error) {
    sendError(res, error, "Failed to load the programme's classes.");
  }
}

async function applyChange(
  req: Request,
  res: Response,
  kind: "cancel" | "reschedule" | "restore"
): Promise<void> {
  try {
    const m = await loadMembership(req, res, "teacher");
    if (!m) return;
    if (m.program.status !== "active") {
      res.status(409).json({ success: false, message: "Classes can only be changed while the programme is active." });
      return;
    }
    const teacherId = new mongoose.Types.ObjectId(m.userId);
    const body = req.body || {};
    let details: Record<string, unknown> = { date: body.date, startTime: body.startTime };
    if (kind === "cancel") {
      const change = cancelClass(m.program, body, teacherId);
      details = { ...details, reason: change.reason };
    } else if (kind === "reschedule") {
      const change = rescheduleClass(m.program, body, teacherId);
      details = { ...details, newDate: change.newDate, newStartTime: change.newStartTime, newEndTime: change.newEndTime, reason: change.reason };
    } else {
      restoreClass(m.program, body);
    }
    m.program.markModified("classChanges");
    await m.program.save();

    await recordAudit({
      action: `tuition.programme_class_${kind === "cancel" ? "cancelled" : kind === "reschedule" ? "rescheduled" : "restored"}`,
      actor: { userId: m.userId, email: (req.user as any)?.email || null },
      target: { type: "tuition_program", id: String(m.program._id) },
      details,
      req,
    });

    const now = new Date();
    res.json({
      success: true,
      message:
        kind === "cancel" ? "Class cancelled." : kind === "reschedule" ? "Class rescheduled." : "Class put back at its usual time.",
      classes: buildProgrammeClasses(m.program, {
        from: dayStart(m.program, now, -PAST_DAYS),
        to: new Date(dayStart(m.program, now, AHEAD_DAYS + 1).getTime() - 1),
        now,
      }),
    });
  } catch (error) {
    sendError(res, error, "Failed to change the class.");
  }
}

/** POST /api/tuition/programs/:programId/classes/cancel  { date, startTime, reason } */
export const cancelProgrammeClass = (req: Request, res: Response) => applyChange(req, res, "cancel");
/** POST /api/tuition/programs/:programId/classes/reschedule  { date, startTime, newDate, newStartTime, newEndTime, reason } */
export const rescheduleProgrammeClass = (req: Request, res: Response) => applyChange(req, res, "reschedule");
/** POST /api/tuition/programs/:programId/classes/restore  { date, startTime } */
export const restoreProgrammeClass = (req: Request, res: Response) => applyChange(req, res, "restore");

/** Loads an ended live class of this programme; answers the request itself on failure. */
async function loadHeldClass(req: Request, res: Response, program: ITuitionProgram): Promise<any | null> {
  const sessionId = param(req.params.sessionId);
  if (!mongoose.Types.ObjectId.isValid(sessionId)) {
    res.status(400).json({ success: false, message: "Invalid class id." });
    return null;
  }
  const session: any = await LiveClassSession.findById(sessionId)
    .select("title batchId status startedAt endedAt attendanceLogs")
    .lean();
  if (!session || String(session.batchId) !== String(program._id)) {
    res.status(404).json({ success: false, message: "Class not found in this programme." });
    return null;
  }
  if (session.status !== "ended") {
    res.status(409).json({ success: false, message: "Attendance can be recorded once the class has ended." });
    return null;
  }
  return session;
}

/** GET /api/tuition/programs/:programId/classes/:sessionId/attendance */
export async function getClassAttendance(req: Request, res: Response): Promise<void> {
  try {
    const m = await loadMembership(req, res, "teacher");
    if (!m) return;
    const session = await loadHeldClass(req, res, m.program);
    if (!session) return;
    const students: any[] = await User.find({ _id: { $in: m.program.enrolledStudentIds || [] } })
      .select("name studentCode")
      .lean();
    const record: any = await TuitionAttendance.findOne({ sessionId: session._id }).lean();
    const recorded = new Map((record?.records || []).map((r: any) => [String(r.studentId), r]));
    const joined = new Set(
      (session.attendanceLogs || []).filter((l: any) => l.role === "student").map((l: any) => String(l.userId))
    );
    res.json({
      success: true,
      session: { id: String(session._id), title: session.title, startedAt: session.startedAt, endedAt: session.endedAt },
      marked: Boolean(record),
      markedAt: record?.updatedAt || null,
      students: students
        .map((s) => {
          const r: any = recorded.get(String(s._id));
          return {
            studentId: String(s._id),
            name: s.name,
            studentCode: s.studentCode || null,
            joinedLiveClass: joined.has(String(s._id)),
            status: r ? r.status : null,
            remarks: r?.remarks || "",
          };
        })
        .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""))),
    });
  } catch (error) {
    sendError(res, error, "Failed to load attendance.");
  }
}

/** PUT /api/tuition/programs/:programId/classes/:sessionId/attendance  { records: [{ studentId, status, remarks? }] } */
export async function saveClassAttendance(req: Request, res: Response): Promise<void> {
  try {
    const m = await loadMembership(req, res, "teacher");
    if (!m) return;
    const session = await loadHeldClass(req, res, m.program);
    if (!session) return;

    const input = Array.isArray(req.body?.records) ? req.body.records : null;
    if (!input || input.length === 0) {
      res.status(400).json({ success: false, message: "Send a status for each student." });
      return;
    }
    const enrolled = new Set((m.program.enrolledStudentIds || []).map(String));
    const seen = new Set<string>();
    const records = [];
    for (const r of input) {
      const studentId = String(r?.studentId || "");
      if (!enrolled.has(studentId)) {
        res.status(400).json({ success: false, message: "Every student must be enrolled in this programme." });
        return;
      }
      if (seen.has(studentId)) {
        res.status(400).json({ success: false, message: "A student appears more than once." });
        return;
      }
      if (!ATTENDANCE_STATUSES.has(r.status)) {
        res.status(400).json({ success: false, message: "Status must be present, absent or late." });
        return;
      }
      const remarks = typeof r.remarks === "string" ? r.remarks.trim() : "";
      if (remarks.length > 200) {
        res.status(400).json({ success: false, message: "Remarks must be at most 200 characters." });
        return;
      }
      seen.add(studentId);
      records.push({ studentId: new mongoose.Types.ObjectId(studentId), status: r.status, remarks, markedAt: new Date() });
    }

    await TuitionAttendance.findOneAndUpdate(
      { sessionId: session._id },
      { $set: { records, providerId: new mongoose.Types.ObjectId(m.userId) } },
      { upsert: true, returnDocument: "after", runValidators: true }
    );
    await recordAudit({
      action: "tuition.programme_attendance_recorded",
      actor: { userId: m.userId, email: (req.user as any)?.email || null },
      target: { type: "live_class_session", id: String(session._id) },
      details: {
        programId: String(m.program._id),
        present: records.filter((r) => r.status !== "absent").length,
        total: records.length,
      },
      req,
    });
    res.json({ success: true, message: "Attendance saved.", saved: records.length });
  } catch (error) {
    sendError(res, error, "Failed to save attendance.");
  }
}
