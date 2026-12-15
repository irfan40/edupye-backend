import mongoose, { Document, Schema } from "mongoose";
import crypto from "crypto";
import { DEFAULT_SCHEDULE_TIMEZONE } from "../utils/timezone";

export interface IProgramScheduleSlot {
  day: string;
  startTime: string; // "17:00"
  endTime: string;   // "18:30"
}

export interface ITeacherSubjectMapping {
  teacherId: mongoose.Types.ObjectId;
  subject: string;
}

export type TuitionProgramStatus =
  | "draft"
  | "upcoming"
  | "active"
  | "completed"
  | "archived";

export interface ITuitionFeeWaiver {
  studentId: mongoose.Types.ObjectId;
  reason: string;
  waivedBy?: mongoose.Types.ObjectId;
  waivedByEmail?: string;
  waivedAt: Date;
}

/**
 * A change a teacher made to one class of the weekly timetable (owner decision, 2026-12-14: teachers
 * cancel and reschedule classes in the EduPye app). The class is named by its original date and start
 * time in the programme's timezone; the weekly timetable itself is unchanged.
 */
export interface IProgramClassChange {
  date: string; // "YYYY-MM-DD", the original date
  startTime: string; // "HH:mm", the original start time
  action: "cancelled" | "rescheduled";
  newDate?: string;
  newStartTime?: string;
  newEndTime?: string;
  reason: string;
  changedBy: mongoose.Types.ObjectId;
  changedAt: Date;
}

export interface ITuitionProgram extends Document {
  title: string;
  code: string; // Unique program code e.g. PRG-MATH-12 or PRG-A1B2C3
  subject: string;
  grade?: string;
  description?: string;
  syllabusTopics?: string[];
  requiredMaterials?: string[];
  nextSessionTopic?: string;
  schedule: IProgramScheduleSlot[];
  /** IANA timezone the schedule's wall-clock times are in (e.g. "Asia/Kolkata"). */
  timezone: string;
  teacherIds: mongoose.Types.ObjectId[];
  teacherSubjects?: ITeacherSubjectMapping[];
  enrolledStudentIds: mongoose.Types.ObjectId[];
  /** D-4: students an Admin let study without a fee for this programme, with the recorded reason. */
  feeWaivers?: ITuitionFeeWaiver[];
  /** Per-class cancellations and reschedules made by the programme's teachers. */
  classChanges?: IProgramClassChange[];
  status: TuitionProgramStatus;
  startDate?: Date;
  endDate?: Date;
  maxCapacity?: number;
  createdAt: Date;
  updatedAt: Date;
}

export function generateProgramCode(prefix = "PRG"): string {
  const rand = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}-${rand}`;
}

const tuitionProgramSchema = new Schema<ITuitionProgram>(
  {
    title: {
      type: String,
      required: true,
      trim: true,
    },
    code: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      uppercase: true,
      index: true,
      default: () => generateProgramCode(),
    },
    subject: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    grade: {
      type: String,
      trim: true,
    },
    description: {
      type: String,
      trim: true,
    },
    syllabusTopics: {
      type: [String],
      default: [],
    },
    requiredMaterials: {
      type: [String],
      default: [],
    },
    nextSessionTopic: {
      type: String,
      trim: true,
      default: "",
    },
    schedule: [
      {
        day: { type: String, required: true },
        startTime: { type: String, required: true },
        endTime: { type: String, required: true },
      },
    ],
    timezone: {
      type: String,
      trim: true,
      default: () => DEFAULT_SCHEDULE_TIMEZONE,
    },
    teacherIds: [
      {
        type: Schema.Types.ObjectId,
        ref: "User",
        index: true,
      },
    ],
    teacherSubjects: [
      {
        teacherId: {
          type: Schema.Types.ObjectId,
          ref: "User",
        },
        subject: {
          type: String,
          trim: true,
          default: "",
        },
      },
    ],
    enrolledStudentIds: [
      {
        type: Schema.Types.ObjectId,
        ref: "User",
        index: true,
      },
    ],
    feeWaivers: {
      type: [
        {
          _id: false,
          studentId: { type: Schema.Types.ObjectId, ref: "User", required: true },
          reason: { type: String, required: true, trim: true, maxlength: 1000 },
          waivedBy: { type: Schema.Types.ObjectId, ref: "User" },
          waivedByEmail: { type: String },
          waivedAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    classChanges: {
      type: [
        {
          _id: false,
          date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
          startTime: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
          action: { type: String, enum: ["cancelled", "rescheduled"], required: true },
          newDate: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
          newStartTime: { type: String, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
          newEndTime: { type: String, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
          reason: { type: String, required: true, trim: true, maxlength: 500 },
          changedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
          changedAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    status: {
      type: String,
      enum: ["draft", "upcoming", "active", "completed", "archived"],
      default: "active",
      index: true,
    },
    startDate: {
      type: Date,
    },
    endDate: {
      type: Date,
    },
    maxCapacity: {
      type: Number,
      default: 30,
      min: 1,
    },
  },
  {
    timestamps: true,
  }
);

tuitionProgramSchema.index({ subject: 1, status: 1 });
tuitionProgramSchema.index({ teacherIds: 1, status: 1 });
tuitionProgramSchema.index({ enrolledStudentIds: 1, status: 1 });

const TuitionProgram = mongoose.model<ITuitionProgram>("TuitionProgram", tuitionProgramSchema);

export default TuitionProgram;

