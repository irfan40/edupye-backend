import { Request, Response } from "express";
import mongoose from "mongoose";
import Course from "../models/Course";
import Enrollment from "../models/Enrollment";
import PaymentSubmission from "../models/PaymentSubmission";
import User from "../models/User";
import {
  PAID_COURSE_APPROVAL_MESSAGE,
  addCourseLesson,
  addCourseSection,
  createCourse,
  deleteCourseLesson,
  deleteCourseSection,
  togglePublishCourse,
  updateCourse,
  updateCourseLesson,
  updateCourseSection,
} from "../services/course_service";
import { recordAudit } from "../services/audit_service";
import { escapeRegex } from "../utils/regex";
import { isBlockedAccountStatus } from "../utils/session";

/**
 * Phase 4 (D-2: admins have full control of courses). Admin course oversight and editing.
 *
 * Every change goes through the same course service the teacher uses, acting for the course's
 * owner, so the same rules apply: a course needs curriculum to be published, a paid course can
 * only be published while its owner is an approved provider, prices are INR, and a course with
 * enrolments is never deleted (archive instead). Every action is audited.
 */

const COURSE_STATUSES = ["draft", "published", "archived"] as const;
type AdminCourseStatus = (typeof COURSE_STATUSES)[number];
const LEVELS = ["Beginner", "Intermediate", "Advanced", "All Levels"];

const actorOf = (req: Request) => {
  const a = req.user as any;
  return { userId: a?._id, email: a?.email, kind: "admin" as const };
};

const isId = (v: unknown): v is string => typeof v === "string" && mongoose.Types.ObjectId.isValid(v);

/** Maps course-service errors to HTTP responses, with admin-facing wording for the paid-course gate. */
const sendServiceError = (res: Response, err: any, ownerLabel?: string) => {
  if (err?.message === PAID_COURSE_APPROVAL_MESSAGE) {
    res.status(409).json({
      success: false,
      code: "OWNER_NOT_APPROVED_PROVIDER",
      message: `${ownerLabel || "The course owner"} is not an approved course provider, so this paid course cannot be published. Approve them under Course Providers first, or make the course free.`,
    });
    return;
  }
  const status =
    err?.statusCode ||
    (err?.message === "Course not found" || /not found/i.test(err?.message || "") ? 404 : /^Forbidden/.test(err?.message || "") ? 403 : 400);
  res.status(status).json({ success: false, code: err?.code, message: err?.message || "Request failed." });
};

const readReason = (req: Request): string => (typeof req.body?.reason === "string" ? req.body.reason.trim() : "");

const ownerLabelOf = (owner: any) => (owner ? `${owner.name || owner.displayName || owner.email}` : undefined);

/** A user who may own courses: a teacher/provider account that is not an admin and not blocked. */
const isEligibleOwner = (u: any) =>
  Boolean(u) &&
  !u.adminRole &&
  !isBlockedAccountStatus(u.status) &&
  (["teacher", "provider"].includes(u.userType) ||
    ["teacher", "provider"].includes(u.activeRole) ||
    (u.roles || []).some((r: string) => r === "teacher" || r === "provider"));

/** Loads a course and its owner, or answers 400/404. */
async function loadCourseAndOwner(req: Request, res: Response) {
  const id = String(req.params.id);
  if (!isId(id)) {
    res.status(400).json({ success: false, message: "Invalid course id." });
    return null;
  }
  const course = await Course.findById(id).select("provider title status price").lean();
  if (!course) {
    res.status(404).json({ success: false, message: "Course not found." });
    return null;
  }
  const owner = await User.findById(course.provider).select("name displayName email providerApprovalStatus").lean();
  return { course, owner, ownerId: String(course.provider) };
}

const summarizeCourse = (c: any) => ({
  id: String(c._id),
  title: c.title,
  slug: c.slug,
  status: c.status,
  price: c.price || 0,
  currency: c.currency || "INR",
  level: c.level,
  category: c.category,
  language: c.language,
  provider: c.provider && typeof c.provider === "object" && c.provider.email
    ? {
        id: String(c.provider._id),
        name: c.provider.displayName || c.provider.name || c.provider.email,
        email: c.provider.email,
        providerApprovalStatus: c.provider.providerApprovalStatus || "none",
      }
    : { id: String(c.provider), name: c.providerName || "", email: null, providerApprovalStatus: "none" },
  totalLessons: c.totalLessons || 0,
  publishedAt: c.publishedAt || null,
  adminLock: c.adminLock?.lockedAt
    ? { lockedAt: c.adminLock.lockedAt, reason: c.adminLock.reason || null, lockedBy: c.adminLock.lockedBy ? String(c.adminLock.lockedBy) : null }
    : null,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

export const adminCoursesController = {
  /** GET /api/admin/courses?status=&search=&pricing=paid|free&providerId=&page=&limit= */
  async listCourses(req: Request, res: Response): Promise<void> {
    try {
      const status = String(req.query.status || "all");
      const pricing = String(req.query.pricing || "all");
      const search = String(req.query.search || "").trim();
      const providerId = req.query.providerId ? String(req.query.providerId) : "";
      const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "25"), 10) || 25));

      if (status !== "all" && !(COURSE_STATUSES as readonly string[]).includes(status)) {
        res.status(400).json({ success: false, message: "status must be draft, published, archived or all." });
        return;
      }
      if (!["all", "paid", "free"].includes(pricing)) {
        res.status(400).json({ success: false, message: "pricing must be paid, free or all." });
        return;
      }
      if (providerId && !isId(providerId)) {
        res.status(400).json({ success: false, message: "Invalid providerId." });
        return;
      }

      const filter: Record<string, any> = {};
      if (status !== "all") filter.status = status;
      if (pricing === "paid") filter.price = { $gt: 0 };
      if (pricing === "free") filter.$or = [{ price: { $lte: 0 } }, { price: null }];
      if (providerId) filter.provider = new mongoose.Types.ObjectId(providerId);
      if (search) {
        const re = new RegExp(escapeRegex(search), "i");
        const owners = await User.find({ adminRole: null, $or: [{ name: re }, { displayName: re }, { email: re }] })
          .select("_id")
          .limit(500)
          .lean();
        filter.$and = [{ $or: [{ title: re }, { category: re }, { providerName: re }, { provider: { $in: owners.map((o) => o._id) } }] }];
      }

      const [total, courses, counts] = await Promise.all([
        Course.countDocuments(filter),
        Course.find(filter)
          .sort({ updatedAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .select("-sections")
          .populate("provider", "name displayName email providerApprovalStatus")
          .lean(),
        Course.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
      ]);

      const ids = courses.map((c: any) => c._id);
      const [enrolStats, pendingPayments] = await Promise.all([
        Enrollment.aggregate([
          { $match: { course: { $in: ids } } },
          { $group: { _id: { course: "$course", paymentStatus: "$paymentStatus" }, count: { $sum: 1 } } },
        ]),
        PaymentSubmission.aggregate([
          { $match: { course: { $in: ids }, status: "PENDING_VERIFICATION" } },
          { $group: { _id: "$course", count: { $sum: 1 } } },
        ]),
      ]);
      const enrolByCourse = new Map<string, Record<string, number>>();
      for (const row of enrolStats) {
        const key = String(row._id.course);
        const entry = enrolByCourse.get(key) || {};
        entry[row._id.paymentStatus || "unknown"] = row.count;
        enrolByCourse.set(key, entry);
      }
      const pendingByCourse = new Map(pendingPayments.map((p: any) => [String(p._id), p.count]));

      res.json({
        success: true,
        total,
        page,
        limit,
        counts: Object.fromEntries(counts.map((c: any) => [c._id || "unknown", c.count])),
        courses: courses.map((c: any) => {
          const byPayment = enrolByCourse.get(String(c._id)) || {};
          return {
            ...summarizeCourse(c),
            enrolments: { total: Object.values(byPayment).reduce((a, b) => a + b, 0), byPaymentStatus: byPayment },
            pendingPayments: pendingByCourse.get(String(c._id)) || 0,
          };
        }),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Could not load courses." });
    }
  },

  /** GET /api/admin/courses/owners?search=: active teacher / provider accounts that can own a course. */
  async listOwners(req: Request, res: Response): Promise<void> {
    try {
      const search = String(req.query.search || "").trim();
      const filter: Record<string, any> = {
        adminRole: null,
        status: { $nin: ["Archived", "Inactive", "Locked", "Suspended", "archived", "inactive", "locked", "suspended"] },
        $or: [{ userType: { $in: ["teacher", "provider"] } }, { activeRole: { $in: ["teacher", "provider"] } }, { roles: { $in: ["teacher", "provider"] } }],
      };
      if (search) {
        const re = new RegExp(escapeRegex(search), "i");
        filter.$and = [{ $or: [{ name: re }, { displayName: re }, { email: re }, { teacherCode: re }] }];
      }
      const users = await User.find(filter).sort({ name: 1 }).limit(50).select("name displayName email teacherCode providerApprovalStatus status").lean();
      res.json({
        success: true,
        owners: users
          .filter((u: any) => !isBlockedAccountStatus(u.status))
          .map((u: any) => ({
            id: String(u._id),
            name: u.displayName || u.name || u.email,
            email: u.email,
            teacherCode: u.teacherCode || null,
            providerApprovalStatus: u.providerApprovalStatus || "none",
          })),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Could not load teachers." });
    }
  },

  /** GET /api/admin/courses/:id: the full course (curriculum included) with owner and enrolment figures. */
  async getCourse(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id);
      if (!isId(id)) {
        res.status(400).json({ success: false, message: "Invalid course id." });
        return;
      }
      const course = await Course.findById(id).populate("provider", "name displayName email providerApprovalStatus").lean();
      if (!course) {
        res.status(404).json({ success: false, message: "Course not found." });
        return;
      }
      const [byPayment, byStatus, pendingPayments] = await Promise.all([
        Enrollment.aggregate([{ $match: { course: course._id } }, { $group: { _id: "$paymentStatus", count: { $sum: 1 } } }]),
        Enrollment.aggregate([{ $match: { course: course._id } }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
        PaymentSubmission.countDocuments({ course: course._id, status: "PENDING_VERIFICATION" }),
      ]);
      const toMap = (rows: any[]) => Object.fromEntries(rows.map((r) => [r._id || "unknown", r.count]));
      const c: any = course;
      res.json({
        success: true,
        course: {
          ...summarizeCourse(c),
          description: c.description,
          shortDescription: c.shortDescription || "",
          thumbnail: c.thumbnail || "",
          totalDurationMinutes: c.totalDurationMinutes || 0,
          sections: (c.sections || []).map((s: any) => ({
            id: String(s._id),
            title: s.title,
            description: s.description || "",
            order: s.order,
            lessons: (s.lessons || []).map((l: any) => ({
              id: String(l._id),
              title: l.title,
              contentType: l.contentType || l.type,
              durationMinutes: l.durationMinutes || 0,
              videoUrl: l.videoUrl || "",
              articleContent: l.articleContent || "",
              resourceFileName: l.resourceFileName || "",
              isPreviewFree: Boolean(l.isPreviewFree),
              order: l.order,
            })),
          })),
        },
        enrolments: {
          total: byPayment.reduce((a: number, r: any) => a + r.count, 0),
          byPaymentStatus: toMap(byPayment),
          byStatus: toMap(byStatus),
        },
        pendingPayments,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Could not load the course." });
    }
  },

  /** GET /api/admin/courses/:id/enrollments?paymentStatus=&page=&limit= */
  async listEnrollments(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id);
      if (!isId(id)) {
        res.status(400).json({ success: false, message: "Invalid course id." });
        return;
      }
      const paymentStatus = req.query.paymentStatus ? String(req.query.paymentStatus) : "";
      if (paymentStatus && !["free", "paid", "waived", "pending"].includes(paymentStatus)) {
        res.status(400).json({ success: false, message: "paymentStatus must be free, paid, waived or pending." });
        return;
      }
      const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "25"), 10) || 25));
      if (!(await Course.exists({ _id: id }))) {
        res.status(404).json({ success: false, message: "Course not found." });
        return;
      }
      const filter: Record<string, any> = { course: new mongoose.Types.ObjectId(id) };
      if (paymentStatus) filter.paymentStatus = paymentStatus;
      const [total, rows] = await Promise.all([
        Enrollment.countDocuments(filter),
        Enrollment.find(filter)
          .sort({ enrolledAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .populate("learner", "name displayName email studentCode status")
          .select("learner status paymentStatus progressPercentage enrolledAt completedAt")
          .lean(),
      ]);
      res.json({
        success: true,
        total,
        page,
        limit,
        enrollments: rows.map((e: any) => ({
          id: String(e._id),
          learner: e.learner
            ? {
                id: String(e.learner._id),
                name: e.learner.displayName || e.learner.name || e.learner.email,
                email: e.learner.email,
                studentCode: e.learner.studentCode || null,
                status: e.learner.status || "Active",
              }
            : null,
          status: e.status,
          paymentStatus: e.paymentStatus,
          progressPercentage: e.progressPercentage || 0,
          enrolledAt: e.enrolledAt,
          completedAt: e.completedAt || null,
        })),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Could not load enrolments." });
    }
  },

  /** POST /api/admin/courses  { providerId, title, description, category, level, language, price, ... }: created as a draft. */
  async createCourse(req: Request, res: Response): Promise<void> {
    try {
      const providerId = req.body?.providerId;
      if (!isId(providerId)) {
        res.status(400).json({ success: false, message: "Choose the teacher who will own this course (providerId)." });
        return;
      }
      const owner = await User.findById(providerId).select("name displayName email adminRole status userType activeRole roles").lean();
      if (!isEligibleOwner(owner)) {
        res.status(400).json({ success: false, message: "The owner must be an active teacher or course-provider account." });
        return;
      }
      if (req.body?.level !== undefined && !LEVELS.includes(req.body.level)) {
        res.status(400).json({ success: false, message: `level must be one of: ${LEVELS.join(", ")}.` });
        return;
      }
      const price = req.body?.price === undefined || req.body?.price === "" ? 0 : Number(req.body.price);
      if (!Number.isFinite(price) || price < 0) {
        res.status(400).json({ success: false, message: "price must be a number of rupees, 0 or more." });
        return;
      }
      const course = await createCourse(
        { _id: owner!._id as any, name: owner!.displayName || owner!.name, email: owner!.email },
        {
          title: String(req.body?.title || ""),
          description: String(req.body?.description || ""),
          shortDescription: req.body?.shortDescription,
          thumbnail: req.body?.thumbnail,
          category: req.body?.category,
          level: req.body?.level,
          language: req.body?.language,
          price,
        }
      );
      void recordAudit({
        action: "admin.course_created",
        actor: actorOf(req),
        target: { type: "Course", id: course._id },
        details: { title: course.title, owner: String(owner!._id), price: course.price },
      });
      res.status(201).json({ success: true, message: "Course created as a draft.", course: summarizeCourse(course.toObject()) });
    } catch (err: any) {
      sendServiceError(res, err);
    }
  },

  /** PATCH /api/admin/courses/:id  { title?, description?, shortDescription?, thumbnail?, category?, level?, language?, price? } */
  async updateCourse(req: Request, res: Response): Promise<void> {
    let ownerLabel: string | undefined;
    try {
      const loaded = await loadCourseAndOwner(req, res);
      if (!loaded) return;
      ownerLabel = ownerLabelOf(loaded.owner);
      const allowed = ["title", "description", "shortDescription", "thumbnail", "category", "level", "language", "price"] as const;
      const input: Record<string, any> = {};
      for (const key of allowed) if (req.body?.[key] !== undefined) input[key] = req.body[key];
      if (Object.keys(input).length === 0) {
        res.status(400).json({ success: false, message: "Nothing to update." });
        return;
      }
      if (input.title !== undefined && !String(input.title).trim()) {
        res.status(400).json({ success: false, message: "The title cannot be empty." });
        return;
      }
      if (input.description !== undefined && !String(input.description).trim()) {
        res.status(400).json({ success: false, message: "The description cannot be empty." });
        return;
      }
      if (input.level !== undefined && !LEVELS.includes(input.level)) {
        res.status(400).json({ success: false, message: `level must be one of: ${LEVELS.join(", ")}.` });
        return;
      }
      if (input.price !== undefined) {
        const price = Number(input.price);
        if (!Number.isFinite(price) || price < 0) {
          res.status(400).json({ success: false, message: "price must be a number of rupees, 0 or more." });
          return;
        }
        input.price = price;
      }
      for (const key of ["title", "description", "shortDescription", "thumbnail", "category", "language"]) {
        if (input[key] !== undefined) input[key] = String(input[key]);
      }

      const course = await updateCourse(String(loaded.course._id), loaded.ownerId, input, { actingAsAdmin: true });
      const changes: Record<string, unknown> = { fields: Object.keys(input) };
      if (input.price !== undefined && input.price !== loaded.course.price) {
        changes.price = { from: loaded.course.price, to: course.price };
      }
      void recordAudit({
        action: "admin.course_updated",
        actor: actorOf(req),
        target: { type: "Course", id: course._id },
        details: changes,
      });
      res.json({ success: true, message: "Course updated.", course: summarizeCourse(course.toObject()) });
    } catch (err: any) {
      sendServiceError(res, err, ownerLabel);
    }
  },

  /** PATCH /api/admin/courses/:id/status  { status: "published" | "draft" | "archived", reason, expectedStatus? } */
  async setStatus(req: Request, res: Response): Promise<void> {
    let ownerLabel: string | undefined;
    try {
      const loaded = await loadCourseAndOwner(req, res);
      if (!loaded) return;
      ownerLabel = ownerLabelOf(loaded.owner);
      const target = String(req.body?.status || "") as AdminCourseStatus;
      const reason = readReason(req);
      if (!(COURSE_STATUSES as readonly string[]).includes(target)) {
        res.status(400).json({ success: false, message: "status must be published, draft or archived." });
        return;
      }
      const previous = loaded.course.status as AdminCourseStatus;
      // The status the admin saw: refuse when someone changed it meanwhile (stale screen).
      if (typeof req.body?.expectedStatus === "string" && req.body.expectedStatus !== previous) {
        res.status(409).json({ success: false, message: `The course is now ${previous}; someone changed it meanwhile. Reload and check before changing it.` });
        return;
      }
      if (previous === target) {
        res.status(409).json({ success: false, message: `The course is already ${target}.` });
        return;
      }
      // Taking a live course off the marketplace needs a reason (kept in the audit log).
      if (previous === "published" && reason.length < 3) {
        res.status(400).json({ success: false, message: "Give a reason (at least 3 characters) for taking this course off the marketplace." });
        return;
      }
      if (reason.length > 1000) {
        res.status(400).json({ success: false, message: "The reason must be at most 1000 characters." });
        return;
      }
      const course = await togglePublishCourse(String(loaded.course._id), loaded.ownerId, target, { actingAsAdmin: true });
      // Owner decision: an admin takedown locks the course until an admin publishes it or lifts the
      // lock; an admin publishing it releases the lock.
      const actor = req.user as any;
      if (target === "published") {
        course.adminLock = null;
      } else {
        course.adminLock = { lockedAt: new Date(), lockedBy: actor?._id, reason: reason || course.adminLock?.reason || undefined };
      }
      await course.save();
      void recordAudit({
        action: "admin.course_status_changed",
        actor: actorOf(req),
        target: { type: "Course", id: course._id },
        details: { from: previous, to: target, reason: reason || undefined, locked: target !== "published" },
      });
      const message =
        target === "published"
          ? "Course published."
          : target === "archived"
            ? "Course archived and locked: hidden from the marketplace, and the teacher cannot publish it again. Enrolled learners keep access."
            : "Course unpublished and locked: back in draft, and the teacher cannot publish it again. Enrolled learners keep access.";
      res.json({ success: true, message, course: summarizeCourse(course.toObject()) });
    } catch (err: any) {
      sendServiceError(res, err, ownerLabel);
    }
  },

  /** DELETE /api/admin/courses/:id/lock: lets the teacher publish the course again (status unchanged). */
  async liftLock(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id);
      if (!isId(id)) {
        res.status(400).json({ success: false, message: "Invalid course id." });
        return;
      }
      const course = await Course.findById(id).select("adminLock status title").lean();
      if (!course) {
        res.status(404).json({ success: false, message: "Course not found." });
        return;
      }
      if (!(course as any).adminLock?.lockedAt) {
        res.status(409).json({ success: false, message: "This course is not locked." });
        return;
      }
      await Course.updateOne({ _id: course._id }, { $set: { adminLock: null } });
      void recordAudit({
        action: "admin.course_lock_lifted",
        actor: actorOf(req),
        target: { type: "Course", id: course._id },
        details: { status: course.status, previousReason: (course as any).adminLock?.reason || undefined },
      });
      res.json({ success: true, message: "Lock lifted: the teacher can publish this course again." });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Could not lift the lock." });
    }
  },

  /** PATCH /api/admin/courses/:id/owner  { providerId, reason, expectedOwnerId? }: hands the course to another teacher. */
  async reassignOwner(req: Request, res: Response): Promise<void> {
    try {
      const loaded = await loadCourseAndOwner(req, res);
      if (!loaded) return;
      const providerId = req.body?.providerId;
      const reason = readReason(req);
      if (!isId(providerId)) {
        res.status(400).json({ success: false, message: "Choose the new owner (providerId)." });
        return;
      }
      if (reason.length < 3 || reason.length > 1000) {
        res.status(400).json({ success: false, message: "Give a reason (3–1000 characters) for changing the owner." });
        return;
      }
      if (typeof req.body?.expectedOwnerId === "string" && req.body.expectedOwnerId !== loaded.ownerId) {
        res.status(409).json({ success: false, message: "The course owner changed meanwhile. Reload and check before changing it." });
        return;
      }
      if (providerId === loaded.ownerId) {
        res.status(409).json({ success: false, message: "This teacher already owns the course." });
        return;
      }
      const newOwner = await User.findById(providerId)
        .select("name displayName email adminRole status userType activeRole roles providerApprovalStatus")
        .lean();
      if (!isEligibleOwner(newOwner)) {
        res.status(400).json({ success: false, message: "The new owner must be an active teacher or course-provider account." });
        return;
      }
      // A live paid course may only belong to an approved provider (same rule as publishing).
      if (loaded.course.status === "published" && (loaded.course.price || 0) > 0 && newOwner!.providerApprovalStatus !== "approved") {
        res.status(409).json({
          success: false,
          code: "OWNER_NOT_APPROVED_PROVIDER",
          message: `${ownerLabelOf(newOwner)} is not an approved course provider, so they cannot own a published paid course. Approve them under Course Providers first.`,
        });
        return;
      }
      // Conditional on the current owner: two admins reassigning at once cannot both succeed.
      const updated = await Course.findOneAndUpdate(
        { _id: loaded.course._id, provider: loaded.course.provider },
        { $set: { provider: newOwner!._id, providerName: newOwner!.displayName || newOwner!.name || newOwner!.email.split("@")[0] } },
        { returnDocument: "after" }
      )
        .select("-sections")
        .populate("provider", "name displayName email providerApprovalStatus")
        .lean();
      if (!updated) {
        res.status(409).json({ success: false, message: "The course owner changed meanwhile. Reload and try again." });
        return;
      }
      void recordAudit({
        action: "admin.course_owner_changed",
        actor: actorOf(req),
        target: { type: "Course", id: updated._id },
        details: { from: loaded.ownerId, to: String(newOwner!._id), reason },
      });
      res.json({ success: true, message: `Course now owned by ${ownerLabelOf(newOwner)}.`, course: summarizeCourse(updated) });
    } catch (err: any) {
      sendServiceError(res, err);
    }
  },

  // ---------------- Curriculum (sections and lessons) ----------------

  async addSection(req: Request, res: Response): Promise<void> {
    await curriculumChange(req, res, "section_added", (courseId, ownerId) =>
      addCourseSection(courseId, ownerId, String(req.body?.title || ""), req.body?.description)
    );
  },

  async updateSection(req: Request, res: Response): Promise<void> {
    await curriculumChange(req, res, "section_updated", (courseId, ownerId) =>
      updateCourseSection(courseId, ownerId, String(req.params.sectionId), req.body?.title, req.body?.description)
    );
  },

  async deleteSection(req: Request, res: Response): Promise<void> {
    await curriculumChange(req, res, "section_deleted", (courseId, ownerId) =>
      deleteCourseSection(courseId, ownerId, String(req.params.sectionId))
    );
  },

  async addLesson(req: Request, res: Response): Promise<void> {
    await curriculumChange(req, res, "lesson_added", (courseId, ownerId) =>
      addCourseLesson(courseId, ownerId, String(req.params.sectionId), pickLessonInput(req.body) as any)
    );
  },

  async updateLesson(req: Request, res: Response): Promise<void> {
    await curriculumChange(req, res, "lesson_updated", (courseId, ownerId) =>
      updateCourseLesson(courseId, ownerId, String(req.params.sectionId), String(req.params.lessonId), pickLessonInput(req.body) as any)
    );
  },

  async deleteLesson(req: Request, res: Response): Promise<void> {
    await curriculumChange(req, res, "lesson_deleted", (courseId, ownerId) =>
      deleteCourseLesson(courseId, ownerId, String(req.params.sectionId), String(req.params.lessonId))
    );
  },
};

/** Only the lesson fields the teacher's course builder sends. */
function pickLessonInput(body: any) {
  const out: Record<string, unknown> = {};
  for (const key of ["title", "contentType", "durationMinutes", "videoUrl", "articleContent", "resourceFileUrl", "resourceFileName", "isPreviewFree"]) {
    if (body?.[key] !== undefined) out[key] = body[key];
  }
  return out;
}

async function curriculumChange(
  req: Request,
  res: Response,
  what: string,
  run: (courseId: string, ownerId: string) => Promise<any>
): Promise<void> {
  try {
    const loaded = await loadCourseAndOwner(req, res);
    if (!loaded) return;
    const course = await run(String(loaded.course._id), loaded.ownerId);
    void recordAudit({
      action: "admin.course_content_changed",
      actor: actorOf(req),
      target: { type: "Course", id: course._id },
      details: { change: what, sectionId: req.params.sectionId, lessonId: req.params.lessonId },
    });
    res.json({ success: true, message: "Curriculum updated.", totalLessons: course.totalLessons });
  } catch (err: any) {
    sendServiceError(res, err);
  }
}

export default adminCoursesController;
