import { escapeRegex } from "../utils/regex";
import { statusForError } from "../utils/http_errors";
import { Request, Response } from "express";
import mongoose from "mongoose";
import crypto from "crypto";
import AcademyFeeStructure from "../models/AcademyFeeStructure";
import AcademyFeePayment from "../models/AcademyFeePayment";
import { listFeeDefaulters, currentAcademyMonthLabel } from "../services/programme_fee_service";
import { isAdmin, isSuperAdmin } from "../middlewares/admin_module_middleware";
import AcademyExpense from "../models/AcademyExpense";
import AcademyNotice from "../models/AcademyNotice";
import AcademyEnquiry from "../models/AcademyEnquiry";
import TuitionProgram from "../models/TuitionProgram";
import LiveClassSession from "../models/LiveClassSession";
import User from "../models/User";

/** India Standard Time is UTC+05:30; EduPye days and months follow it. */
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** Midnight today in India time, as a UTC instant. */
function startOfTodayIst(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS);
}

/** [start, end) of a calendar month ("2026-02") in India time, or null for a malformed month. */
export function monthRangeIst(month: string): { start: Date; end: Date } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return null;
  const year = Number(m[1]);
  const monthIndex = Number(m[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;
  return {
    start: new Date(Date.UTC(year, monthIndex, 1) - IST_OFFSET_MS),
    end: new Date(Date.UTC(year, monthIndex + 1, 1) - IST_OFFSET_MS),
  };
}

export const academyController = {
  // ==========================================
  // 1. FEE MANAGEMENT
  // ==========================================

  /**
   * GET /api/admin/academy/fees/structures
   */
  async getFeeStructures(req: Request, res: Response): Promise<void> {
    try {
      const { session = "2026-27", className, programId } = req.query;
      const query: any = { session };
      if (className && className !== "all") query.className = className;
      if (programId && programId !== "all") query.programId = programId;

      // Only structures an admin created are returned; none are invented when the list is empty.
      const structures = await AcademyFeeStructure.find(query).sort({ amount: 1 }).populate("programId", "title code subject grade");

      res.status(200).json({ success: true, count: structures.length, structures });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * POST /api/admin/academy/fees/structures
   */
  async createFeeStructure(req: Request, res: Response): Promise<void> {
    try {
      const { programId, className, title, amount, billingType, includedSessions, session = "2026-27" } = req.body;
      if (!title || amount === undefined || !className) {
        res.status(400).json({ success: false, message: "Class name, title, and amount are required." });
        return;
      }

      const structure = await AcademyFeeStructure.create({
        programId: programId && mongoose.Types.ObjectId.isValid(programId) ? programId : null,
        className,
        title,
        amount: Number(amount),
        billingType: billingType || "Monthly",
        includedSessions: includedSessions ? Number(includedSessions) : null,
        session,
      });

      res.status(201).json({ success: true, message: "Fee structure created successfully", structure });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * GET /api/admin/academy/fees/payments
   */
  async getFeePayments(req: Request, res: Response): Promise<void> {
    try {
      const { session = "2026-27", studentId, programId, status } = req.query;
      const query: any = { session };
      if (studentId) query.studentId = studentId;
      if (programId && programId !== "all") query.programId = programId;
      if (status && status !== "all") query.status = status;

      const payments = await AcademyFeePayment.find(query)
        .sort({ paidAt: -1 })
        .populate("studentId", "name email studentCode")
        .populate("programId", "title code subject grade")
        .populate("feeStructureId", "title billingType amount");

      res.status(200).json({ success: true, count: payments.length, payments });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * POST /api/admin/academy/fees/payments OR /fees/collect
   */
  async collectFeePayment(req: Request, res: Response): Promise<void> {
    try {
      const {
        studentId,
        studentCode,
        studentName,
        programId,
        feeStructureId,
        monthOrTerm = currentAcademyMonthLabel(),
        amountDue,
        amountPaid,
        paymentMode = "UPI",
        remarks,
        session = "2026-27",
        receiptNo,
      } = req.body;

      if (!studentId && !studentCode) {
        res.status(400).json({ success: false, message: "Student identifier is required." });
        return;
      }

      let user = null;
      if (studentId && mongoose.Types.ObjectId.isValid(studentId)) {
        user = await User.findById(studentId);
      } else if (studentCode) {
        user = await User.findOne({ studentCode });
      }

      const finalStudentId = user ? user._id : studentId;
      const finalStudentCode = user?.studentCode || studentCode || "STU-GEN";
      const finalStudentName = user?.displayName || user?.name || studentName || "Student";

      const due = Number(amountDue || amountPaid || 0);
      const paid = Number(amountPaid || 0);
      const balance = Math.max(0, due - paid);
      const status = balance <= 0 ? "Paid" : paid > 0 ? "Partial" : "Pending";

      const finalReceiptNo =
        receiptNo ||
        `RCP-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`;

      const payment = await AcademyFeePayment.create({
        receiptNo: finalReceiptNo,
        studentId: finalStudentId,
        studentCode: finalStudentCode,
        studentName: finalStudentName,
        programId: programId && mongoose.Types.ObjectId.isValid(programId) ? programId : null,
        feeStructureId: feeStructureId && mongoose.Types.ObjectId.isValid(feeStructureId) ? feeStructureId : null,
        monthOrTerm,
        amountDue: due,
        amountPaid: paid,
        balance,
        paymentMode,
        status,
        paidAt: new Date(),
        remarks: remarks || "",
        session,
      });

      res.status(201).json({
        success: true,
        message: `Payment of ₹${paid} recorded under receipt ${finalReceiptNo}`,
        payment,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * GET /api/admin/academy/fees/defaulters
   */
  async getFeeDefaulters(req: Request, res: Response): Promise<void> {
    try {
      const session = typeof req.query.session === "string" && req.query.session.trim() ? req.query.session.trim() : "2026-27";
      // Real data only: each student's batch fee structure and the fee payments recorded for it.
      const defaulters = await listFeeDefaulters(session);
      const totalOverdueAmount = defaulters.reduce((acc, d) => acc + d.overdueAmount, 0);
      res.status(200).json({ success: true, count: defaulters.length, totalOverdueAmount, defaulters });
    } catch (err: any) {
      console.error("Fee defaulters failed:", err?.message);
      res.status(500).json({ success: false, message: "Could not load fee defaulters." });
    }
  },

  // ==========================================
  // 2. TUITION ATTENDANCE (1-on-1 & 1-to-N)
  // ==========================================

  /**
   * GET /api/admin/academy/dashboard-kpis
   * Live dashboard summary metrics
   */
  async getDashboardKpis(req: Request, res: Response): Promise<void> {
    try {
      const { session = "2026-27" } = req.query;

      const [totalStudents, certifiedTeachers, activeBatches, payments, todayClasses] = await Promise.all([
        User.countDocuments({
          $or: [
            { role: { $in: ["student", "learner", "personal"] } },
            { activeRole: { $in: ["student", "learner", "personal"] } },
            { userType: { $in: ["student", "learner", "personal"] } },
            { roles: { $in: ["student", "learner", "personal"] } },
          ],
        } as any),
        User.countDocuments({
          tuitionApprovalStatus: "approved",
          $or: [
            { role: { $in: ["teacher", "tuition_provider", "educator"] } },
            { activeRole: { $in: ["teacher", "tuition_provider", "educator"] } },
            { userType: { $in: ["teacher", "tuition_provider", "educator"] } },
            { roles: { $in: ["teacher", "tuition_provider", "educator"] } },
          ],
        } as any),
        TuitionProgram.countDocuments({ status: "active" }),
        AcademyFeePayment.find({ session }),
        // Attendance is recorded by teachers in the EduPye app: programme live classes that ended today.
        LiveClassSession.find({ status: "ended", batchId: { $ne: null }, endedAt: { $gte: startOfTodayIst() } })
          .select("batchId attendanceLogs")
          .lean(),
      ]);

      // Calculate pending dues
      let totalPaidAmount = 0;
      payments.forEach((p) => {
        totalPaidAmount += p.amountPaid;
      });

      // Money figures are for Admin and Super Admin only (Phase 8 decision). Pending dues are the real total
      // owed by students in paid batches (see programme_fee_service), never an estimate.
      const kpiRole = (req.user as any)?.adminRole || (req.user as any)?.role;
      const seesMoney = isAdmin(kpiRole) || isSuperAdmin(kpiRole);
      const pendingDues = seesMoney
        ? (await listFeeDefaulters(String(session))).reduce((acc, d) => acc + d.overdueAmount, 0)
        : null;

      // Today attendance percentage; null (shown as "—") when nothing has been recorded today
      let todayRate: string | null = null;
      if (todayClasses.length > 0) {
        const programmes: any[] = await TuitionProgram.find({ _id: { $in: todayClasses.map((c: any) => c.batchId) } })
          .select("enrolledStudentIds")
          .lean();
        const enrolledBy = new Map(programmes.map((p) => [String(p._id), new Set((p.enrolledStudentIds || []).map(String))]));
        let pres = 0;
        let tot = 0;
        todayClasses.forEach((c: any) => {
          const enrolled = enrolledBy.get(String(c.batchId));
          if (!enrolled || enrolled.size === 0) return;
          tot += enrolled.size;
          const joined = new Set((c.attendanceLogs || []).filter((l: any) => l.role === "student").map((l: any) => String(l.userId)));
          enrolled.forEach((id) => {
            if (joined.has(id)) pres += 1;
          });
        });
        if (tot > 0) {
          todayRate = `${((pres / tot) * 100).toFixed(1)}%`;
        }
      }

      res.status(200).json({
        success: true,
        totalStudents,
        certifiedTeachers,
        activeBatches,
        pendingDues,
        todayAttendanceRate: todayRate,
        totalPaidAmount: seesMoney ? totalPaidAmount : null,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  // ==========================================
  // 4. TUITION ASSESSMENTS & MARKS
  // ==========================================

  // ==========================================
  // 5. TUTOR PAYROLL (SESSION-BASED & RETAINER)
  // ==========================================

  // ==========================================
  // 6. CENTER EXPENSES & FINANCE SUMMARY (P&L)
  // ==========================================

  /**
   * GET /api/admin/academy/expenses
   */
  async getExpenses(req: Request, res: Response): Promise<void> {
    try {
      const { month, category, session = "2026-27" } = req.query;
      const query: any = { session };
      if (month && month !== "all") query.date = { $regex: `^${escapeRegex(month)}` };
      if (category && category !== "all") query.category = category;

      const expenses = await AcademyExpense.find(query).sort({ date: -1, createdAt: -1 });
      res.status(200).json({ success: true, expenses });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * POST /api/admin/academy/expenses
   */
  async createExpense(req: Request, res: Response): Promise<void> {
    try {
      const { category, title, amount, date = new Date().toISOString().split("T")[0], paymentMode = "Bank Transfer", paidTo, notes = "", session = "2026-27" } = req.body;

      if (!title || !amount || !category || !paidTo) {
        res.status(400).json({ success: false, message: "Category, title, amount, and paidTo are required" });
        return;
      }

      const expense = await AcademyExpense.create({
        category,
        title: title.trim(),
        amount: Number(amount),
        date,
        paymentMode,
        paidTo: paidTo.trim(),
        notes: notes.trim(),
        session,
      });

      res.status(201).json({ success: true, message: "Expense recorded successfully", expense });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * GET /api/admin/academy/finance/summary?month=YYYY-MM
   */
  async getFinanceSummary(req: Request, res: Response): Promise<void> {
    try {
      const { month = new Date().toISOString().slice(0, 7), session = "2026-27" } = req.query;

      const range = monthRangeIst(String(month));
      if (!range) {
        res.status(400).json({ success: false, message: "Month must look like 2026-12." });
        return;
      }

      const [payments, expenses] = await Promise.all([
        AcademyFeePayment.find({
          session,
          // Whole calendar month in India time (fixes the old "-31" end date that ran into the next month).
          paidAt: { $gte: range.start, $lt: range.end },
        }),
        AcademyExpense.find({
          session,
          date: { $regex: `^${escapeRegex(month)}` },
        }),
      ]);

      let totalFeeIncome = 0;
      payments.forEach((p) => {
        totalFeeIncome += p.amountPaid;
      });

      let totalCenterExpenses = 0;
      const categoryBreakdown: Record<string, number> = {
        "Rent & Utilities": 0,
        "Study Material & Printing": 0,
        "Software & Equipment": 0,
        Marketing: 0,
        Other: 0,
      };

      expenses.forEach((e) => {
        totalCenterExpenses += e.amount;
        if (categoryBreakdown[e.category] !== undefined) {
          categoryBreakdown[e.category] += e.amount;
        } else {
          categoryBreakdown.Other += e.amount;
        }
      });

      const netSurplus = totalFeeIncome - totalCenterExpenses;

      res.status(200).json({
        success: true,
        month,
        session,
        totalFeeIncome,
        totalCenterExpenses,
        netSurplus,
        categoryBreakdown,
        transactionCounts: {
          feeReceipts: payments.length,
          expenses: expenses.length,
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  // ==========================================
  // 7. BATCH & CENTER NOTICES
  // ==========================================

  /**
   * GET /api/admin/academy/notices
   */
  async getNotices(req: Request, res: Response): Promise<void> {
    try {
      const { audience, programId } = req.query;
      const query: any = {};
      if (audience && audience !== "all") query.audience = audience;
      if (programId && programId !== "all") query.programId = programId;

      const notices = await AcademyNotice.find(query).sort({ createdAt: -1 }).populate("programId", "title subject grade");
      res.status(200).json({ success: true, notices });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * POST /api/admin/academy/notices
   */
  async createNotice(req: Request, res: Response): Promise<void> {
    try {
      const { title, message, audience = "All", programId, priority = "Normal", postedBy = "Academy Director" } = req.body;

      if (!title || !message) {
        res.status(400).json({ success: false, message: "Title and message are required" });
        return;
      }

      const notice = await AcademyNotice.create({
        title: title.trim(),
        message: message.trim(),
        audience,
        programId: programId ? new mongoose.Types.ObjectId(programId) : undefined,
        priority,
        postedBy: postedBy.trim(),
      });

      res.status(201).json({ success: true, message: "Notice published successfully", notice });
    } catch (err: any) {
      res.status(statusForError(err)).json({ success: false, message: err.message });
    }
  },

  /**
   * DELETE /api/admin/academy/notices/:id
   */
  async deleteNotice(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const notice = await AcademyNotice.findByIdAndDelete(id);
      if (!notice) {
        res.status(404).json({ success: false, message: "Notice not found" });
        return;
      }
      res.status(200).json({ success: true, message: "Notice deleted successfully" });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  // ==========================================
  // 8. ADMISSION ENQUIRIES / LEADS
  // ==========================================

  /**
   * GET /api/admin/academy/enquiries
   */
  async getEnquiries(req: Request, res: Response): Promise<void> {
    try {
      const { status, session = "2026-27" } = req.query;
      const query: any = { session };
      if (status && status !== "all") query.status = status;

      // M-5: an empty list stays empty; no sample enquiries are written.
      const enquiries = await AcademyEnquiry.find(query).sort({ createdAt: -1 });

      res.status(200).json({ success: true, enquiries });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * POST /api/admin/academy/enquiries
   */
  async createEnquiry(req: Request, res: Response): Promise<void> {
    try {
      const { studentName, parentName, phone, email, grade = "Class 12", subjects = [], notes = "", followUpDate, session = "2026-27" } = req.body;

      if (!studentName || !parentName || !phone) {
        res.status(400).json({ success: false, message: "Student name, parent name, and phone are required" });
        return;
      }

      const enquiry = await AcademyEnquiry.create({
        studentName: studentName.trim(),
        parentName: parentName.trim(),
        phone: phone.trim(),
        email: email ? email.trim() : undefined,
        grade,
        subjects: Array.isArray(subjects) ? subjects : [subjects],
        notes: notes.trim(),
        followUpDate,
        session,
      });

      res.status(201).json({ success: true, message: "Admission enquiry logged successfully", enquiry });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * PATCH /api/admin/academy/enquiries/:id/status
   */
  async updateEnquiryStatus(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { status, notes } = req.body;

      const updateData: any = {};
      if (status) updateData.status = status;
      if (notes !== undefined) updateData.notes = notes;

      const enquiry = await AcademyEnquiry.findByIdAndUpdate(id, updateData, { returnDocument: "after" });
      if (!enquiry) {
        res.status(404).json({ success: false, message: "Enquiry not found" });
        return;
      }

      res.status(200).json({ success: true, message: "Enquiry updated successfully", enquiry });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message });
    }
  },

  /**
   * POST /api/admin/academy/enquiries/:id/schedule-demo OR /api/academy/enquiries/:id/schedule-demo
   * Assigns tutor, subject, date/time, generates demoRoomId, studentToken, teacherToken,
   * updates status to 'Demo Scheduled', and creates live meeting room.
   */
  async scheduleDemo(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { tutorId, tutorCode, tutorName, subject, scheduledAt, notes } = req.body;

      if (!scheduledAt) {
        res.status(400).json({ success: false, message: "Scheduled date and time are required" });
        return;
      }

      const enquiry = await AcademyEnquiry.findById(id);
      if (!enquiry) {
        res.status(404).json({ success: false, message: "Enquiry not found" });
        return;
      }

      // Resolve tutor details if tutorId provided
      let resolvedTutorId = tutorId ? new mongoose.Types.ObjectId(tutorId) : enquiry.assignedTutorId;
      let resolvedTutorCode = tutorCode || enquiry.assignedTutorCode || "TCH-DEMO";
      let resolvedTutorName = tutorName || enquiry.assignedTutorName || "Assigned Tutor";

      if (tutorId && mongoose.Types.ObjectId.isValid(tutorId)) {
        const tutorUser = await User.findById(tutorId);
        if (tutorUser) {
          resolvedTutorCode = tutorUser.teacherCode || resolvedTutorCode;
          resolvedTutorName = tutorUser.name || tutorUser.displayName || resolvedTutorName;
        }
      }

      // Generate distinct room ID and tokens
      const shortId = id.toString().slice(-6).toUpperCase();
      const randomRoomHex = crypto.randomBytes(3).toString("hex").toUpperCase();
      const demoRoomId = `demo-${shortId}-${randomRoomHex}`;
      const studentToken = `dstu_${crypto.randomBytes(16).toString("hex")}`;
      const teacherToken = `dtch_${crypto.randomBytes(16).toString("hex")}`;

      const demoSubject = subject || enquiry.subjects?.[0] || enquiry.grade || "General";
      const demoScheduledDate = new Date(scheduledAt);

      enquiry.status = "Demo Scheduled";
      enquiry.demoRoomId = demoRoomId;
      enquiry.studentToken = studentToken;
      enquiry.teacherToken = teacherToken;
      enquiry.assignedTutorId = resolvedTutorId;
      enquiry.assignedTutorCode = resolvedTutorCode;
      enquiry.assignedTutorName = resolvedTutorName;
      enquiry.demoSubject = demoSubject;
      enquiry.demoScheduledAt = demoScheduledDate;
      enquiry.demoStatus = "scheduled";

      if (notes) {
        enquiry.notes = enquiry.notes ? `${enquiry.notes}\n[Demo Note]: ${notes}` : `[Demo Note]: ${notes}`;
      }

      await enquiry.save();

      // Ensure LiveClassSession exists for this demo room so WebRTC/SmartBoard stage mounts immediately
      try {
        await LiveClassSession.findOneAndUpdate(
          { title: demoRoomId },
          {
            title: demoRoomId,
            hostId: resolvedTutorId || new mongoose.Types.ObjectId(),
            hostRole: "teacher",
            status: "live",
            sessionType: "smartboard_ad_hoc",
            tuitionSessionId: enquiry._id,
            authorizedStudentIds: [],
            activeParticipants: [],
            settings: { allowMicrophone: true, allowCamera: true, allowScreenShare: true, allowChat: true },
            startedAt: new Date(),
          },
          { upsert: true, returnDocument: "after" }
        );
      } catch (sessionErr) {
        console.warn("Could not pre-provision LiveClassSession for demo room:", sessionErr);
      }

      // Construct frontend join URLs - always point to main EduPye platform (never the admin domain)
      const defaultProductionFrontend = "https://pegpo-frontend-production.vercel.app";
      let frontendBase = (process.env.FRONTEND_URL || defaultProductionFrontend).trim();

      const originHeader = req.headers.origin || req.headers.referer;
      if (originHeader) {
        try {
          const parsed = new URL(originHeader);
          // Only rewrite for local development where admin runs on 5174 and frontend on 5173
          if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
            if (parsed.port === "5174") {
              frontendBase = `${parsed.protocol}//${parsed.hostname}:5173`;
            } else if (!process.env.FRONTEND_URL) {
              frontendBase = parsed.origin;
            }
          }
        } catch {
          // fallback
        }
      }
      frontendBase = frontendBase.replace(/\/$/, "");

      const studentJoinUrl = `${frontendBase}/demo-room/${studentToken}`;
      const teacherJoinUrl = `${frontendBase}/demo-room/${teacherToken}`;

      res.status(200).json({
        success: true,
        message: "Demo class scheduled successfully",
        enquiry,
        demoDetails: {
          demoRoomId,
          studentToken,
          teacherToken,
          studentLink: studentJoinUrl,
          teacherLink: teacherJoinUrl,
          studentJoinUrl,
          teacherJoinUrl,
          assignedTutor: {
            id: resolvedTutorId,
            code: resolvedTutorCode,
            name: resolvedTutorName,
          },
          subject: demoSubject,
          scheduledAt: demoScheduledDate,
          status: "scheduled",
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Failed to schedule demo class" });
    }
  },
};

export default academyController;
