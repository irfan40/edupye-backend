import { Request, Response } from "express";
import mongoose from "mongoose";
import AuditLog from "../models/AuditLog";
import PaymentSubmission from "../models/PaymentSubmission";
import PaymentSettings from "../models/PaymentSettings";
import User from "../models/User";
import Institution from "../models/Institution";
import LiveClassSession from "../models/LiveClassSession";
import { getPaymentQrImage, getPublicPaymentConfig, inspectEnvPaymentDetails } from "../services/manual_payment_service";
import { ADMIN_MODULES, hasModuleAccess, isAdmin, isSuperAdmin } from "../middlewares/admin_module_middleware";
import { zonedParts, zonedTimeToUtc } from "../utils/timezone";
import { countFeesNotRecorded } from "../services/programme_fee_service";

/**
 * Phase 8: reports and configuration for the admin app.
 *  - Audit-log reader (Admin + Super Admin; owner decision). Read-only.
 *  - Payment settings: read-only status of what students see. The environment stays the source of truth.
 *  - Dashboard overview: work-queue counts for the admin's own role and modules; money figures for
 *    Admin + Super Admin only (owner decision).
 */

const BUSINESS_TZ = "Asia/Kolkata";
const isId = (v: unknown): v is string => typeof v === "string" && mongoose.Types.ObjectId.isValid(v);
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const roleOf = (req: Request) => String((req.user as any)?.adminRole || (req.user as any)?.role || "");
const parseDay = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

// ---------------------------------------------------------------------------
// GET /api/admin/audit-logs?action&actor&targetType&targetId&outcome&from&to&page&limit
// ---------------------------------------------------------------------------
export const listAuditLogs = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Math.max(1, Number.parseInt(String(req.query.page || "1"), 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || "50"), 10) || 50));
    const filter: Record<string, any> = {};

    const action = String(req.query.action || "").trim().slice(0, 100);
    // Prefix match ("admin.payment" finds every payment action); exact=true matches one action name only.
    if (action) filter.action = req.query.exact === "true" ? action : { $regex: `^${escapeRegex(action)}` };
    const actor = String(req.query.actor || "").trim().slice(0, 100);
    if (actor) {
      if (isId(actor)) filter["actor.userId"] = new mongoose.Types.ObjectId(actor);
      else filter["actor.email"] = { $regex: escapeRegex(actor), $options: "i" };
    }
    if (req.query.actorKind) {
      const kind = String(req.query.actorKind);
      if (!["user", "admin", "system"].includes(kind)) {
        res.status(400).json({ success: false, message: "actorKind must be user, admin or system." });
        return;
      }
      filter["actor.kind"] = kind;
    }
    if (req.query.targetType) filter["target.type"] = String(req.query.targetType).slice(0, 60);
    if (req.query.targetId) filter["target.id"] = String(req.query.targetId).slice(0, 60);
    if (req.query.outcome) {
      const outcome = String(req.query.outcome);
      if (!["success", "failure"].includes(outcome)) {
        res.status(400).json({ success: false, message: "outcome must be success or failure." });
        return;
      }
      filter.outcome = outcome;
    }
    const from = parseDay(req.query.from);
    const to = parseDay(req.query.to);
    if ((req.query.from && !from) || (req.query.to && !to)) {
      res.status(400).json({ success: false, message: "Dates must be YYYY-MM-DD." });
      return;
    }
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = zonedTimeToUtc(+from.slice(0, 4), +from.slice(5, 7), +from.slice(8, 10), 0, 0, BUSINESS_TZ);
      if (to) filter.createdAt.$lt = new Date(zonedTimeToUtc(+to.slice(0, 4), +to.slice(5, 7), +to.slice(8, 10), 0, 0, BUSINESS_TZ).getTime() + 86400000);
    }

    const [items, total] = await Promise.all([
      AuditLog.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      AuditLog.countDocuments(filter),
    ]);
    res.json({
      success: true,
      data: {
        items: items.map((e: any) => ({
          _id: String(e._id),
          action: e.action,
          outcome: e.outcome || "success",
          actor: e.actor
            ? { userId: e.actor.userId ? String(e.actor.userId) : null, email: e.actor.email || "", role: e.actor.role || "", kind: e.actor.kind || "user" }
            : null,
          target: e.target ? { type: e.target.type || "", id: e.target.id || "" } : null,
          details: e.details || null,
          ip: e.ip || "",
          userAgent: e.userAgent || "",
          createdAt: e.createdAt,
        })),
        total,
        page,
        limit,
      },
    });
  } catch (error: any) {
    console.error("Audit log list failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load the audit log." });
  }
};

/** GET /api/admin/audit-logs/actions: the action names present, for the filter list. */
export const listAuditActions = async (_req: Request, res: Response): Promise<void> => {
  try {
    const actions = await AuditLog.aggregate([
      { $group: { _id: "$action", n: { $sum: 1 }, last: { $max: "$createdAt" } } },
      { $sort: { _id: 1 } },
      { $limit: 500 },
    ]);
    res.json({ success: true, data: actions.map((a: any) => ({ action: a._id, count: a.n, last: a.last })) });
  } catch (error: any) {
    console.error("Audit action list failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load the action list." });
  }
};

// ---------------------------------------------------------------------------
// GET /api/admin/payment-settings/status   (read-only; owner decision)
// GET /api/admin/payment-settings/qr
// ---------------------------------------------------------------------------
const maskAccount = (n?: string) => (n ? `${"•".repeat(Math.max(0, n.length - 4))}${n.slice(-4)}` : "");

export const getPaymentSettingsStatus = async (_req: Request, res: Response): Promise<void> => {
  try {
    const env = inspectEnvPaymentDetails();
    const envValid = env.present && env.problems.length === 0;
    const [publicConfig, db] = await Promise.all([
      getPublicPaymentConfig(),
      PaymentSettings.findOne({ key: "default" }).select("-qrImage.data").lean(),
    ]);
    const dbSettings: any = db;
    const dbComplete = Boolean(
      dbSettings && dbSettings.accountHolderName && dbSettings.bankName && dbSettings.accountNumber && dbSettings.ifsc && dbSettings.upiId
    );
    const source = envValid ? "environment" : publicConfig.configured ? "database" : "none";

    const warnings: string[] = [];
    if (env.present && !envValid) {
      warnings.push(
        `The environment payment details are incomplete or invalid (${env.problems.join(", ")}), so they are ignored.` +
          (source === "database" ? " Students see the database fallback instead." : " Students cannot pay until this is fixed.")
      );
    }
    if (source === "none") warnings.push("Payments are switched off: students see “payment details are not configured”.");
    if (publicConfig.configured && !publicConfig.hasQrImage) warnings.push("No QR image is available; students see the bank and UPI details only.");
    if (envValid && dbSettings) warnings.push("Database payment settings also exist; they are ignored while the environment details are valid.");

    res.json({
      success: true,
      data: {
        source,
        studentsCanPay: publicConfig.configured,
        live: publicConfig.configured
          ? {
              accountHolderName: publicConfig.accountHolderName,
              bankName: publicConfig.bankName,
              accountNumberMasked: maskAccount(publicConfig.accountNumber),
              ifsc: publicConfig.ifsc,
              upiId: publicConfig.upiId,
              instructions: publicConfig.instructions || "",
              hasQrImage: Boolean(publicConfig.hasQrImage),
              currency: publicConfig.currency,
            }
          : null,
        environment: { present: env.present, valid: envValid, problems: env.problems },
        database: dbSettings
          ? { exists: true, isActive: Boolean(dbSettings.isActive), complete: dbComplete, updatedAt: dbSettings.updatedAt || null }
          : { exists: false, isActive: false, complete: false, updatedAt: null },
        warnings,
        howToChange:
          "Payment details are set in the server environment (PAYMENT_ACCOUNT_HOLDER, PAYMENT_BANK_NAME, PAYMENT_ACCOUNT_NUMBER, PAYMENT_IFSC, PAYMENT_UPI_ID, PAYMENT_INSTRUCTIONS, PAYMENT_QR_IMAGE_PATH) and take effect after a restart.",
      },
    });
  } catch (error: any) {
    console.error("Payment settings status failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load the payment settings." });
  }
};

export const getPaymentSettingsQr = async (_req: Request, res: Response): Promise<void> => {
  try {
    const qr = await getPaymentQrImage();
    if (!qr) {
      res.status(404).json({ success: false, message: "No QR image is configured." });
      return;
    }
    res.set({
      "Content-Type": qr.mimeType,
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    res.status(200).end(qr.data);
  } catch (error: any) {
    console.error("Payment QR failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load the QR image." });
  }
};

// ---------------------------------------------------------------------------
// GET /api/admin/dashboard/overview
// ---------------------------------------------------------------------------
async function revenueBetween(from: Date, to: Date) {
  const rows = await PaymentSubmission.aggregate([
    { $match: { status: "APPROVED" } },
    // Counted when EduPye verified it; approvals made directly in the database before Phase 6 have no reviewedAt.
    { $addFields: { verifiedAt: { $ifNull: ["$reviewedAt", "$updatedAt"] } } },
    { $match: { verifiedAt: { $gte: from, $lt: to } } },
    { $group: { _id: null, amount: { $sum: "$amount" }, count: { $sum: 1 } } },
  ]);
  // Course fees only (owner decision, 2026-12-14: one-to-one tuition payments were removed).
  const amount = Math.round((rows[0]?.amount || 0) * 100) / 100;
  const count = rows[0]?.count || 0;
  return { total: amount, count, course: { amount, count } };
}

export const getDashboardOverview = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = req.user as any;
    const role = roleOf(req);
    const adminOrSuper = isAdmin(role) || isSuperAdmin(role);
    const academy = hasModuleAccess(user, ADMIN_MODULES.EDUPYE_ACADEMY);
    const institutions = adminOrSuper && hasModuleAccess(user, ADMIN_MODULES.INSTITUTIONS);
    const now = new Date();

    const queues: Record<string, number> = {};
    const tasks: Array<Promise<void>> = [];
    const count = (key: string, p: Promise<number>) => tasks.push(p.then((n) => void (queues[key] = n)));

    if (academy) {
      count("paymentsToVerify", PaymentSubmission.countDocuments({ status: "PENDING_VERIFICATION" }));
      count("paymentsAccessNotGranted", PaymentSubmission.countDocuments({ status: "APPROVED", processedAt: { $exists: false } }));
      count("providersToReview", User.countDocuments({ providerApprovalStatus: "pending" } as any));
      // D-4: students in paid batches with no fee recorded (fees are Admin and Super Admin work)
      if (adminOrSuper) count("feesNotRecorded", countFeesNotRecorded());
      count(
        "liveRoomsLeftOpen",
        LiveClassSession.countDocuments({
          status: "live",
          $or: [
            { scheduledEndTime: { $lt: new Date(now.getTime() - 3600000) } },
            { startedAt: { $lt: new Date(now.getTime() - 6 * 3600000) } },
          ],
        } as any)
      );
    }
    if (institutions) count("institutionsToApprove", Institution.countDocuments({ status: "pending" }));

    let revenue: any = null;
    if (adminOrSuper) {
      const p = zonedParts(now, BUSINESS_TZ);
      const monthStart = zonedTimeToUtc(p.year, p.month, 1, 0, 0, BUSINESS_TZ);
      const last30 = new Date(now.getTime() - 30 * 86400000);
      tasks.push(
        Promise.all([revenueBetween(monthStart, now), revenueBetween(last30, now)]).then(([thisMonth, last30Days]) => {
          revenue = {
            currency: "INR",
            timeZone: BUSINESS_TZ,
            thisMonth: { from: monthStart, ...thisMonth },
            last30Days: { from: last30, ...last30Days },
            basis: "Bank/UPI payments verified by EduPye (approved), by verification date. Amounts are course fees learners paid; course fees go fully to EduPye.",
          };
        })
      );
    }
    await Promise.all(tasks);

    res.json({ success: true, data: { generatedAt: now, queues, revenue } });
  } catch (error: any) {
    console.error("Dashboard overview failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load the dashboard overview." });
  }
};

export default { listAuditLogs, listAuditActions, getPaymentSettingsStatus, getPaymentSettingsQr, getDashboardOverview };
