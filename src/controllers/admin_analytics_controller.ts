import { Request, Response } from "express";
import mongoose from "mongoose";
import User from "../models/User";
import Course from "../models/Course";
import Enrollment from "../models/Enrollment";
import PaymentSubmission from "../models/PaymentSubmission";
import LiveClassSession from "../models/LiveClassSession";
import TuitionProgram from "../models/TuitionProgram";
import { ADMIN_MODULES, hasModuleAccess, isAdmin, isSuperAdmin } from "../middlewares/admin_module_middleware";
import { zonedParts, zonedTimeToUtc } from "../utils/timezone";

/**
 * Admin analytics and the all-enrolments list (repository boundary plan, step 2).
 * Both are read-only. Money figures are for Admin and Super Admin only (owner decision);
 * other admin roles get `null` in their place.
 */

const BUSINESS_TZ = "Asia/Kolkata";
const isId = (v: unknown): v is string => typeof v === "string" && mongoose.Types.ObjectId.isValid(v);
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const roleOf = (req: Request) => String((req.user as any)?.adminRole || (req.user as any)?.role || "");
const canSeeMoney = (req: Request) => {
  const role = roleOf(req);
  return isAdmin(role) || isSuperAdmin(role);
};
const round2 = (n: number) => Math.round((n || 0) * 100) / 100;
const nameOf = (u: any) => (u ? u.displayName || u.name || u.email || "Unknown" : "Unknown");

/** The last `count` calendar months in India time, oldest first, as "YYYY-MM" keys. */
function monthKeys(now: Date, count: number): { keys: string[]; from: Date } {
  const p = zonedParts(now, BUSINESS_TZ);
  const keys: string[] = [];
  let y = p.year;
  let m = p.month;
  for (let i = 0; i < count; i++) {
    keys.unshift(`${y}-${String(m).padStart(2, "0")}`);
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  const [fy, fm] = keys[0].split("-").map(Number);
  return { keys, from: zonedTimeToUtc(fy, fm, 1, 0, 0, BUSINESS_TZ) };
}

const monthOf = (field: string) => ({ $dateToString: { format: "%Y-%m", date: field, timezone: BUSINESS_TZ } });

// ---------------------------------------------------------------------------
// GET /api/admin/analytics?months=6   (Dashboard module; every admin role)
// ---------------------------------------------------------------------------
export const getAnalytics = async (req: Request, res: Response): Promise<void> => {
  try {
    const raw = req.query.months === undefined ? 6 : Number(req.query.months);
    if (!Number.isInteger(raw) || raw < 1 || raw > 24) {
      res.status(400).json({ success: false, message: "months must be a whole number from 1 to 24." });
      return;
    }
    const now = new Date();
    const { keys, from } = monthKeys(now, raw);
    const money = canSeeMoney(req);
    const academy = hasModuleAccess(req.user as any, ADMIN_MODULES.EDUPYE_ACADEMY);

    const [signupRows, enrolRows, revenueRows, topCourseRows, courseRevenueRows, teacherRows, paymentStatusRows] =
      await Promise.all([
        User.aggregate([
          // Admin and staff accounts are never counted as learners or teachers.
          { $match: { createdAt: { $gte: from, $lte: now }, $or: [{ adminRole: null }, { adminRole: { $exists: false } }] } },
          {
            $project: {
              month: monthOf("$createdAt"),
              teacher: {
                $in: [{ $ifNull: ["$activeRole", "$userType"] }, ["teacher", "tuition_provider", "educator"]],
              },
            },
          },
          {
            $group: {
              _id: "$month",
              total: { $sum: 1 },
              teachers: { $sum: { $cond: ["$teacher", 1, 0] } },
            },
          },
        ]),
        Enrollment.aggregate([
          { $match: { enrolledAt: { $gte: from, $lte: now } } },
          { $group: { _id: monthOf("$enrolledAt"), count: { $sum: 1 } } },
        ]),
        money
          ? PaymentSubmission.aggregate([
              { $match: { status: "APPROVED" } },
              // Counted when EduPye verified it (same basis as the dashboard overview).
              { $addFields: { verifiedAt: { $ifNull: ["$reviewedAt", "$updatedAt"] } } },
              { $match: { verifiedAt: { $gte: from, $lte: now } } },
              {
                $group: {
                  _id: monthOf("$verifiedAt"),
                  amount: { $sum: "$amount" },
                  count: { $sum: 1 },
                },
              },
            ])
          : Promise.resolve([]),
        Enrollment.aggregate([
          {
            $group: {
              _id: "$course",
              enrolments: { $sum: 1 },
              recent: { $sum: { $cond: [{ $gte: ["$enrolledAt", from] }, 1, 0] } },
              completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
              avgProgress: { $avg: "$progressPercentage" },
            },
          },
          { $sort: { enrolments: -1 } },
          { $limit: 10 },
        ]),
        money
          ? PaymentSubmission.aggregate([
              { $match: { status: "APPROVED", purpose: "course", course: { $ne: null } } },
              { $group: { _id: "$course", amount: { $sum: "$amount" } } },
            ])
          : Promise.resolve([]),
        LiveClassSession.aggregate([
          { $match: { status: "ended", endedAt: { $gte: from, $lte: now } } },
          {
            $group: {
              _id: "$hostId",
              classes: { $sum: 1 },
              minutes: {
                $sum: {
                  $cond: [
                    { $and: ["$startedAt", "$endedAt"] },
                    { $divide: [{ $subtract: ["$endedAt", "$startedAt"] }, 60000] },
                    0,
                  ],
                },
              },
            },
          },
          { $sort: { classes: -1 } },
          { $limit: 10 },
        ]),
        academy
          ? PaymentSubmission.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }])
          : Promise.resolve([]),
      ]);

    const courseIds = topCourseRows.map((r: any) => r._id).filter(Boolean);
    const teacherIds = teacherRows.map((r: any) => r._id).filter(Boolean);
    const [courses, teachers] = await Promise.all([
      Course.find({ _id: { $in: courseIds } }).select("title status price").lean(),
      User.find({ _id: { $in: teacherIds } }).select("name displayName email teacherCode").lean(),
    ]);
    const courseMap = new Map(courses.map((c: any) => [String(c._id), c]));
    const teacherMap = new Map(teachers.map((t: any) => [String(t._id), t]));
    const courseRevenue = new Map(courseRevenueRows.map((r: any) => [String(r._id), r.amount]));

    const signups = new Map(signupRows.map((r: any) => [r._id, r]));
    const enrols = new Map(enrolRows.map((r: any) => [r._id, r.count]));
    const months = keys.map((key) => {
      const s: any = signups.get(key);
      const row: any = {
        month: key,
        newAccounts: s?.total || 0,
        newTeachers: s?.teachers || 0,
        courseEnrolments: enrols.get(key) || 0,
        revenue: null,
      };
      if (money) {
        const course = revenueRows.find((r: any) => r._id === key);
        row.revenue = { course: round2(course?.amount || 0), courseCount: course?.count || 0 };
      }
      return row;
    });

    const paymentStatus: Record<string, number> | null = academy
      ? Object.fromEntries(paymentStatusRows.map((r: any) => [String(r._id), r.count]))
      : null;

    res.json({
      success: true,
      data: {
        generatedAt: now,
        timeZone: BUSINESS_TZ,
        currency: "INR",
        from,
        months,
        totals: {
          newAccounts: months.reduce((n, m) => n + m.newAccounts, 0),
          courseEnrolments: months.reduce((n, m) => n + m.courseEnrolments, 0),
          courseRevenue: money ? round2(months.reduce((n, m) => n + (m.revenue?.course || 0), 0)) : null,
        },
        topCourses: topCourseRows.map((r: any) => {
          const c: any = courseMap.get(String(r._id));
          return {
            courseId: String(r._id),
            title: c?.title || "Deleted course",
            status: c?.status || null,
            enrolments: r.enrolments,
            enrolmentsInPeriod: r.recent,
            completed: r.completed,
            completionRate: r.enrolments ? Math.round((r.completed / r.enrolments) * 100) : 0,
            averageProgress: Math.round(r.avgProgress || 0),
            revenue: money ? round2(courseRevenue.get(String(r._id)) || 0) : null,
          };
        }),
        teacherActivity: teacherRows.map((r: any) => {
          const t: any = teacherMap.get(String(r._id));
          return {
            teacherId: String(r._id),
            name: nameOf(t),
            teacherCode: t?.teacherCode || null,
            classesHeld: r.classes,
            hoursTaught: Math.round((r.minutes / 60) * 10) / 10,
          };
        }),
        paymentStatus,
        basis:
          "Months are calendar months in India time. Revenue is bank/UPI payments EduPye verified (approved), by verification date; course fees go fully to EduPye.",
      },
    });
  } catch (error: any) {
    console.error("Admin analytics failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load analytics." });
  }
};

// ---------------------------------------------------------------------------
// GET /api/admin/enrollments?type=course|programme&q&courseId&programId&paymentStatus&page&limit
// Course enrolments: Admin and Super Admin (courses are their work). Programme enrolments: any admin
// with the EduPye Academy module.
// ---------------------------------------------------------------------------
export const listAllEnrollments = async (req: Request, res: Response): Promise<void> => {
  try {
    const type = String(req.query.type || "course");
    if (type !== "course" && type !== "programme") {
      res.status(400).json({ success: false, message: "type must be course or programme." });
      return;
    }
    if (type === "course" && !canSeeMoney(req)) {
      res.status(403).json({ success: false, message: "Course enrolments are for Admin and Super Admin." });
      return;
    }
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "25"), 10) || 25));
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";

    let learnerIds: mongoose.Types.ObjectId[] | null = null;
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      const found = await User.find({
        $or: [{ name: rx }, { displayName: rx }, { email: rx }, { studentCode: rx }],
      } as any)
        .select("_id")
        .limit(500)
        .lean();
      learnerIds = found.map((u: any) => u._id);
    }

    if (type === "course") {
      const filter: Record<string, any> = {};
      if (req.query.courseId !== undefined) {
        if (!isId(req.query.courseId)) {
          res.status(400).json({ success: false, message: "Invalid course id." });
          return;
        }
        filter.course = new mongoose.Types.ObjectId(req.query.courseId);
      }
      const paymentStatus = req.query.paymentStatus ? String(req.query.paymentStatus) : "";
      if (paymentStatus) {
        if (!["free", "paid", "waived", "pending"].includes(paymentStatus)) {
          res.status(400).json({ success: false, message: "paymentStatus must be free, paid, waived or pending." });
          return;
        }
        filter.paymentStatus = paymentStatus;
      }
      if (learnerIds) filter.learner = { $in: learnerIds };
      const [total, rows] = await Promise.all([
        Enrollment.countDocuments(filter),
        Enrollment.find(filter)
          .sort({ enrolledAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .populate("learner", "name displayName email studentCode")
          .populate("course", "title price")
          .select("learner course status paymentStatus progressPercentage enrolledAt")
          .lean(),
      ]);
      res.json({
        success: true,
        type,
        total,
        page,
        limit,
        enrollments: rows.map((e: any) => ({
          id: String(e._id),
          learner: e.learner
            ? { id: String(e.learner._id), name: nameOf(e.learner), email: e.learner.email, studentCode: e.learner.studentCode || null }
            : null,
          course: e.course ? { id: String(e.course._id), title: e.course.title, price: e.course.price } : null,
          status: e.status,
          paymentStatus: e.paymentStatus,
          progressPercentage: e.progressPercentage || 0,
          enrolledAt: e.enrolledAt,
        })),
      });
      return;
    }

    if (!hasModuleAccess(req.user as any, ADMIN_MODULES.EDUPYE_ACADEMY)) {
      res.status(403).json({ success: false, message: "Access denied: EduPye Academy module required." });
      return;
    }
    const match: Record<string, any> = {};
    if (req.query.programId !== undefined) {
      if (!isId(req.query.programId)) {
        res.status(400).json({ success: false, message: "Invalid programme id." });
        return;
      }
      match._id = new mongoose.Types.ObjectId(req.query.programId);
    }
    const pipeline: any[] = [
      { $match: match },
      { $unwind: "$enrolledStudentIds" },
      ...(learnerIds ? [{ $match: { enrolledStudentIds: { $in: learnerIds } } }] : []),
      { $project: { title: 1, code: 1, status: 1, studentId: "$enrolledStudentIds", updatedAt: 1 } },
    ];
    const [countRows, rows] = await Promise.all([
      TuitionProgram.aggregate([...pipeline, { $count: "n" }]),
      TuitionProgram.aggregate([
        ...pipeline,
        { $sort: { title: 1, studentId: 1 } },
        { $skip: (page - 1) * limit },
        { $limit: limit },
      ]),
    ]);
    const students = await User.find({ _id: { $in: rows.map((r: any) => r.studentId) } })
      .select("name displayName email studentCode")
      .lean();
    const studentMap = new Map(students.map((s: any) => [String(s._id), s]));
    res.json({
      success: true,
      type,
      total: countRows[0]?.n || 0,
      page,
      limit,
      enrollments: rows.map((r: any) => {
        const s: any = studentMap.get(String(r.studentId));
        return {
          id: `${r._id}:${r.studentId}`,
          learner: { id: String(r.studentId), name: nameOf(s), email: s?.email || null, studentCode: s?.studentCode || null },
          programme: { id: String(r._id), title: r.title, code: r.code, status: r.status },
        };
      }),
    });
  } catch (error: any) {
    console.error("Enrolment list failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load enrolments." });
  }
};

export default { getAnalytics, listAllEnrollments };
