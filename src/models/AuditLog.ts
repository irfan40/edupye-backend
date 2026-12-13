import mongoose, { Schema, Document, Types } from "mongoose";

/**
 * F-10: append-only audit trail of sensitive actions. Written by the EduPye backend,
 * read by the separate admin application. Never stores passwords, tokens or file contents.
 */
export interface IAuditLog extends Document {
  action: string;
  outcome: "success" | "failure";
  actor?: {
    userId?: Types.ObjectId;
    email?: string;
    role?: string;
    kind: "user" | "admin" | "system";
  };
  target?: { type: string; id?: string };
  details?: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
  createdAt: Date;
}

const auditLogSchema = new Schema<IAuditLog>(
  {
    action: { type: String, required: true, index: true },
    outcome: { type: String, enum: ["success", "failure"], default: "success" },
    actor: {
      userId: { type: Schema.Types.ObjectId, ref: "User", index: true },
      email: String,
      role: String,
      kind: { type: String, enum: ["user", "admin", "system"], default: "user" },
    },
    target: {
      type: { type: String },
      id: { type: String, index: true },
    },
    details: { type: Schema.Types.Mixed },
    ip: String,
    userAgent: String,
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false }
);

auditLogSchema.index({ createdAt: -1 });

export default mongoose.models.AuditLog || mongoose.model<IAuditLog>("AuditLog", auditLogSchema);
