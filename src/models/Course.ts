import mongoose, { Document, Schema } from "mongoose";

export type CourseStatus = "draft" | "published" | "archived";
export type CourseLevel = "Beginner" | "Intermediate" | "Advanced" | "All Levels";
export type LessonContentType = "video" | "article" | "document" | "quiz";

export interface ILesson {
  _id?: mongoose.Types.ObjectId;
  title: string;
  contentType: LessonContentType;
  durationMinutes?: number;
  videoUrl?: string;
  articleContent?: string;
  resourceFileUrl?: string;
  resourceFileName?: string;
  order: number;
  isPreviewFree?: boolean;
}

export interface ICourseSection {
  _id?: mongoose.Types.ObjectId;
  title: string;
  description?: string;
  order: number;
  requiredInstalmentNumber?: number; // Milestone mapping: 1 is unlocked with 1st instalment, 2 with 2nd, etc.
  lessons: ILesson[];
}

export interface ICourse extends Document {
  title: string;
  slug: string;
  shortDescription?: string;
  description: string;
  thumbnail?: string;
  provider: mongoose.Types.ObjectId;
  providerName?: string;
  category: string;
  level: CourseLevel;
  language: string;
  price: number;
  currency: string;
  allowInstalments?: boolean;
  maxInstalments?: number;
  instalmentFrequencyDays?: number;
  averageRating?: number;
  reviewCount?: number;
  status: CourseStatus;
  sections: ICourseSection[];
  totalLessons: number;
  totalDurationMinutes: number;
  enrollmentCount: number;
  publishedAt?: Date;
  /**
   * Set when an EduPye admin takes the course down (unpublish/archive). While set, the teacher
   * can edit the course but cannot publish it; an admin publishing it or lifting the lock clears it.
   */
  adminLock?: { lockedAt: Date; lockedBy?: mongoose.Types.ObjectId; reason?: string } | null;
  createdAt: Date;
  updatedAt: Date;
}

const lessonSchema = new Schema<ILesson>(
  {
    title: {
      type: String,
      required: true,
      trim: true,
    },
    contentType: {
      type: String,
      enum: ["video", "article", "document", "quiz"],
      default: "video",
      required: true,
    },
    durationMinutes: {
      type: Number,
      default: 10,
    },
    videoUrl: {
      type: String,
      trim: true,
    },
    articleContent: {
      type: String,
    },
    resourceFileUrl: {
      type: String,
      trim: true,
    },
    resourceFileName: {
      type: String,
      trim: true,
    },
    order: {
      type: Number,
      default: 0,
    },
    isPreviewFree: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

const sectionSchema = new Schema<ICourseSection>(
  {
    title: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
      trim: true,
    },
    order: {
      type: Number,
      default: 0,
    },
    requiredInstalmentNumber: {
      type: Number,
      default: 1,
      min: 1,
    },
    lessons: {
      type: [lessonSchema],
      default: [],
    },
  },
  { timestamps: true }
);

// F-27: length limits for listing fields.
export const COURSE_TITLE_MAX = 200;
export const COURSE_SHORT_DESCRIPTION_MAX = 500;
export const COURSE_DESCRIPTION_MAX = 20000;

const courseSchema = new Schema<ICourse>(
  {
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: [COURSE_TITLE_MAX, `Course title must be at most ${COURSE_TITLE_MAX} characters.`],
      index: true,
    },
    slug: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      index: true,
    },
    shortDescription: {
      type: String,
      trim: true,
      maxlength: [
        COURSE_SHORT_DESCRIPTION_MAX,
        `Short description must be at most ${COURSE_SHORT_DESCRIPTION_MAX} characters.`,
      ],
    },
    description: {
      type: String,
      required: true,
      trim: true,
      maxlength: [COURSE_DESCRIPTION_MAX, `Description must be at most ${COURSE_DESCRIPTION_MAX} characters.`],
    },
    thumbnail: {
      type: String,
      trim: true,
    },
    provider: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    providerName: {
      type: String,
      trim: true,
    },
    category: {
      type: String,
      required: true,
      trim: true,
      default: "General",
      index: true,
    },
    level: {
      type: String,
      enum: ["Beginner", "Intermediate", "Advanced", "All Levels"],
      default: "All Levels",
      required: true,
    },
    language: {
      type: String,
      default: "English",
      trim: true,
    },
    price: {
      type: Number,
      default: 0,
      min: 0,
    },
    currency: {
      type: String,
      default: "INR",
      trim: true,
    },
    allowInstalments: {
      type: Boolean,
      default: false,
    },
    maxInstalments: {
      type: Number,
      default: 3,
      min: 2,
      max: 12,
    },
    instalmentFrequencyDays: {
      type: Number,
      default: 30,
      min: 7,
      max: 90,
    },
    averageRating: {
      type: Number,
      default: 0,
      min: 0,
      max: 5,
    },
    reviewCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: ["draft", "published", "archived"],
      default: "draft",
      required: true,
      index: true,
    },
    sections: {
      type: [sectionSchema],
      default: [],
    },
    totalLessons: {
      type: Number,
      default: 0,
    },
    totalDurationMinutes: {
      type: Number,
      default: 0,
    },
    enrollmentCount: {
      type: Number,
      default: 0,
    },
    publishedAt: {
      type: Date,
    },
    adminLock: {
      type: new Schema(
        {
          lockedAt: { type: Date, required: true },
          lockedBy: { type: Schema.Types.ObjectId, ref: "User" },
          reason: { type: String, maxlength: 1000 },
        },
        { _id: false }
      ),
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Auto-compute totalLessons and totalDurationMinutes before saving
courseSchema.pre("save", function (this: ICourse) {
  let lessonsCount = 0;
  let duration = 0;

  if (this.sections && Array.isArray(this.sections)) {
    for (const sec of this.sections) {
      if (sec.lessons && Array.isArray(sec.lessons)) {
        lessonsCount += sec.lessons.length;
        for (const les of sec.lessons) {
          duration += les.durationMinutes || 0;
        }
      }
    }
  }

  this.totalLessons = lessonsCount;
  this.totalDurationMinutes = duration;
});

const Course = mongoose.model<ICourse>("Course", courseSchema);

export default Course;
