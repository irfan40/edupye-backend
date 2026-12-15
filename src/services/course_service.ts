import { escapeRegex } from "../utils/regex";
import Course, { ICourse, ICourseSection, ILesson, CourseStatus, CourseLevel } from "../models/Course";
import Enrollment from "../models/Enrollment";
import mongoose from "mongoose";
import { validateVideoUrl } from "../utils/youtube_utils";
import User from "../models/User";

const generateSlug = (title: string): string => {
  const baseSlug = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const randomSuffix = Math.random().toString(36).substring(2, 7);
  return `${baseSlug || "course"}-${randomSuffix}`;
};

/** Teacher-side refusal while an EduPye admin takedown lock is set (owner decision, Phase 4). */
const assertNotAdminLocked = (course: ICourse): void => {
  if (course.adminLock?.lockedAt) {
    const reason = course.adminLock.reason ? ` Reason: ${course.adminLock.reason}` : "";
    const err: any = new Error(
      `Forbidden: EduPye has taken this course off the marketplace, so it cannot be published from your account.${reason} You can still edit it; contact EduPye to publish it again.`
    );
    err.statusCode = 403;
    err.code = "COURSE_LOCKED_BY_ADMIN";
    throw err;
  }
};

/** Options for calls made by the EduPye admin app on the owner's behalf. */
export interface CourseActorOptions {
  actingAsAdmin?: boolean;
}

export const PAID_COURSE_APPROVAL_MESSAGE =
  "Forbidden: Your account must be approved by EduPye before you can publish paid courses. Your request has been sent for review; you can still publish free courses.";

/**
 * D5: only providers approved by the EduPye admin application may sell (publish) paid
 * courses. A first blocked attempt marks the account "pending" so the admin app sees it.
 */
const assertCanPublishPaidCourse = async (providerId: string): Promise<void> => {
  const user = await User.findById(providerId).select("providerApprovalStatus").lean();
  const status = user?.providerApprovalStatus || "none";
  if (status === "approved") return;
  if (status === "none") {
    await User.updateOne(
      { _id: providerId, providerApprovalStatus: { $in: [null, "none"] } },
      { $set: { providerApprovalStatus: "pending" } }
    );
  }
  throw new Error(PAID_COURSE_APPROVAL_MESSAGE);
};

export interface CreateCourseInput {
  title: string;
  description: string;
  shortDescription?: string;
  thumbnail?: string;
  category: string;
  level: CourseLevel;
  language?: string;
  price?: number;
  currency?: string;
  allowInstalments?: boolean;
  maxInstalments?: number;
  instalmentFrequencyDays?: number;
}

export interface UpdateCourseInput {
  title?: string;
  description?: string;
  shortDescription?: string;
  thumbnail?: string;
  category?: string;
  level?: CourseLevel;
  language?: string;
  price?: number;
  currency?: string;
  status?: CourseStatus;
  allowInstalments?: boolean;
  maxInstalments?: number;
  instalmentFrequencyDays?: number;
}

export interface CourseFilterQuery {
  search?: string;
  category?: string;
  level?: string;
  minPrice?: number;
  maxPrice?: number;
  sort?: "newest" | "popular" | "price_asc" | "price_desc";
  /** F-23: 1-based page; when page/limit are omitted the list is returned whole (capped at 500). */
  page?: number;
  limit?: number;
}

export const createCourse = async (
  providerUser: { _id: mongoose.Types.ObjectId | string; name?: string; email: string },
  input: CreateCourseInput
): Promise<ICourse> => {
  if (!input.title || !input.title.trim()) {
    throw new Error("Course title is required");
  }
  if (!input.description || !input.description.trim()) {
    throw new Error("Course description is required");
  }

  const slug = generateSlug(input.title);

  const course = await Course.create({
    title: input.title.trim(),
    slug,
    description: input.description.trim(),
    shortDescription: input.shortDescription?.trim(),
    thumbnail: input.thumbnail?.trim(),
    provider: new mongoose.Types.ObjectId(providerUser._id.toString()),
    providerName: providerUser.name?.trim() || providerUser.email.split("@")[0],
    category: input.category?.trim() || "General",
    level: input.level || "All Levels",
    language: input.language?.trim() || "English",
    price: Number(input.price) || 0,
    currency: "INR", // all prices are in INR (manual bank / UPI payments)
    allowInstalments: Boolean(input.allowInstalments),
    maxInstalments: input.maxInstalments ? Math.min(12, Math.max(2, input.maxInstalments)) : 3,
    instalmentFrequencyDays: input.instalmentFrequencyDays ? Math.max(7, input.instalmentFrequencyDays) : 30,
    status: "draft",
    sections: [],
    totalLessons: 0,
    totalDurationMinutes: 0,
    enrollmentCount: 0,
  });

  return course;
};

export const getProviderCourses = async (
  providerId: string
): Promise<{
  courses: ICourse[];
  stats: {
    totalCourses: number;
    draftCourses: number;
    publishedCourses: number;
    totalEnrollments: number;
  };
}> => {
  const providerObjectId = new mongoose.Types.ObjectId(providerId);
  const courses = await Course.find({ provider: providerObjectId }).sort({ updatedAt: -1 });

  let draftCourses = 0;
  let publishedCourses = 0;
  let totalEnrollments = 0;

  for (const c of courses) {
    if (c.status === "draft") draftCourses++;
    if (c.status === "published") publishedCourses++;
    totalEnrollments += c.enrollmentCount || 0;
  }

  return {
    courses,
    stats: {
      totalCourses: courses.length,
      draftCourses,
      publishedCourses,
      totalEnrollments,
    },
  };
};

export const getCourseById = async (
  courseId: string,
  requestingUserId?: string
): Promise<{ course: ICourse; isOwner: boolean }> => {
  if (!mongoose.Types.ObjectId.isValid(courseId)) {
    throw new Error("Invalid course ID");
  }

  const course = await Course.findById(courseId);
  if (!course) {
    throw new Error("Course not found");
  }

  const isOwner = Boolean(
    requestingUserId && course.provider.toString() === requestingUserId.toString()
  );

  // If course is draft or archived, only owner can view
  if (course.status !== "published" && !isOwner) {
    throw new Error("Access denied. This course is not published.");
  }

  return { course, isOwner };
};

export const updateCourse = async (
  courseId: string,
  providerId: string,
  input: UpdateCourseInput,
  options: CourseActorOptions = {}
): Promise<ICourse> => {
  if (!mongoose.Types.ObjectId.isValid(courseId)) {
    throw new Error("Invalid course ID");
  }

  const course = await Course.findById(courseId);
  if (!course) {
    throw new Error("Course not found");
  }

  if (course.provider.toString() !== providerId.toString()) {
    throw new Error("Forbidden: You do not own this course");
  }

  if (input.title !== undefined) course.title = input.title.trim();
  if (input.description !== undefined) course.description = input.description.trim();
  if (input.shortDescription !== undefined) course.shortDescription = input.shortDescription?.trim();
  if (input.thumbnail !== undefined) course.thumbnail = input.thumbnail?.trim();
  if (input.category !== undefined) course.category = input.category.trim();
  if (input.level !== undefined) course.level = input.level;
  if (input.language !== undefined) course.language = input.language.trim();
  if (input.price !== undefined) course.price = Math.max(0, Number(input.price));
  // Currency is fixed to INR for manual bank / UPI payments.
  if (input.allowInstalments !== undefined) course.allowInstalments = Boolean(input.allowInstalments);
  if (input.maxInstalments !== undefined) course.maxInstalments = Math.min(12, Math.max(2, input.maxInstalments));
  if (input.instalmentFrequencyDays !== undefined)
    course.instalmentFrequencyDays = Math.max(7, input.instalmentFrequencyDays);
  if (input.status !== undefined && ["draft", "published", "archived"].includes(input.status)) {
    course.status = input.status;
  }

  if (!options.actingAsAdmin && course.status === "published" && course.isModified("status")) {
    assertNotAdminLocked(course);
  }

  // Publishing a paid course, or making a published course paid, needs an approved provider.
  if (course.status === "published" && course.price > 0 && (course.isModified("price") || course.isModified("status"))) {
    await assertCanPublishPaidCourse(providerId);
  }

  await course.save();
  return course;
};

export const deleteCourse = async (courseId: string, providerId: string): Promise<void> => {
  if (!mongoose.Types.ObjectId.isValid(courseId)) {
    throw new Error("Invalid course ID");
  }

  const course = await Course.findById(courseId);
  if (!course) {
    throw new Error("Course not found");
  }

  if (course.provider.toString() !== providerId.toString()) {
    throw new Error("Forbidden: You do not own this course");
  }

  // F-11: never erase learners' enrolments (and their payment history) by deleting the course.
  const enrolled = await Enrollment.countDocuments({ course: course._id });
  if (enrolled > 0) {
    const err: any = new Error("Course has enrolled learners — archive it instead of deleting it.");
    err.statusCode = 409;
    err.code = "COURSE_HAS_ENROLLMENTS";
    throw err;
  }

  await Course.findByIdAndDelete(courseId);
};

export const togglePublishCourse = async (
  courseId: string,
  providerId: string,
  targetStatus?: CourseStatus,
  options: CourseActorOptions = {}
): Promise<ICourse> => {
  if (!mongoose.Types.ObjectId.isValid(courseId)) {
    throw new Error("Invalid course ID");
  }

  const course = await Course.findById(courseId);
  if (!course) {
    throw new Error("Course not found");
  }

  if (course.provider.toString() !== providerId.toString()) {
    throw new Error("Forbidden: You do not own this course");
  }

  const nextStatus = targetStatus || (course.status === "published" ? "draft" : "published");

  if (nextStatus === "published") {
    if (!options.actingAsAdmin) assertNotAdminLocked(course);
    const totalLessons = course.sections.reduce(
      (sum, sec) => sum + (sec.lessons?.length || 0),
      0
    );

    if (course.sections.length === 0 || totalLessons === 0) {
      throw new Error(
        "Cannot publish course without curriculum. Please add at least one section and lesson first."
      );
    }

    if (course.price > 0 && course.status !== "published") {
      await assertCanPublishPaidCourse(providerId);
    }

    course.status = "published";
    course.publishedAt = new Date();
  } else {
    course.status = nextStatus;
  }

  await course.save();
  return course;
};

// ================= SECTION MANAGEMENT =================
export const addCourseSection = async (
  courseId: string,
  providerId: string,
  title: string,
  description?: string,
  requiredInstalmentNumber?: number
): Promise<ICourse> => {
  if (!mongoose.Types.ObjectId.isValid(courseId)) {
    throw new Error("Invalid course ID");
  }
  if (!title || !title.trim()) {
    throw new Error("Section title is required");
  }

  const course = await Course.findById(courseId);
  if (!course) {
    throw new Error("Course not found");
  }

  if (course.provider.toString() !== providerId.toString()) {
    throw new Error("Forbidden: You do not own this course");
  }

  const newSection: ICourseSection = {
    _id: new mongoose.Types.ObjectId(),
    title: title.trim(),
    description: description?.trim(),
    order: course.sections.length,
    requiredInstalmentNumber: requiredInstalmentNumber ? Math.max(1, requiredInstalmentNumber) : 1,
    lessons: [],
  };

  course.sections.push(newSection);
  await course.save();
  return course;
};

export const updateCourseSection = async (
  courseId: string,
  providerId: string,
  sectionId: string,
  title?: string,
  description?: string,
  requiredInstalmentNumber?: number
): Promise<ICourse> => {
  const course = await Course.findById(courseId);
  if (!course) {
    throw new Error("Course not found");
  }

  if (course.provider.toString() !== providerId.toString()) {
    throw new Error("Forbidden: You do not own this course");
  }

  const section = (course.sections as any).id(sectionId);
  if (!section) {
    throw new Error("Section not found");
  }

  if (title !== undefined && title.trim()) section.title = title.trim();
  if (description !== undefined) section.description = description.trim();
  if (requiredInstalmentNumber !== undefined)
    section.requiredInstalmentNumber = Math.max(1, Number(requiredInstalmentNumber));

  await course.save();
  return course;
};

export const deleteCourseSection = async (
  courseId: string,
  providerId: string,
  sectionId: string
): Promise<ICourse> => {
  const course = await Course.findById(courseId);
  if (!course) {
    throw new Error("Course not found");
  }

  if (course.provider.toString() !== providerId.toString()) {
    throw new Error("Forbidden: You do not own this course");
  }

  course.sections = course.sections.filter(
    (sec: any) => sec._id.toString() !== sectionId.toString()
  );

  await course.save();
  return course;
};

// ================= LESSON MANAGEMENT =================
export const addCourseLesson = async (
  courseId: string,
  providerId: string,
  sectionId: string,
  lessonInput: {
    title: string;
    contentType?: "video" | "article" | "document" | "quiz";
    durationMinutes?: number;
    videoUrl?: string;
    articleContent?: string;
    resourceFileUrl?: string;
    resourceFileName?: string;
    isPreviewFree?: boolean;
  }
): Promise<ICourse> => {
  if (!lessonInput.title || !lessonInput.title.trim()) {
    throw new Error("Lesson title is required");
  }

  const course = await Course.findById(courseId);
  if (!course) {
    throw new Error("Course not found");
  }

  if (course.provider.toString() !== providerId.toString()) {
    throw new Error("Forbidden: You do not own this course");
  }

  const section = (course.sections as any).id(sectionId);
  if (!section) {
    throw new Error("Section not found");
  }

  const resolvedContentType = lessonInput.contentType || "video";
  const trimmedVideoUrl = lessonInput.videoUrl?.trim();

  if (resolvedContentType === "video" && trimmedVideoUrl) {
    const validation = validateVideoUrl(trimmedVideoUrl);
    if (!validation.isValid) {
      throw new Error(validation.error || "Invalid video URL");
    }
  }

  const newLesson: ILesson = {
    _id: new mongoose.Types.ObjectId(),
    title: lessonInput.title.trim(),
    contentType: resolvedContentType,
    durationMinutes: Number(lessonInput.durationMinutes) || 10,
    videoUrl: trimmedVideoUrl,
    articleContent: lessonInput.articleContent,
    resourceFileUrl: lessonInput.resourceFileUrl?.trim(),
    resourceFileName: lessonInput.resourceFileName?.trim(),
    isPreviewFree: Boolean(lessonInput.isPreviewFree),
    order: section.lessons.length,
  };

  section.lessons.push(newLesson);
  await course.save();
  return course;
};

export const updateCourseLesson = async (
  courseId: string,
  providerId: string,
  sectionId: string,
  lessonId: string,
  lessonInput: Partial<ILesson>
): Promise<ICourse> => {
  const course = await Course.findById(courseId);
  if (!course) {
    throw new Error("Course not found");
  }

  if (course.provider.toString() !== providerId.toString()) {
    throw new Error("Forbidden: You do not own this course");
  }

  const section = (course.sections as any).id(sectionId);
  if (!section) {
    throw new Error("Section not found");
  }

  const lesson = (section.lessons as any).id(lessonId);
  if (!lesson) {
    throw new Error("Lesson not found");
  }

  if (lessonInput.title !== undefined && lessonInput.title.trim()) {
    lesson.title = lessonInput.title.trim();
  }
  if (lessonInput.contentType !== undefined) {
    lesson.contentType = lessonInput.contentType;
  }
  if (lessonInput.durationMinutes !== undefined) {
    lesson.durationMinutes = Number(lessonInput.durationMinutes);
  }
  if (lessonInput.videoUrl !== undefined) {
    const trimmed = lessonInput.videoUrl.trim();
    const effectiveType = lessonInput.contentType || lesson.contentType;
    if (effectiveType === "video" && trimmed) {
      const validation = validateVideoUrl(trimmed);
      if (!validation.isValid) {
        throw new Error(validation.error || "Invalid video URL");
      }
    }
    lesson.videoUrl = trimmed || undefined;
  }
  if (lessonInput.articleContent !== undefined) {
    lesson.articleContent = lessonInput.articleContent;
  }
  if (lessonInput.resourceFileUrl !== undefined) {
    lesson.resourceFileUrl = lessonInput.resourceFileUrl.trim();
  }
  if (lessonInput.resourceFileName !== undefined) {
    lesson.resourceFileName = lessonInput.resourceFileName.trim();
  }
  if (lessonInput.isPreviewFree !== undefined) {
    lesson.isPreviewFree = Boolean(lessonInput.isPreviewFree);
  }

  await course.save();
  return course;
};

export const deleteCourseLesson = async (
  courseId: string,
  providerId: string,
  sectionId: string,
  lessonId: string
): Promise<ICourse> => {
  const course = await Course.findById(courseId);
  if (!course) {
    throw new Error("Course not found");
  }

  if (course.provider.toString() !== providerId.toString()) {
    throw new Error("Forbidden: You do not own this course");
  }

  const section = (course.sections as any).id(sectionId);
  if (!section) {
    throw new Error("Section not found");
  }

  section.lessons = section.lessons.filter(
    (les: any) => les._id.toString() !== lessonId.toString()
  );

  await course.save();
  return course;
};

// ================= MARKETPLACE BROWSE =================
export const getMarketplaceCourses = async (
  query: CourseFilterQuery
): Promise<{
  courses: ICourse[];
  total: number;
  categories: string[];
  page: number;
  limit: number;
  totalPages: number;
}> => {
  const filter: any = { status: "published" };

  if (query.search && query.search.trim()) {
    const searchRegex = new RegExp(escapeRegex(query.search.trim()), "i");
    filter.$or = [
      { title: searchRegex },
      { description: searchRegex },
      { shortDescription: searchRegex },
      { category: searchRegex },
      { providerName: searchRegex },
    ];
  }

  if (query.category && query.category.trim() && query.category !== "All") {
    filter.category = query.category.trim();
  }

  if (query.level && query.level.trim() && query.level !== "All") {
    filter.level = query.level.trim();
  }

  if (query.minPrice !== undefined || query.maxPrice !== undefined) {
    filter.price = {};
    if (query.minPrice !== undefined) filter.price.$gte = Number(query.minPrice);
    if (query.maxPrice !== undefined) filter.price.$lte = Number(query.maxPrice);
  }

  let sortOption: any = { publishedAt: -1 };
  if (query.sort === "popular") {
    sortOption = { enrollmentCount: -1, publishedAt: -1 };
  } else if (query.sort === "price_asc") {
    sortOption = { price: 1 };
  } else if (query.sort === "price_desc") {
    sortOption = { price: -1 };
  }

  const paginated = query.page !== undefined || query.limit !== undefined;
  const limit = paginated ? Math.min(Math.max(Math.trunc(Number(query.limit) || 20), 1), 100) : 500;
  const page = paginated ? Math.max(Math.trunc(Number(query.page) || 1), 1) : 1;

  const courses = await Course.find(filter)
    .sort({ ...sortOption, _id: -1 })
    .skip((page - 1) * limit)
    .limit(limit);
  const total = await Course.countDocuments(filter);

  // Distinct categories available in published courses
  const distinctCategories = await Course.distinct("category", { status: "published" });

  return {
    courses,
    total,
    categories: distinctCategories.filter(Boolean),
    page,
    limit,
    totalPages: Math.max(Math.ceil(total / limit), 1),
  };
};
