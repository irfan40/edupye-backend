import mongoose, { Schema, Document, Types } from "mongoose";

/**
 * F-16: an invitation for an e-mail address that has no EduPye account yet.
 * No user account is created; the membership is created when the invitee signs up and accepts the code.
 */
export interface IInstitutionInvitation extends Document {
  institutionId: Types.ObjectId;
  email: string;
  name?: string;
  role: "admin" | "subadmin" | "trainer" | "trainee" | "parent";
  title?: string;
  department?: string;
  team?: string;
  managerId?: Types.ObjectId;
  permissions: string[];
  linkedLearners: Types.ObjectId[];
  notes?: string;
  invitationCode: string;
  invitedBy: Types.ObjectId;
  status: "pending" | "accepted" | "revoked";
  acceptedBy?: Types.ObjectId;
  acceptedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const institutionInvitationSchema = new Schema<IInstitutionInvitation>(
  {
    institutionId: { type: Schema.Types.ObjectId, ref: "Institution", required: true, index: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    name: { type: String, trim: true },
    role: {
      type: String,
      required: true,
      default: "trainee",
      enum: ["admin", "subadmin", "trainer", "trainee", "parent"],
    },
    title: { type: String, trim: true },
    department: { type: String, trim: true },
    team: { type: String, trim: true },
    managerId: { type: Schema.Types.ObjectId, ref: "User" },
    permissions: { type: [String], default: [] },
    linkedLearners: { type: [Schema.Types.ObjectId], ref: "User", default: [] },
    notes: { type: String, trim: true },
    invitationCode: { type: String, required: true, unique: true },
    invitedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    status: { type: String, enum: ["pending", "accepted", "revoked"], default: "pending", index: true },
    acceptedBy: { type: Schema.Types.ObjectId, ref: "User" },
    acceptedAt: { type: Date },
  },
  { timestamps: true }
);

institutionInvitationSchema.index(
  { institutionId: 1, email: 1 },
  { unique: true, partialFilterExpression: { status: "pending" } }
);

const InstitutionInvitation =
  (mongoose.models.InstitutionInvitation as mongoose.Model<IInstitutionInvitation>) ||
  mongoose.model<IInstitutionInvitation>("InstitutionInvitation", institutionInvitationSchema);

export default InstitutionInvitation;
