import { Request, Response } from "express";
import mongoose from "mongoose";
import User from "../models/User";
import Course from "../models/Course";
import Enrollment from "../models/Enrollment";
import PaymentSubmission from "../models/PaymentSubmission";
import TuitionProgram from "../models/TuitionProgram";
import TuitionRequest from "../models/TuitionRequest";
import TuitionEnrollment from "../models/TuitionEnrollment";
import TuitionProviderProfile from "../models/TuitionProviderProfile";
import AcademyFeePayment from "../models/AcademyFeePayment";
import { recordAudit } from "../services/audit_service";
import { escapeRegex } from "../utils/regex";

/**
 * Phase 3: read-only account overview (student and teacher detail views) and the
 * course-provider approval queue (D5 gate: only approved providers publish paid courses).
 */

const PROVIDER_STATUSES = ["pending", "approved", "rejected"] as const;
type ProviderDecision = "approved" | "rejected";

const MAX_LIST = 200;

const safeUser = (u: any) => ({
  id: String(u._id),
  name: u.displayName || u.name || u.fullName || "",
  email: u.email,
  phone: u.phone || null,
  username: u.username || null,
  roles: u.roles || [],
  activeRole: u.activeRole || u.userType || null,
  status: u.status || "Active",
  studentCode: u.studentCode || null,
  teacherCode: u.teacherCode || null,
  tuitionApprovalStatus: u.tuitionApprovalStatus || "none",
  providerApprovalStatus: u.providerApprovalStatus || "none",
  providerReviewedAt: u.providerReviewedAt || null,
  providerReviewNote: u.providerReviewNote || null,
  archivedAt: u.archivedAt || null,
  createdAt: u.createdAt,
  lastLogin: u.lastLogin || null,
});

const adminAccountProtected = (u: any) => Boolean(u?.adminRole);

export const adminAccountsController = {
  /**
   * GET /api/admin/tuition/users/:id/overview
   * Everything an operator needs about one student or teacher, read-only.
   * Payment screenshots and password data are never included.
   */
  async getAccountOverview(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id);
      if (!mongoose.Types.ObjectId.isValid(id)) {
        res.status(400).json({ success: false, message: "Invalid user id." });
        return;
      }
      const user = await User.findById(id).lean();
      if (!user || adminAccountProtected(user)) {
        res.status(404).json({ success: false, message: "Student or teacher not found." });
        return;
      }
      const userId = user._id;

      const [
        programsAsStudent,
        programsAsTeacher,
        tuitionRequests,
        tuitionEnrollments,
        courseEnrollments,
        payments,
        feePayments,
        coursesOwned,
        providerProfile,
      ] = await Promise.all([
        TuitionProgram.find({ enrolledStudentIds: userId }).select("title code subject grade status").lean(),
        TuitionProgram.find({ teacherIds: userId }).select("title code subject grade status").lean(),
        TuitionRequest.find({ $or: [{ studentId: userId }, { teacherId: userId }] })
          .sort({ createdAt: -1 })
          .limit(MAX_LIST)
          .select("subject classLevel classFormat teachingMode status createdAt studentId teacherId")
          .lean(),
        TuitionEnrollment.find({ $or: [{ studentId: userId }, { teacherId: userId }] })
          .sort({ createdAt: -1 })
          .limit(MAX_LIST)
          .select("subject classLevel status hoursPurchased hoursRemaining hoursCompleted feePaid currency enrolledAt")
          .lean(),
        Enrollment.find({ learner: userId })
          .sort({ enrolledAt: -1 })
          .limit(MAX_LIST)
          .populate("course", "title price currency status")
          .select("course status paymentStatus progressPercentage enrolledAt completedAt")
          .lean(),
        PaymentSubmission.find({ learner: userId })
          .sort({ submittedAt: -1 })
          .limit(MAX_LIST)
          .populate("course", "title")
          .select("-screenshot")
          .lean(),
        AcademyFeePayment.find({ studentId: userId })
          .sort({ paidAt: -1 })
          .limit(MAX_LIST)
          .select("receiptNo monthOrTerm amountDue amountPaid balance paymentMode status paidAt session")
          .lean(),
        Course.find({ provider: userId })
          .sort({ createdAt: -1 })
          .limit(MAX_LIST)
          .select("title status price currency createdAt")
          .lean(),
        TuitionProviderProfile.findOne({ userId }).select("verificationStatus verificationNotes subjects").lean(),
      ]);

      res.json({
        success: true,
        user: safeUser(user),
        student: {
          programs: programsAsStudent,
          tuitionRequests: tuitionRequests.filter((r: any) => String(r.studentId) === String(userId)),
          tuitionEnrollments,
          courseEnrollments: courseEnrollments.map((e: any) => ({
            id: String(e._id),
            course: e.course ? { id: String(e.course._id), title: e.course.title, price: e.course.price, currency: e.course.currency } : null,
            status: e.status,
            paymentStatus: e.paymentStatus,
            progressPercentage: e.progressPercentage || 0,
            enrolledAt: e.enrolledAt,
            completedAt: e.completedAt || null,
          })),
          payments: payments.map((p: any) => ({
            id: String(p._id),
            purpose: p.purpose,
            course: p.course ? { id: String(p.course._id), title: p.course.title } : null,
            amount: p.amount,
            currency: p.currency,
            utr: p.utr,
            status: p.status,
            rejectionReason: p.rejectionReason || null,
            submittedAt: p.submittedAt,
            reviewedAt: p.reviewedAt || null,
          })),
          academyFeePayments: feePayments,
        },
        teacher: {
          programs: programsAsTeacher,
          tuitionRequests: tuitionRequests.filter((r: any) => r.teacherId && String(r.teacherId) === String(userId)),
          verification: providerProfile ? { status: providerProfile.verificationStatus, notes: providerProfile.verificationNotes || null } : null,
          courses: coursesOwned.map((c: any) => ({ id: String(c._id), title: c.title, status: c.status, price: c.price || 0, currency: c.currency, createdAt: c.createdAt })),
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Could not load the account overview." });
    }
  },

  /**
   * GET /api/admin/providers?status=pending|approved|rejected|all&search=&page=&limit=
   * Course providers and their approval state. Defaults to the pending queue.
   */
  async listProviders(req: Request, res: Response): Promise<void> {
    try {
      const status = String(req.query.status || "pending");
      const search = String(req.query.search || "").trim();
      const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "25"), 10) || 25));

      if (status !== "all" && !(PROVIDER_STATUSES as readonly string[]).includes(status)) {
        res.status(400).json({ success: false, message: "status must be pending, approved, rejected or all." });
        return;
      }

      const filter: Record<string, any> = {
        adminRole: null,
        $or: [{ roles: "provider" }, { activeRole: "provider" }, { providerApprovalStatus: { $in: [...PROVIDER_STATUSES] } }],
      };
      if (status !== "all") filter.providerApprovalStatus = status;
      if (search) {
        const re = new RegExp(escapeRegex(search), "i");
        filter.$and = [{ $or: [{ name: re }, { displayName: re }, { email: re }] }];
      }

      const [total, users, counts] = await Promise.all([
        User.countDocuments(filter),
        User.find(filter)
          .sort({ updatedAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .select("name displayName fullName email phone roles activeRole status providerApprovalStatus providerReviewedAt providerReviewNote createdAt")
          .lean(),
        User.aggregate([
          {
            $match: {
              adminRole: null,
              $or: [{ roles: "provider" }, { activeRole: "provider" }, { providerApprovalStatus: { $in: [...PROVIDER_STATUSES] } }],
            },
          },
          { $group: { _id: "$providerApprovalStatus", count: { $sum: 1 } } },
        ]),
      ]);

      const courseStats = await Course.aggregate([
        { $match: { provider: { $in: users.map((u: any) => u._id) } } },
        {
          $group: {
            _id: "$provider",
            total: { $sum: 1 },
            paid: { $sum: { $cond: [{ $gt: ["$price", 0] }, 1, 0] } },
            published: { $sum: { $cond: [{ $eq: ["$status", "published"] }, 1, 0] } },
          },
        },
      ]);
      const statsByProvider = new Map(courseStats.map((s: any) => [String(s._id), s]));

      res.json({
        success: true,
        total,
        page,
        limit,
        counts: Object.fromEntries(counts.map((c: any) => [c._id || "none", c.count])),
        providers: users.map((u: any) => {
          const s: any = statsByProvider.get(String(u._id));
          return {
            ...safeUser(u),
            courses: { total: s?.total || 0, paid: s?.paid || 0, published: s?.published || 0 },
          };
        }),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Could not load providers." });
    }
  },

  /**
   * PATCH /api/admin/providers/:id/approval   { decision: "approved" | "rejected", reason?, expectedStatus? }
   * expectedStatus is the status the admin saw; when it no longer matches, the decision is refused
   * (409) so an admin on a stale screen cannot silently override a colleague.
   * Approves or rejects a course provider. A reason is required to reject. Courses that are
   * already published are not changed; the decision only governs future paid publishing.
   */
  async reviewProvider(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id);
      const decision = String(req.body?.decision || "") as ProviderDecision;
      const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";

      if (!mongoose.Types.ObjectId.isValid(id)) {
        res.status(400).json({ success: false, message: "Invalid user id." });
        return;
      }
      if (decision !== "approved" && decision !== "rejected") {
        res.status(400).json({ success: false, message: "decision must be 'approved' or 'rejected'." });
        return;
      }
      if (decision === "rejected" && reason.length < 3) {
        res.status(400).json({ success: false, message: "Give a reason (at least 3 characters) when rejecting a provider." });
        return;
      }
      if (reason.length > 1000) {
        res.status(400).json({ success: false, message: "The reason must be at most 1000 characters." });
        return;
      }

      const user = await User.findById(id).select("adminRole roles activeRole providerApprovalStatus status").lean();
      const isProvider =
        user &&
        !user.adminRole &&
        ((user.roles || []).includes("provider") || user.activeRole === "provider" || (PROVIDER_STATUSES as readonly string[]).includes(String(user.providerApprovalStatus)));
      if (!isProvider) {
        res.status(404).json({ success: false, message: "Course provider not found." });
        return;
      }
      const previous = user!.providerApprovalStatus || "none";
      const expected = typeof req.body?.expectedStatus === "string" ? req.body.expectedStatus : null;
      if (expected !== null && expected !== previous) {
        res.status(409).json({ success: false, message: `This provider is now ${previous}; someone else decided meanwhile. Reload and check before deciding.` });
        return;
      }
      if (previous === decision) {
        res.status(409).json({ success: false, message: `This provider is already ${decision}.` });
        return;
      }

      const actor = req.user as any;
      // Conditional update: two admins deciding at the same time cannot both succeed.
      const updated = await User.findOneAndUpdate(
        { _id: id, providerApprovalStatus: previous === "none" ? { $in: [null, "none"] } : previous },
        {
          $set: {
            providerApprovalStatus: decision,
            providerReviewedAt: new Date(),
            providerReviewedBy: actor?._id || null,
            providerReviewNote: reason || null,
          },
        },
        { returnDocument: "after" }
      ).lean();
      if (!updated) {
        res.status(409).json({ success: false, message: "The provider's status changed meanwhile. Reload and try again." });
        return;
      }

      void recordAudit({
        action: `admin.provider_${decision}`,
        actor: { userId: actor?._id, email: actor?.email, kind: "admin" },
        target: { type: "User", id: updated._id },
        details: { previous, decision, reason: reason || undefined },
      });

      res.json({
        success: true,
        message: decision === "approved" ? "Provider approved: they can now publish paid courses." : "Provider rejected.",
        provider: safeUser(updated),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: err.message || "Could not update the provider." });
    }
  },
};

export default adminAccountsController;
