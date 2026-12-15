/**
 * Read-only academic reports for the EduPye admin application.
 *
 * Owner decision (2026-12-14): teachers record attendance, tests and marks in the EduPye app;
 * the admin application only views them. These reports are built from that teacher data:
 *  - classes: live classes the programme's teachers held (LiveClassSession, programme id in batchId),
 *    with attendance from a teacher's manual record (TuitionAttendance) or else the live-class join log;
 *  - results: programme tests and assignments (TuitionProgramAssessment) and homework (TuitionHomework).
 * Nothing here writes data, and no figure is estimated: a student with no data shows null.
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import TuitionProgram from "../models/TuitionProgram";
import LiveClassSession from "../models/LiveClassSession";
import TuitionAttendance from "../models/TuitionAttendance";
import TuitionProgramAssessment from "../models/TuitionProgramAssessment";
import TuitionHomework from "../models/TuitionHomework";
import User from "../models/User";

const MAX_CLASSES = 500;

const percent = (part: number, whole: number): number | null =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;

async function loadProgramme(req: Request, res: Response) {
  const programId = String(req.query.programId || "");
  if (!mongoose.Types.ObjectId.isValid(programId)) {
    res.status(400).json({ success: false, message: "Choose a programme." });
    return null;
  }
  const program: any = await TuitionProgram.findById(programId)
    .select("title code subject grade enrolledStudentIds teacherIds status")
    .lean();
  if (!program) {
    res.status(404).json({ success: false, message: "Programme not found." });
    return null;
  }
  const students: any[] = await User.find({ _id: { $in: program.enrolledStudentIds || [] } })
    .select("name email studentCode")
    .lean();
  return { program, students };
}

const programmeSummary = (program: any) => ({
  id: String(program._id),
  title: program.title,
  code: program.code,
  subject: program.subject,
  grade: program.grade,
  status: program.status,
});

export const adminAcademicReportsController = {
  /** GET /api/admin/academy/reports/attendance?programId= */
  async getAttendanceReport(req: Request, res: Response): Promise<void> {
    try {
      const loaded = await loadProgramme(req, res);
      if (!loaded) return;
      const { program, students } = loaded;

      const classes: any[] = await LiveClassSession.find({ batchId: program._id, status: "ended" })
        .select("title hostId startedAt endedAt totalDurationMinutes attendanceLogs")
        .sort({ startedAt: -1 })
        .limit(MAX_CLASSES)
        .lean();
      const manual: any[] = await TuitionAttendance.find({ sessionId: { $in: classes.map((c) => c._id) } })
        .select("sessionId records")
        .lean();
      const manualBySession = new Map(manual.map((m) => [String(m.sessionId), m]));
      const hosts: any[] = await User.find({ _id: { $in: classes.map((c) => c.hostId) } }).select("name").lean();
      const hostName = new Map(hosts.map((h) => [String(h._id), h.name]));

      const enrolled = new Set(students.map((s) => String(s._id)));
      const attendedCount = new Map<string, number>();
      const classRows = classes.map((c) => {
        const record = manualBySession.get(String(c._id));
        const present = new Set<string>();
        if (record) {
          for (const r of record.records || []) {
            if (r.status === "present" || r.status === "late") present.add(String(r.studentId));
          }
        } else {
          for (const log of c.attendanceLogs || []) {
            if (log.role === "student") present.add(String(log.userId));
          }
        }
        for (const id of present) {
          if (enrolled.has(id)) attendedCount.set(id, (attendedCount.get(id) || 0) + 1);
        }
        const presentEnrolled = [...present].filter((id) => enrolled.has(id)).length;
        return {
          id: String(c._id),
          title: c.title,
          teacherName: hostName.get(String(c.hostId)) || null,
          startedAt: c.startedAt || null,
          endedAt: c.endedAt || null,
          durationMinutes: c.totalDurationMinutes ?? null,
          source: record ? "teacher" : "live_class_log",
          present: presentEnrolled,
          enrolled: enrolled.size,
        };
      });

      const studentRows = students
        .map((s) => {
          const attended = attendedCount.get(String(s._id)) || 0;
          return {
            id: String(s._id),
            name: s.name,
            email: s.email,
            studentCode: s.studentCode || null,
            classesHeld: classRows.length,
            classesAttended: attended,
            attendancePercent: percent(attended, classRows.length),
          };
        })
        .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));

      res.json({
        success: true,
        program: programmeSummary(program),
        classesHeld: classRows.length,
        classes: classRows,
        students: studentRows,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err?.message || "Could not load the attendance report." });
    }
  },

  /** GET /api/admin/academy/reports/results?programId= */
  async getResultsReport(req: Request, res: Response): Promise<void> {
    try {
      const loaded = await loadProgramme(req, res);
      if (!loaded) return;
      const { program, students } = loaded;

      const [assessments, homework]: [any[], any[]] = await Promise.all([
        TuitionProgramAssessment.find({ programId: program._id })
          .select("title type totalMarks dueDate status createdAt submissions")
          .sort({ createdAt: -1 })
          .lean(),
        TuitionHomework.find({ programId: program._id })
          .select("title dueDate createdAt submissions")
          .sort({ createdAt: -1 })
          .lean(),
      ]);

      const perStudent = new Map<string, { scores: number[]; submitted: number; graded: number[] }>();
      const entry = (id: string) => {
        if (!perStudent.has(id)) perStudent.set(id, { scores: [], submitted: 0, graded: [] });
        return perStudent.get(id)!;
      };

      const assessmentRows = assessments.map((a) => {
        const subs: any[] = a.submissions || [];
        const scored: number[] = [];
        for (const sub of subs) {
          const e = entry(String(sub.studentId));
          e.submitted += 1;
          let pct: number | null = null;
          if (a.type === "assignment") {
            // Assignments count only once the teacher has graded them (score/percentage default to 0).
            if (typeof sub.grade === "number" && a.totalMarks > 0) pct = (sub.grade / a.totalMarks) * 100;
          } else if (typeof sub.percentage === "number") pct = sub.percentage;
          else if (typeof sub.score === "number" && (sub.totalMarks || a.totalMarks) > 0)
            pct = (sub.score / (sub.totalMarks || a.totalMarks)) * 100;
          if (pct !== null) {
            e.scores.push(pct);
            scored.push(pct);
          }
        }
        return {
          id: String(a._id),
          title: a.title,
          type: a.type,
          totalMarks: a.totalMarks ?? null,
          dueDate: a.dueDate || null,
          status: a.status,
          submissions: subs.length,
          averagePercent: scored.length ? Math.round((scored.reduce((x, y) => x + y, 0) / scored.length) * 10) / 10 : null,
        };
      });

      const homeworkRows = homework.map((h) => {
        const subs: any[] = h.submissions || [];
        for (const sub of subs) {
          const e = entry(String(sub.studentId));
          e.submitted += 1;
          if (typeof sub.grade === "number") e.graded.push(sub.grade);
        }
        return {
          id: String(h._id),
          title: h.title,
          dueDate: h.dueDate || null,
          submissions: subs.length,
          graded: subs.filter((s) => typeof s.grade === "number").length,
        };
      });

      const studentRows = students
        .map((s) => {
          const e = perStudent.get(String(s._id));
          return {
            id: String(s._id),
            name: s.name,
            email: s.email,
            studentCode: s.studentCode || null,
            workSubmitted: e?.submitted || 0,
            scoredTests: e?.scores.length || 0,
            averagePercent: e && e.scores.length
              ? Math.round((e.scores.reduce((x, y) => x + y, 0) / e.scores.length) * 10) / 10
              : null,
            homeworkGraded: e?.graded.length || 0,
          };
        })
        .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));

      res.json({
        success: true,
        program: programmeSummary(program),
        assessments: assessmentRows,
        homework: homeworkRows,
        students: studentRows,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err?.message || "Could not load the results report." });
    }
  },
};

export default adminAcademicReportsController;
