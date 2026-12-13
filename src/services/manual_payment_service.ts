/**
 * Manual bank / UPI payment workflow.
 *
 * Students submit proof of payment (screenshot + UTR + date). The separate admin
 * application verifies it by setting PaymentSubmission.status to APPROVED or REJECTED
 * directly in MongoDB. This service never trusts client amounts or statuses, and grants
 * access only for APPROVED submissions (reconciler + lazy check on access).
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { recordAudit } from "./audit_service";
import mongoose from "mongoose";
import PaymentSubmission, { IPaymentSubmission, PaymentPurpose } from "../models/PaymentSubmission";
import PaymentSettings from "../models/PaymentSettings";
import Course from "../models/Course";
import Enrollment from "../models/Enrollment";
import FinancialLedger from "../models/FinancialLedger";
import TuitionRequest from "../models/TuitionRequest";
import CoursePaymentPlan from "../models/CoursePaymentPlan";
import { calculateRevenueShare } from "./payment_service";
import { activateRegular1to1Enrollment } from "./tuition_centralized_service";

export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
export const MAX_QR_BYTES = 1 * 1024 * 1024;
const MAX_PAYMENT_AGE_DAYS = 30;
const MAX_SUBMISSIONS_PER_HOUR = 10;
const CURRENCY = "INR";

export class ManualPaymentError extends Error {
  constructor(message: string, public statusCode = 400, public code = "PAYMENT_VALIDATION_ERROR") {
    super(message);
    this.name = "ManualPaymentError";
  }
}

// ---------------------------------------------------------------------------
// Image validation by content (magic numbers), never by extension alone
// ---------------------------------------------------------------------------
export type SupportedImageType = "image/png" | "image/jpeg" | "image/webp";

export function detectImageType(buffer: Buffer): SupportedImageType | null {
  if (!buffer || buffer.length < 12) return null;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Payment details (bank / UPI) shown to students
// ---------------------------------------------------------------------------
export interface PublicPaymentConfig {
  configured: boolean;
  accountHolderName?: string;
  bankName?: string;
  accountNumber?: string;
  ifsc?: string;
  upiId?: string;
  instructions?: string;
  hasQrImage?: boolean;
  currency: string;
}

/**
 * Payment details come from environment configuration (owner's choice):
 *   PAYMENT_ACCOUNT_HOLDER, PAYMENT_BANK_NAME, PAYMENT_ACCOUNT_NUMBER, PAYMENT_IFSC, PAYMENT_UPI_ID
 *   PAYMENT_INSTRUCTIONS   (optional)
 *   PAYMENT_QR_IMAGE_PATH  (optional, default payment-assets/upi-qr.png, bundled with the app)
 * When these are not all set, the database settings (set_payment_settings CLI) are used instead.
 * Invalid values are never shown to students: payments then report "not configured".
 */
const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const UPI_PATTERN = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/;
const ACCOUNT_PATTERN = /^[0-9]{6,20}$/;
const DEFAULT_QR_PATH = "payment-assets/upi-qr.png";

interface EnvPaymentDetails {
  accountHolderName: string;
  bankName: string;
  accountNumber: string;
  ifsc: string;
  upiId: string;
  instructions?: string;
  qrPath: string;
}

let warnedInvalidEnv = false;
export function getEnvPaymentDetails(env: NodeJS.ProcessEnv = process.env): EnvPaymentDetails | null {
  const accountHolderName = (env.PAYMENT_ACCOUNT_HOLDER || "").trim();
  const bankName = (env.PAYMENT_BANK_NAME || "").trim();
  const accountNumber = (env.PAYMENT_ACCOUNT_NUMBER || "").replace(/\s+/g, "");
  const ifsc = (env.PAYMENT_IFSC || "").trim().toUpperCase();
  const upiId = (env.PAYMENT_UPI_ID || "").trim();
  if (!accountHolderName && !bankName && !accountNumber && !ifsc && !upiId) return null;

  const problems: string[] = [];
  if (accountHolderName.length < 2) problems.push("PAYMENT_ACCOUNT_HOLDER");
  if (bankName.length < 2) problems.push("PAYMENT_BANK_NAME");
  if (!ACCOUNT_PATTERN.test(accountNumber)) problems.push("PAYMENT_ACCOUNT_NUMBER");
  if (!IFSC_PATTERN.test(ifsc)) problems.push("PAYMENT_IFSC");
  if (!UPI_PATTERN.test(upiId)) problems.push("PAYMENT_UPI_ID");
  if (problems.length > 0) {
    if (!warnedInvalidEnv) {
      console.error(`Payment details in environment are incomplete or invalid: ${problems.join(", ")}. Payments are disabled.`);
      warnedInvalidEnv = true;
    }
    return null;
  }
  return {
    accountHolderName,
    bankName,
    accountNumber,
    ifsc,
    upiId,
    instructions: (env.PAYMENT_INSTRUCTIONS || "").trim() || undefined,
    qrPath: (env.PAYMENT_QR_IMAGE_PATH || "").trim() || DEFAULT_QR_PATH,
  };
}

let qrCache: { path: string; mtimeMs: number; data: Buffer; mimeType: string } | null = null;
async function readQrFile(qrPath: string): Promise<{ data: Buffer; mimeType: string } | null> {
  const absolute = path.resolve(process.cwd(), qrPath);
  try {
    const stat = await fs.promises.stat(absolute);
    if (!stat.isFile() || stat.size > MAX_QR_BYTES) return null;
    if (qrCache && qrCache.path === absolute && qrCache.mtimeMs === stat.mtimeMs) {
      return { data: qrCache.data, mimeType: qrCache.mimeType };
    }
    const data = await fs.promises.readFile(absolute);
    const mimeType = detectImageType(data);
    if (!mimeType) return null;
    qrCache = { path: absolute, mtimeMs: stat.mtimeMs, data, mimeType };
    return { data, mimeType };
  } catch {
    return null;
  }
}

export async function getPublicPaymentConfig(): Promise<PublicPaymentConfig> {
  const fromEnv = getEnvPaymentDetails();
  if (fromEnv) {
    return {
      configured: true,
      accountHolderName: fromEnv.accountHolderName,
      bankName: fromEnv.bankName,
      accountNumber: fromEnv.accountNumber,
      ifsc: fromEnv.ifsc,
      upiId: fromEnv.upiId,
      instructions: fromEnv.instructions,
      hasQrImage: Boolean(await readQrFile(fromEnv.qrPath)),
      currency: CURRENCY,
    };
  }

  const settings = await PaymentSettings.findOne({ key: "default" }).select("-qrImage.data").lean();
  const complete =
    settings &&
    settings.isActive &&
    settings.accountHolderName &&
    settings.bankName &&
    settings.accountNumber &&
    settings.ifsc &&
    settings.upiId;
  if (!complete) {
    return { configured: false, currency: CURRENCY };
  }
  return {
    configured: true,
    accountHolderName: settings.accountHolderName,
    bankName: settings.bankName,
    accountNumber: settings.accountNumber,
    ifsc: settings.ifsc,
    upiId: settings.upiId,
    instructions: settings.instructions,
    hasQrImage: Boolean(settings.qrImage?.size),
    currency: CURRENCY,
  };
}

export async function getPaymentQrImage(): Promise<{ data: Buffer; mimeType: string } | null> {
  const fromEnv = getEnvPaymentDetails();
  if (fromEnv) return readQrFile(fromEnv.qrPath);

  const settings = await PaymentSettings.findOne({ key: "default", isActive: true }).lean();
  if (!settings?.qrImage?.data) return null;
  const data = Buffer.isBuffer(settings.qrImage.data)
    ? settings.qrImage.data
    : Buffer.from((settings.qrImage.data as any).buffer ?? settings.qrImage.data);
  return { data, mimeType: settings.qrImage.mimeType };
}

// ---------------------------------------------------------------------------
// Access checks
// ---------------------------------------------------------------------------
const toObjectId = (id: string | mongoose.Types.ObjectId) =>
  typeof id === "string" ? new mongoose.Types.ObjectId(id) : id;

/** True when the learner already has paid access to the course through any valid route. */
export async function hasPaidCourseAccess(learnerId: string, courseId: string): Promise<boolean> {
  const learner = toObjectId(learnerId);
  const course = toObjectId(courseId);
  const [approved, enrollment, plan] = await Promise.all([
    PaymentSubmission.exists({ learner, course, purpose: "course", status: "APPROVED" }),
    Enrollment.findOne({ learner, course }).select("paymentStatus").lean(),
    CoursePaymentPlan.exists({ learner, course, status: "completed" }),
  ]);
  return Boolean(
    approved || plan || (enrollment && ["paid", "waived"].includes(enrollment.paymentStatus as string))
  );
}

// ---------------------------------------------------------------------------
// Quote: what the learner must pay (always computed on the server)
// ---------------------------------------------------------------------------
export interface PaymentQuote {
  purpose: PaymentPurpose;
  purchaseKey: string;
  title: string;
  amount: number;
  currency: string;
  reference: string;
  courseId?: string;
  tuitionRequestId?: string;
  hours?: number;
}

const buildReference = (purpose: PaymentPurpose, targetId: string, learnerId: string): string =>
  `EDUPYE-${purpose === "course" ? "C" : "T"}-${targetId.slice(-6).toUpperCase()}${learnerId.slice(-4).toUpperCase()}`;

export async function getPaymentQuote(
  learnerId: string,
  target: { courseId?: string; tuitionRequestId?: string }
): Promise<PaymentQuote> {
  if (target.courseId) {
    if (!mongoose.isValidObjectId(target.courseId)) throw new ManualPaymentError("Invalid course ID");
    const course = await Course.findById(target.courseId).select("title price status provider").lean();
    if (!course || course.status !== "published") {
      throw new ManualPaymentError("Course not found", 404, "NOT_FOUND");
    }
    if (!(course.price > 0)) {
      throw new ManualPaymentError("This course is free. Enrol directly instead.", 400, "COURSE_IS_FREE");
    }
    if (course.provider?.toString() === learnerId) {
      throw new ManualPaymentError("You own this course.", 400, "OWN_COURSE");
    }
    const courseId = String(course._id);
    return {
      purpose: "course",
      purchaseKey: `course:${courseId}`,
      title: course.title,
      amount: Number(course.price.toFixed(2)),
      currency: CURRENCY,
      reference: buildReference("course", courseId, learnerId),
      courseId,
    };
  }

  if (target.tuitionRequestId) {
    if (!mongoose.isValidObjectId(target.tuitionRequestId)) throw new ManualPaymentError("Invalid tuition request ID");
    const request = await TuitionRequest.findById(target.tuitionRequestId).lean();
    if (!request || request.studentId?.toString() !== learnerId) {
      throw new ManualPaymentError("Tuition request not found", 404, "NOT_FOUND");
    }
    if (request.enrollmentId || request.status === "enrolled") {
      throw new ManualPaymentError("This tuition request is already enrolled.", 409, "ALREADY_ENROLLED");
    }
    if (!request.selectedTeacherId) {
      throw new ManualPaymentError("Your teacher has not been finalised yet.", 409, "NOT_READY");
    }
    if (!(Number(request.paymentAmount) > 0) || !(Number(request.paymentHours) > 0)) {
      throw new ManualPaymentError(
        "The payment amount for this tuition has not been set yet. Please wait for the EduPye team.",
        409,
        "AMOUNT_NOT_SET"
      );
    }
    const requestId = String(request._id);
    return {
      purpose: "tuition",
      purchaseKey: `tuition:${requestId}`,
      title: `${request.subject || "Tuition"}${request.classLevel ? ` (${request.classLevel})` : ""}: 1:1 tuition`,
      amount: Number(Number(request.paymentAmount).toFixed(2)),
      currency: CURRENCY,
      reference: buildReference("tuition", requestId, learnerId),
      tuitionRequestId: requestId,
      hours: Number(request.paymentHours),
    };
  }

  throw new ManualPaymentError("courseId or tuitionRequestId is required");
}

// ---------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------
const UTR_PATTERN = /^[A-Z0-9]{6,35}$/;

export interface CreateSubmissionInput {
  learnerId: string;
  courseId?: string;
  tuitionRequestId?: string;
  utr?: unknown;
  paymentDate?: unknown;
  file?: { buffer: Buffer; size: number; originalname?: string };
}

export function serializeSubmission(sub: IPaymentSubmission | any) {
  return {
    _id: String(sub._id),
    purpose: sub.purpose,
    courseId: sub.course ? String(sub.course) : undefined,
    tuitionRequestId: sub.tuitionRequest ? String(sub.tuitionRequest) : undefined,
    amount: sub.amount,
    currency: sub.currency,
    reference: sub.reference,
    utr: sub.utr,
    paymentDate: sub.paymentDate,
    status: sub.status,
    rejectionReason: sub.status === "REJECTED" ? sub.rejectionReason || null : null,
    submittedAt: sub.submittedAt,
    reviewedAt: sub.reviewedAt || null,
    accessGranted: Boolean(sub.processedAt),
    hasScreenshot: Boolean(sub.screenshot?.size),
  };
}

export async function createPaymentSubmission(input: CreateSubmissionInput) {
  const { learnerId } = input;

  const quote = await getPaymentQuote(learnerId, {
    courseId: input.courseId,
    tuitionRequestId: input.tuitionRequestId,
  });

  const config = await getPublicPaymentConfig();
  if (!config.configured) {
    throw new ManualPaymentError("Payments are temporarily unavailable. Please try again later.", 503, "PAYMENTS_NOT_CONFIGURED");
  }

  // UTR / transaction reference
  const utr = typeof input.utr === "string" ? input.utr.replace(/[\s-]/g, "").toUpperCase() : "";
  if (!UTR_PATTERN.test(utr)) {
    throw new ManualPaymentError("Enter a valid UPI transaction ID / UTR (6–35 letters and digits).");
  }

  // Payment date: a real date, not in the future, within the allowed window
  const dateValue = typeof input.paymentDate === "string" ? input.paymentDate.trim() : "";
  const paymentDate = /^\d{4}-\d{2}-\d{2}$/.test(dateValue) ? new Date(`${dateValue}T00:00:00.000Z`) : new Date(NaN);
  if (Number.isNaN(paymentDate.getTime())) {
    throw new ManualPaymentError("Enter the payment date (YYYY-MM-DD).");
  }
  const now = Date.now();
  if (paymentDate.getTime() > now + 24 * 60 * 60 * 1000) {
    throw new ManualPaymentError("The payment date cannot be in the future.");
  }
  if (paymentDate.getTime() < now - MAX_PAYMENT_AGE_DAYS * 24 * 60 * 60 * 1000) {
    throw new ManualPaymentError(`The payment date must be within the last ${MAX_PAYMENT_AGE_DAYS} days.`);
  }

  // Screenshot: required, size-limited, real image content
  const file = input.file;
  if (!file || !file.buffer || file.size === 0) {
    throw new ManualPaymentError("Upload a screenshot of the successful payment.");
  }
  if (file.size > MAX_SCREENSHOT_BYTES) {
    throw new ManualPaymentError("The screenshot must be 5 MB or smaller.");
  }
  const mimeType = detectImageType(file.buffer);
  if (!mimeType) {
    throw new ManualPaymentError("The screenshot must be a PNG, JPEG or WEBP image.");
  }

  const learner = toObjectId(learnerId);

  // Already paid / already awaiting verification
  if (quote.purpose === "course" && (await hasPaidCourseAccess(learnerId, quote.courseId!))) {
    throw new ManualPaymentError("You already have access to this course.", 409, "ALREADY_PAID");
  }
  const existing = await PaymentSubmission.findOne({
    learner,
    purchaseKey: quote.purchaseKey,
    status: { $in: ["PENDING_VERIFICATION", "APPROVED"] },
  })
    .select("status")
    .lean();
  if (existing?.status === "PENDING_VERIFICATION") {
    throw new ManualPaymentError("Your previous payment is still awaiting verification.", 409, "ALREADY_PENDING");
  }
  if (existing?.status === "APPROVED") {
    throw new ManualPaymentError("This payment has already been approved.", 409, "ALREADY_PAID");
  }

  // Simple abuse limit
  const recent = await PaymentSubmission.countDocuments({
    learner,
    createdAt: { $gte: new Date(now - 60 * 60 * 1000) },
  });
  if (recent >= MAX_SUBMISSIONS_PER_HOUR) {
    throw new ManualPaymentError("Too many payment submissions. Please try again later.", 429, "RATE_LIMITED");
  }

  if (await PaymentSubmission.exists({ utr, status: { $in: ["PENDING_VERIFICATION", "APPROVED"] } })) {
    throw new ManualPaymentError("This transaction reference has already been submitted.", 409, "DUPLICATE_UTR");
  }

  try {
    const sub = await PaymentSubmission.create({
      purpose: quote.purpose,
      learner,
      course: quote.courseId ? toObjectId(quote.courseId) : undefined,
      tuitionRequest: quote.tuitionRequestId ? toObjectId(quote.tuitionRequestId) : undefined,
      purchaseKey: quote.purchaseKey,
      amount: quote.amount,
      currency: CURRENCY,
      reference: quote.reference,
      utr,
      paymentDate,
      screenshot: {
        data: file.buffer,
        mimeType,
        size: file.size,
        sha256: crypto.createHash("sha256").update(file.buffer).digest("hex"),
        originalName: (file.originalname || "").slice(0, 200),
      },
      status: "PENDING_VERIFICATION",
      submittedAt: new Date(),
    });
    return serializeSubmission(sub);
  } catch (err: any) {
    if (err?.code === 11000) {
      const isUtr = String(err?.message || "").includes("utr");
      throw new ManualPaymentError(
        isUtr ? "This transaction reference has already been submitted." : "Your previous payment is still awaiting verification.",
        409,
        isUtr ? "DUPLICATE_UTR" : "ALREADY_PENDING"
      );
    }
    throw err;
  }
}

export async function listLearnerSubmissions(
  learnerId: string,
  filter: { courseId?: string; tuitionRequestId?: string } = {}
) {
  const query: Record<string, unknown> = { learner: toObjectId(learnerId) };
  if (filter.courseId && mongoose.isValidObjectId(filter.courseId)) query.course = toObjectId(filter.courseId);
  if (filter.tuitionRequestId && mongoose.isValidObjectId(filter.tuitionRequestId)) {
    query.tuitionRequest = toObjectId(filter.tuitionRequestId);
  }

  // Make freshly approved payments visible immediately
  await reconcileApprovedPayments({ learnerId });

  const subs = await PaymentSubmission.find(query)
    .select("-screenshot.data")
    .sort({ createdAt: -1 })
    .limit(100)
    .populate("course", "title")
    .lean();
  return subs.map((s: any) => ({
    ...serializeSubmission(s),
    courseId: s.course?._id ? String(s.course._id) : s.course ? String(s.course) : undefined,
    courseTitle: s.course?.title,
  }));
}

export async function getOwnScreenshot(learnerId: string, submissionId: string) {
  if (!mongoose.isValidObjectId(submissionId)) return null;
  const sub = await PaymentSubmission.findOne({ _id: submissionId, learner: toObjectId(learnerId) })
    .select("screenshot")
    .lean();
  if (!sub?.screenshot?.data) return null;
  const raw: any = sub.screenshot.data;
  const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer ?? raw);
  return { data, mimeType: sub.screenshot.mimeType };
}

// ---------------------------------------------------------------------------
// Reconciler: grant access for APPROVED submissions (idempotent)
// ---------------------------------------------------------------------------
async function grantCourseAccess(sub: IPaymentSubmission): Promise<void> {
  const course = await Course.findById(sub.course);
  if (!course) throw new Error("Course no longer exists");

  const existing = await Enrollment.findOne({ learner: sub.learner, course: course._id });
  let enrollment = existing;
  if (!existing) {
    enrollment = await Enrollment.create({
      learner: sub.learner,
      course: course._id,
      status: "active",
      paymentStatus: "paid",
      enrolledAt: new Date(),
      completedLessons: [],
      progressPercentage: 0,
    });
    await Course.updateOne({ _id: course._id }, { $inc: { enrollmentCount: 1 } });
  } else if (existing.paymentStatus !== "paid") {
    existing.paymentStatus = "paid";
    await existing.save();
  }

  const transactionId = `MANUAL-${String(sub._id)}`;
  if (!(await FinancialLedger.exists({ transactionId }))) {
    const split = calculateRevenueShare(sub.amount);
    await FinancialLedger.create({
      transactionId,
      course: course._id,
      provider: course.provider,
      learner: sub.learner,
      enrollment: enrollment?._id,
      instalmentNumber: 1,
      grossAmount: split.grossAmount,
      currency: sub.currency,
      providerShare: split.providerShare,
      platformShare: split.platformShare,
      providerSharePercentage: split.providerSharePercentage,
      platformSharePercentage: split.platformSharePercentage,
      settlementStatus: "pending",
      paymentStatus: "success",
      gatewayProvider: "manual_bank_upi",
      gatewayTransactionId: `MANUAL-${sub.utr}`,
      metadata: { paymentSubmissionId: String(sub._id), reference: sub.reference, courseTitle: course.title },
    });
  }
}

async function grantTuitionAccess(sub: IPaymentSubmission): Promise<void> {
  const request = await TuitionRequest.findById(sub.tuitionRequest);
  if (!request) throw new Error("Tuition request no longer exists");
  if (request.enrollmentId) return; // already active
  await activateRegular1to1Enrollment(String(sub.learner), String(request._id), {
    gatewayTransactionId: `MANUAL-${String(sub._id)}`,
    hoursPurchased: Number(request.paymentHours) || 0,
    amountPaid: sub.amount,
    paymentMethod: "manual_bank_upi",
  });
}

/** Processes APPROVED submissions that have not yet been granted. Safe to run concurrently. */
export async function reconcileApprovedPayments(
  options: { learnerId?: string; limit?: number } = {}
): Promise<number> {
  const filter: Record<string, unknown> = { status: "APPROVED", processedAt: { $exists: false } };
  if (options.learnerId) filter.learner = toObjectId(options.learnerId);

  const candidates = await PaymentSubmission.find(filter)
    .select("-screenshot.data")
    .limit(options.limit ?? 50)
    .lean();

  let processed = 0;
  for (const candidate of candidates) {
    // Atomically claim, so two server instances never process the same submission
    const claimed = await PaymentSubmission.findOneAndUpdate(
      { _id: candidate._id, status: "APPROVED", processedAt: { $exists: false } },
      { $set: { processedAt: new Date() }, $unset: { processingError: 1 } },
      { returnDocument: "after", projection: { "screenshot.data": 0 } }
    );
    if (!claimed) continue;
    try {
      if (claimed.purpose === "course") await grantCourseAccess(claimed);
      else await grantTuitionAccess(claimed);
      processed++;
      void recordAudit({
        action: "payment.access_granted",
        actor: { kind: "system" },
        target: { type: "PaymentSubmission", id: claimed._id },
        details: { purpose: claimed.purpose, learner: claimed.learner, course: claimed.course, tuitionRequest: claimed.tuitionRequest },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await PaymentSubmission.updateOne(
        { _id: claimed._id },
        { $unset: { processedAt: 1 }, $set: { processingError: message.slice(0, 500) } }
      );
      console.error(`Manual payment ${String(claimed._id)} could not be processed: ${message}`);
      void recordAudit({
        action: "payment.processing_failed",
        outcome: "failure",
        actor: { kind: "system" },
        target: { type: "PaymentSubmission", id: claimed._id },
        details: { purpose: claimed.purpose, error: message.slice(0, 200) },
      });
    }
  }
  return processed;
}

let reconcilerTimer: NodeJS.Timeout | null = null;

export function startPaymentReconciler(intervalMs = 60_000): void {
  if (reconcilerTimer) return;
  reconcilerTimer = setInterval(() => {
    reconcileApprovedPayments().catch((err) =>
      console.error("Payment reconciler error:", err instanceof Error ? err.message : err)
    );
  }, intervalMs);
  reconcilerTimer.unref();
}

export function stopPaymentReconciler(): void {
  if (reconcilerTimer) clearInterval(reconcilerTimer);
  reconcilerTimer = null;
}
