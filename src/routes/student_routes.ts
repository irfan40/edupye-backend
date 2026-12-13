import { Router } from "express";
import {
  createStudentController,
  getStudentController,
  getStudentByEmailController,
  updateStudentController,
  searchStudentController,
  getStudentAnalyticsController,
  recordStudySessionController,
} from "../controllers/student_controller";
import { authenticateStudent, authenticateTeacher } from "../middlewares/auth_middleware";

const router = Router();

// Student Analytics Dashboard & Study Session Endpoints (Authenticated)
router.get("/dashboard/analytics", authenticateStudent, getStudentAnalyticsController);
router.post("/dashboard/study-session", authenticateStudent, recordStudySessionController);

// Profile and Lookup Endpoints (Authenticated)
router.post("/", authenticateStudent, createStudentController);
// Teachers add students to class sections by exact email (S-23: not open to students)
router.get("/search", authenticateTeacher, searchStudentController);
router.get("/by-email/:email", authenticateStudent, getStudentByEmailController);
router.get("/:id", authenticateStudent, getStudentController);
router.put("/:id", authenticateStudent, updateStudentController);

export default router;
