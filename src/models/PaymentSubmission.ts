import mongoose, { Schema, Document } from "mongoose";

/**
 * A student's manual bank/UPI payment claim, verified by the separate admin application.
 *
 * Contract with the admin application (the ONLY fields it should change):
 *   status: "APPROVED" | "REJECTED"   (from "PENDING_VERIFICATION")
 *   rejectionReason?: string          (shown to the student when REJECTED)
 *   reviewedAt?: Date, reviewedBy?: string
 *
 * EduPye's reconciler grants access for APPROVED submissions and sets processedAt.
 */
export type PaymentSubmissionStatus = "PENDING_VERIFICATION" | "APPROVED" | "REJECTED";
export type PaymentPurpose = "course" | "tuition";

export const PAYMENT_STATUSES: PaymentSubmissionStatus[] = ["PENDING_VERIFICATION", "APPROVED", "REJECTED"];

export interface IPaymentScreenshot {
  data: Buffer;
  mimeType: string;
  size: number;
  sha256: string;
  originalName?: string;
}

export interface IPaymentSubmission extends Document {
  purpose: PaymentPurpose;
  learner: mongoose.Types.ObjectId;
  course?: mongoose.Types.ObjectId;
  tuitionRequest?: mongoose.Types.ObjectId;
  /** Unique key of the thing being bought, e.g. "course:<id>" or "tuition:<id>". */
  purchaseKey: string;
  amount: number;
  currency: string;
  reference: string;
  utr: string;
  paymentDate: Date;
  screenshot: IPaymentScreenshot;
  status: PaymentSubmissionStatus;
  rejectionReason?: string;
  reviewedAt?: Date;
  reviewedBy?: string;
  processedAt?: Date;
  processingError?: string;
  submittedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const screenshotSchema = new Schema<IPaymentScreenshot>(
  {
    data: { type: Buffer, required: true },
    mimeType: { type: String, required: true, enum: ["image/png", "image/jpeg", "image/webp"] },
    size: { type: Number, required: true, min: 1 },
    sha256: { type: String, required: true },
    originalName: { type: String, trim: true, maxlength: 200 },
  },
  { _id: false }
);

const paymentSubmissionSchema = new Schema<IPaymentSubmission>(
  {
    purpose: { type: String, enum: ["course", "tuition"], required: true },
    learner: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    course: { type: Schema.Types.ObjectId, ref: "Course" },
    tuitionRequest: { type: Schema.Types.ObjectId, ref: "TuitionRequest" },
    purchaseKey: { type: String, required: true },
    amount: { type: Number, required: true, min: 0.01 },
    currency: { type: String, required: true, default: "INR" },
    reference: { type: String, required: true },
    utr: { type: String, required: true, trim: true, uppercase: true },
    paymentDate: { type: Date, required: true },
    screenshot: { type: screenshotSchema, required: true },
    status: { type: String, enum: PAYMENT_STATUSES, required: true, default: "PENDING_VERIFICATION" },
    rejectionReason: { type: String, trim: true, maxlength: 1000 },
    reviewedAt: { type: Date },
    reviewedBy: { type: String, trim: true },
    processedAt: { type: Date },
    processingError: { type: String },
    submittedAt: { type: Date, required: true, default: Date.now },
  },
  { timestamps: true }
);

// At most one submission awaiting verification per learner and purchase
paymentSubmissionSchema.index(
  { learner: 1, purchaseKey: 1 },
  { unique: true, partialFilterExpression: { status: "PENDING_VERIFICATION" }, name: "one_pending_per_purchase" }
);
// A transaction reference cannot be reused while pending or approved
paymentSubmissionSchema.index(
  { utr: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["PENDING_VERIFICATION", "APPROVED"] } },
    name: "utr_not_reused",
  }
);
paymentSubmissionSchema.index({ status: 1, processedAt: 1 });
paymentSubmissionSchema.index({ learner: 1, createdAt: -1 });

const PaymentSubmission = mongoose.model<IPaymentSubmission>("PaymentSubmission", paymentSubmissionSchema);
export default PaymentSubmission;
