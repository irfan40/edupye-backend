import { Request, Response } from "express";
import mongoose from "mongoose";
import PaymentSubmission, { PAYMENT_STATUSES } from "../models/PaymentSubmission";
import Enrollment from "../models/Enrollment";
import User from "../models/User";
import { reconcileApprovedPayments } from "../services/manual_payment_service";
import { sendMail } from "../services/mail_service";
import { recordAudit } from "../services/audit_service";

/**
 * Phase 6: manual bank / UPI payment review for the admin app.
 *  - Payment queue with filters and per-status counts.
 *  - Submission detail with warnings (amount changed since, reused screenshot, learner already has access).
 *  - Screenshot streamed to signed-in admins only, never cached, never as a public URL.
 *  - Approve / reject: only from PENDING_VERIFICATION, in one conditional update, with reviewedBy/At and audit.
 *    Access is then granted by the existing reconciler (the same code path the background job uses).
 *  - The learner is e-mailed the decision.
 *  - Course payments only: the one-to-one tuition payments and their payment terms were removed
 *    (owner decision, 2026-12-14: programmes only; programme fees are recorded in the Academy).
 * D-6: every admin role with the EduPye Academy module may review payments.
 */

const MAX_REASON = 1000;
const MAX_LIST = 100;

const isId = (v: unknown): v is string => typeof v === "string" && mongoose.Types.ObjectId.isValid(v);
const personName = (u: any) => (u ? u.displayName || u.name || u.fullName || u.email || "" : "");
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const actorOf = (req: Request) => {
  const a = req.user as any;
  return { userId: a?._id, email: a?.email, kind: "admin" as const };
};
const money = (n: number) => Math.round(Number(n) * 100) / 100;

async function reviewerNames(ids: string[]) {
  const valid = [...new Set(ids.filter(isId))];
  if (!valid.length) return new Map<string, string>();
  const users = await User.find({ _id: { $in: valid } }).select("name displayName email username").lean();
  return new Map(users.map((u: any) => [String(u._id), personName(u) || u.username || ""]));
}

function summarize(sub: any, reviewers: Map<string, string>) {
  const learner = sub.learner && typeof sub.learner === "object" && sub.learner._id ? sub.learner : null;
  const course = sub.course && typeof sub.course === "object" && sub.course._id ? sub.course : null;
  return {
    _id: String(sub._id),
    purpose: sub.purpose,
    status: sub.status,
    amount: sub.amount,
    currency: sub.currency,
    reference: sub.reference,
    utr: sub.utr,
    paymentDate: sub.paymentDate,
    submittedAt: sub.submittedAt,
    learner: learner
      ? { _id: String(learner._id), name: personName(learner), email: learner.email || "" }
      : { _id: sub.learner ? String(sub.learner) : "", name: "", email: "" },
    item: course
      ? { kind: "course", _id: String(course._id), title: course.title || "Course" }
      : { kind: sub.purpose, _id: String(sub.course || ""), title: "(no longer exists)" },
    rejectionReason: sub.status === "REJECTED" ? sub.rejectionReason || "" : "",
    reviewedAt: sub.reviewedAt || null,
    reviewedBy: sub.reviewedBy ? { _id: sub.reviewedBy, name: reviewers.get(sub.reviewedBy) || "" } : null,
    accessGranted: Boolean(sub.processedAt),
    processingError: sub.processingError || "",
    screenshot: sub.screenshot ? { mimeType: sub.screenshot.mimeType, size: sub.screenshot.size } : null,
  };
}

const POPULATE = [
  { path: "learner", select: "name displayName email" },
  { path: "course", select: "title price provider" },
];

// ---------------------------------------------------------------------------
// GET /tuition/payments
// ---------------------------------------------------------------------------
export const listPayments = async (req: Request, res: Response): Promise<void> => {
  try {
    const status = String(req.query.status || "PENDING_VERIFICATION");
    const purpose = String(req.query.purpose || "");
    const q = String(req.query.q || "").trim().slice(0, 100);
    const page = Math.max(1, Number.parseInt(String(req.query.page || "1"), 10) || 1);
    const limit = Math.min(MAX_LIST, Math.max(1, Number.parseInt(String(req.query.limit || "25"), 10) || 25));

    const filter: Record<string, any> = {};
    if (status !== "all") {
      if (!(PAYMENT_STATUSES as string[]).includes(status)) {
        res.status(400).json({ success: false, message: "Unknown status filter." });
        return;
      }
      filter.status = status;
    }
    if (purpose) {
      if (purpose !== "course") {
        res.status(400).json({ success: false, message: "Unknown purpose filter." });
        return;
      }
      filter.purpose = purpose;
    }
    if (req.query.stuck === "true") {
      filter.status = "APPROVED";
      filter.processedAt = { $exists: false };
    }
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      const learners = await User.find({ $or: [{ name: rx }, { displayName: rx }, { email: rx }] })
        .select("_id")
        .limit(500)
        .lean();
      filter.$or = [{ utr: rx }, { reference: rx }, { learner: { $in: learners.map((u) => u._id) } }];
    }

    const [items, total, counts, stuck] = await Promise.all([
      PaymentSubmission.find(filter)
        .select("-screenshot.data")
        // Oldest pending first, so the queue is worked in order; history newest first.
        .sort(filter.status === "PENDING_VERIFICATION" ? { submittedAt: 1 } : { submittedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate(POPULATE)
        .lean(),
      PaymentSubmission.countDocuments(filter),
      PaymentSubmission.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
      PaymentSubmission.countDocuments({ status: "APPROVED", processedAt: { $exists: false } }),
    ]);
    const reviewers = await reviewerNames(items.map((s: any) => s.reviewedBy));
    const byStatus: Record<string, number> = { PENDING_VERIFICATION: 0, APPROVED: 0, REJECTED: 0 };
    for (const c of counts) byStatus[c._id] = c.n;

    res.json({
      success: true,
      data: {
        items: items.map((s) => summarize(s, reviewers)),
        total,
        page,
        limit,
        counts: { ...byStatus, approvedNotGranted: stuck },
      },
    });
  } catch (error: any) {
    console.error("Admin payment list failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load payments." });
  }
};

// ---------------------------------------------------------------------------
// GET /tuition/payments/:id
// ---------------------------------------------------------------------------
export const getPayment = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!isId(id)) {
      res.status(400).json({ success: false, message: "Invalid payment ID." });
      return;
    }
    const sub: any = await PaymentSubmission.findById(id).select("-screenshot.data").populate(POPULATE).lean();
    if (!sub) {
      res.status(404).json({ success: false, message: "Payment not found." });
      return;
    }
    const learnerId = sub.learner?._id || sub.learner;

    const warnings: string[] = [];
    let currentAmount: number | null = null;
    let alreadyHasAccess = false;
    if (!sub.course?._id) warnings.push("The course no longer exists.");
    else {
      currentAmount = Number(sub.course.price) || 0;
      const enrolment: any = await Enrollment.findOne({ learner: learnerId, course: sub.course._id }).select("paymentStatus").lean();
      alreadyHasAccess = enrolment?.paymentStatus === "paid";
    }
    if (currentAmount !== null && money(currentAmount) !== money(sub.amount)) {
      warnings.push(`The price is now ₹${money(currentAmount)}; this payment was quoted ₹${money(sub.amount)}.`);
    }
    if (alreadyHasAccess && sub.status === "PENDING_VERIFICATION") {
      warnings.push("The learner already has paid access to this item.");
    }

    const [sameScreenshot, history] = await Promise.all([
      sub.screenshot?.sha256
        ? PaymentSubmission.find({ "screenshot.sha256": sub.screenshot.sha256, _id: { $ne: sub._id } })
            .select("_id status utr learner submittedAt")
            .limit(10)
            .lean()
        : Promise.resolve([]),
      PaymentSubmission.find({ learner: learnerId, _id: { $ne: sub._id } })
        .select("-screenshot.data")
        .sort({ submittedAt: -1 })
        .limit(10)
        .populate(POPULATE)
        .lean(),
    ]);
    if (sameScreenshot.length) {
      warnings.push(`The same screenshot was uploaded with ${sameScreenshot.length} other payment(s).`);
    }

    const reviewers = await reviewerNames([sub.reviewedBy, ...history.map((h: any) => h.reviewedBy)]);
    res.json({
      success: true,
      data: {
        ...summarize(sub, reviewers),
        currentAmount,
        alreadyHasAccess,
        warnings,
        sameScreenshot: sameScreenshot.map((s: any) => ({
          _id: String(s._id),
          status: s.status,
          utr: s.utr,
          sameLearner: String(s.learner) === String(learnerId),
          submittedAt: s.submittedAt,
        })),
        history: history.map((h) => summarize(h, reviewers)),
      },
    });
  } catch (error: any) {
    console.error("Admin payment detail failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load the payment." });
  }
};

// ---------------------------------------------------------------------------
// GET /tuition/payments/:id/screenshot
// ---------------------------------------------------------------------------
export const getPaymentScreenshot = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!isId(id)) {
      res.status(400).json({ success: false, message: "Invalid payment ID." });
      return;
    }
    const sub: any = await PaymentSubmission.findById(id).select("screenshot").lean();
    if (!sub?.screenshot?.data) {
      res.status(404).json({ success: false, message: "Screenshot not found." });
      return;
    }
    const raw: any = sub.screenshot.data;
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer ?? raw);
    const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[sub.screenshot.mimeType as string] || "bin";

    void recordAudit({
      action: "admin.payment_screenshot_viewed",
      actor: actorOf(req),
      target: { type: "PaymentSubmission", id },
    });
    res.set({
      "Content-Type": sub.screenshot.mimeType,
      "Content-Length": String(data.length),
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": `inline; filename="payment-${id}.${ext}"`,
    });
    res.status(200).end(data);
  } catch (error: any) {
    console.error("Admin payment screenshot failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load the screenshot." });
  }
};

// ---------------------------------------------------------------------------
// Learner e-mail
// ---------------------------------------------------------------------------
function decisionEmail(name: string, itemTitle: string, approved: boolean, amount: number, reason: string, accessGranted: boolean) {
  const greeting = name ? `Hello ${name},` : "Hello,";
  const lines = approved
    ? [
        `We have verified your payment of ₹${money(amount)} for "${itemTitle}".`,
        accessGranted
          ? "Your access is now active. Sign in to EduPye to continue."
          : "Your access is being activated. If you cannot see it within a few minutes, please contact EduPye support.",
      ]
    : [
        `We could not verify your payment of ₹${money(amount)} for "${itemTitle}".`,
        `Reason: ${reason}`,
        "You can submit the payment details again from the same page in EduPye. If money left your account, please keep the transaction reference and contact EduPye support.",
      ];
  const text = [greeting, "", ...lines, "", "EduPye"].join("\n");
  const html = `<p>${escapeHtml(greeting)}</p>\n${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("\n")}\n<p>EduPye</p>`;
  return {
    subject: approved ? "Your EduPye payment is verified" : "We could not verify your EduPye payment",
    text,
    html,
  };
}

// ---------------------------------------------------------------------------
// POST /tuition/payments/:id/review   { decision: "approve" | "reject", reason? }
// ---------------------------------------------------------------------------
export const reviewPayment = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!isId(id)) {
      res.status(400).json({ success: false, message: "Invalid payment ID." });
      return;
    }
    const decision = String(req.body?.decision || "");
    if (!["approve", "reject"].includes(decision)) {
      res.status(400).json({ success: false, message: "decision must be approve or reject." });
      return;
    }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (decision === "reject" && (reason.length < 3 || reason.length > MAX_REASON)) {
      res.status(400).json({ success: false, message: "Give the learner a reason (3–1000 characters)." });
      return;
    }
    if (reason.length > MAX_REASON) {
      res.status(400).json({ success: false, message: "The note must be 1000 characters or fewer." });
      return;
    }

    const actor = actorOf(req);
    const now = new Date();
    const set: Record<string, unknown> = {
      status: decision === "approve" ? "APPROVED" : "REJECTED",
      reviewedAt: now,
      reviewedBy: String(actor.userId || ""),
    };
    if (decision === "reject") set.rejectionReason = reason;

    // Only a submission still awaiting verification can be decided: a second reviewer gets 409.
    const updated: any = await PaymentSubmission.findOneAndUpdate(
      { _id: id, status: "PENDING_VERIFICATION" },
      { $set: set },
      { returnDocument: "after", projection: { "screenshot.data": 0 } }
    ).lean();
    if (!updated) {
      const current: any = await PaymentSubmission.findById(id).select("status").lean();
      if (!current) {
        res.status(404).json({ success: false, message: "Payment not found." });
        return;
      }
      res.status(409).json({
        success: false,
        code: "ALREADY_REVIEWED",
        message: `This payment has already been ${String(current.status).toLowerCase()}. Refresh to see the latest state.`,
      });
      return;
    }

    void recordAudit({
      action: decision === "approve" ? "admin.payment_approved" : "admin.payment_rejected",
      actor,
      target: { type: "PaymentSubmission", id },
      details: {
        purpose: updated.purpose,
        amount: updated.amount,
        learner: String(updated.learner),
        course: updated.course ? String(updated.course) : undefined,
        reason: reason || undefined,
      },
    });

    // Grant access now through the same reconciler the background job uses (idempotent).
    if (decision === "approve") {
      try {
        await reconcileApprovedPayments({ learnerId: String(updated.learner) });
      } catch (err: any) {
        console.error(`Granting access for payment ${id} failed:`, err?.message);
      }
    }

    const fresh: any = await PaymentSubmission.findById(id).select("-screenshot.data").populate(POPULATE).lean();
    const reviewers = await reviewerNames([fresh.reviewedBy]);
    const result = summarize(fresh, reviewers);

    // Tell the learner. A mail failure never undoes the decision; it is reported back to the admin.
    let learnerNotified = false;
    const learner: any = fresh.learner;
    if (learner?.email) {
      try {
        await sendMail({
          to: learner.email,
          ...decisionEmail(learner.displayName || learner.name || "", result.item.title, decision === "approve", fresh.amount, reason, result.accessGranted),
        });
        learnerNotified = true;
      } catch (err: any) {
        console.error(`Payment decision e-mail for ${id} was not sent:`, err?.name || "error");
      }
    }

    res.json({
      success: true,
      message:
        decision === "reject"
          ? "Payment rejected."
          : result.accessGranted
            ? "Payment approved and access granted."
            : "Payment approved, but access could not be granted yet. See the error and retry.",
      data: { ...result, learnerNotified },
    });
  } catch (error: any) {
    console.error("Admin payment review failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not save the decision." });
  }
};

// ---------------------------------------------------------------------------
// POST /tuition/payments/:id/grant   retry granting access for an approved payment
// ---------------------------------------------------------------------------
export const retryGrant = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!isId(id)) {
      res.status(400).json({ success: false, message: "Invalid payment ID." });
      return;
    }
    const sub: any = await PaymentSubmission.findById(id).select("status processedAt learner").lean();
    if (!sub) {
      res.status(404).json({ success: false, message: "Payment not found." });
      return;
    }
    if (sub.status !== "APPROVED" || sub.processedAt) {
      res.status(409).json({ success: false, message: "Only an approved payment whose access is not yet granted can be retried." });
      return;
    }
    await reconcileApprovedPayments({ learnerId: String(sub.learner) });
    const fresh: any = await PaymentSubmission.findById(id).select("-screenshot.data").populate(POPULATE).lean();
    const result = summarize(fresh, await reviewerNames([fresh.reviewedBy]));
    void recordAudit({
      action: "admin.payment_grant_retried",
      actor: actorOf(req),
      target: { type: "PaymentSubmission", id },
      outcome: result.accessGranted ? "success" : "failure",
      details: { error: result.processingError ? result.processingError.slice(0, 200) : undefined },
    });
    res.json({
      success: true,
      message: result.accessGranted ? "Access granted." : "Access could not be granted yet.",
      data: result,
    });
  } catch (error: any) {
    console.error("Admin payment retry failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not retry." });
  }
};

export default { listPayments, getPayment, getPaymentScreenshot, reviewPayment, retryGrant };
