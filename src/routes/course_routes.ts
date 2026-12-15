import { Router } from "express";
import {
  authenticateProvider,
  authenticateLearner,
  optionalAuthenticateUser,
} from "../middlewares/auth_middleware";
import {
  getProviderCoursesController,
  getMarketplaceCoursesController,
  getCourseByIdController,
} from "../controllers/course_controller";
import {
  enrollInCourseController,
  verifyLessonAccessController,
} from "../controllers/enrollment_controller";

/**
 * EduPye app course routes (learners and teachers).
 *
 * Owner decision (2026-12-14): only the EduPye admin application creates courses, edits their
 * content and sets their fees (/api/admin/courses). Teachers here only see the courses assigned
 * to them; learners browse, enrol and open lessons.
 */
const router = Router();

// Public marketplace course browsing
router.get("/", optionalAuthenticateUser, getMarketplaceCoursesController);

// Courses assigned to the signed-in teacher, with their metrics (read-only)
router.get("/provider/my-courses", authenticateProvider, getProviderCoursesController);

// Course details (public preview if published, full view for the assigned teacher)
router.get("/:id", optionalAuthenticateUser, getCourseByIdController);

// Learner enrollment
router.post("/:id/enroll", authenticateLearner, enrollInCourseController);

// Protected lesson content check
router.get("/:id/lessons/:lessonId/access", optionalAuthenticateUser, verifyLessonAccessController);

export default router;
