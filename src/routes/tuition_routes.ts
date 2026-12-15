import { Router } from "express";
import {
  authenticateUser,
} from "../middlewares/auth_middleware";
import * as providerController from "../controllers/tuition_provider_controller";
import * as programController from "../controllers/tuition_program_controller";
import * as programmeClasses from "../controllers/programme_classes_controller";
import complaintController from "../controllers/complaint_controller";
import homeworkController from "../controllers/homework_controller";
import * as assessmentController from "../controllers/live_assessment_controller";
import tuitionAssessmentController from "../controllers/tuition_assessment_controller";
import { tuitionVerificationController } from "../controllers/tuition_verification_controller";
import { combinedStudyUpload } from "../config/combined_study_upload";
import { tuitionMediaUpload, tuitionSubmissionUpload } from "../config/tuition_media_upload";

const router = Router();

// ==========================================
// 0. TUITION AUTH, APPLICATIONS & CODE-LOGIN (PUBLIC)
// ==========================================
router.post("/auth/code-login", programController.codeLogin);
router.post("/programs/code-login", programController.codeLogin);
router.post("/code-login", programController.codeLogin);
router.post("/tutor-apply", providerController.applyForTutor);

// ==========================================
// The one-to-one tuition marketplace (offerings, batches, requests, provider sessions, reviews, the
// student tuition portal) was removed: only admin-run Programmes remain (owner decision, 2026-12-14).
// ==========================================
router.post("/requests/program-access", authenticateUser, programController.requestProgramAccess);
router.get("/demo-sessions", authenticateUser, providerController.getMyDemoSessions);

// Admin functions live only under /api/admin (owner decision, 2026-12-14).

// ==========================================
// 6. TUITION PROGRAMS & ROSTERS
// ==========================================
router.get("/my-schedule", authenticateUser, programController.getMySchedule);
router.get("/programs", authenticateUser, programController.getTuitionPrograms);
router.post("/programs/:programId/request-enrollment", authenticateUser, programController.requestProgramEnrollment);
router.get("/programs/:programId/roster", authenticateUser, programController.getProgramRoster);
router.patch("/programs/:programId/overview", authenticateUser, programController.updateProgramOverview);
router.patch("/programs/:programId/schedule", authenticateUser, programController.updateProgramSchedule);
router.get("/programs/:programId/recordings", authenticateUser, programController.getProgramRecordings);
// Dated classes: members view; the programme's teachers cancel, reschedule, restore and record attendance.
router.get("/programs/:programId/classes", authenticateUser, programmeClasses.listProgrammeClasses);
router.post("/programs/:programId/classes/cancel", authenticateUser, programmeClasses.cancelProgrammeClass);
router.post("/programs/:programId/classes/reschedule", authenticateUser, programmeClasses.rescheduleProgrammeClass);
router.post("/programs/:programId/classes/restore", authenticateUser, programmeClasses.restoreProgrammeClass);
router.get("/programs/:programId/classes/:sessionId/attendance", authenticateUser, programmeClasses.getClassAttendance);
router.put("/programs/:programId/classes/:sessionId/attendance", authenticateUser, programmeClasses.saveClassAttendance);
router.get("/teacher/enrolled-students", authenticateUser, programController.getTeacherEnrolledStudents);

// ==========================================
// 7. COMBINED STUDY (CHAT + MEDIA WITH 1-YEAR RETENTION)
// ==========================================
router.get("/programs/:programId/combined-study", authenticateUser, programController.getCombinedStudyMessages);
router.post(
  "/programs/:programId/combined-study",
  authenticateUser,
  combinedStudyUpload.single("file"),
  programController.postCombinedStudyMessage
);

// ==========================================
// 8. COMPLAINTS & GRIEVANCE TRACKING
// ==========================================
router.post("/complaints", authenticateUser, complaintController.submitComplaint);
router.get("/complaints/mine", authenticateUser, complaintController.getMyComplaints);

// ==========================================
// 9. BATCH HOMEWORK & ASSIGNMENTS
// ==========================================
router.get("/programs/:programId/homework", authenticateUser, homeworkController.getProgramHomework);
router.post("/programs/:programId/homework", authenticateUser, homeworkController.createProgramHomework);
router.post("/homework/:homeworkId/submit", authenticateUser, homeworkController.submitHomework);
router.patch("/homework/:homeworkId/submissions/:studentId/grade", authenticateUser, homeworkController.gradeHomeworkSubmission);

// ==========================================
// 10. IN-MEETING LIVE ASSESSMENTS & QUIZZES
// ==========================================
router.post("/sessions/:sessionId/assessments", authenticateUser, assessmentController.publishAssessment);
router.get("/sessions/:sessionId/assessments", authenticateUser, assessmentController.getSessionAssessments);
router.post("/assessments/:assessmentId/submit", authenticateUser, assessmentController.submitAssessment);
router.patch("/assessments/:assessmentId/close", authenticateUser, assessmentController.closeAssessment);

// ==========================================
// 11. CENTRALIZED TUITION ASSESSMENTS & HOMEWORK (MCQ & PDF)
// ==========================================
router.get("/programs/:programId/assessments", authenticateUser, tuitionAssessmentController.getProgramAssessments);
router.post("/programs/:programId/assessments", authenticateUser, tuitionAssessmentController.createProgramAssessment);
router.post("/assessments/:assessmentId/submit-mcq", authenticateUser, tuitionAssessmentController.submitMcqTest);
router.post(
  "/assessments/:assessmentId/submit-pdf",
  authenticateUser,
  tuitionSubmissionUpload.single("file"),
  tuitionAssessmentController.submitAssignmentPdf
);
router.get("/assessments/:assessmentId/submissions", authenticateUser, tuitionAssessmentController.getAssessmentSubmissions);

// ==========================================
// 12. PERSISTENT STUDY MATERIAL & VOICE NOTE UPLOAD
// ==========================================
router.post(
  "/upload-media",
  authenticateUser,
  tuitionMediaUpload.single("file"),
  tuitionAssessmentController.uploadTuitionMedia
);

// ==========================================
// 13. TUITION TEACHER PROFILE & CREDENTIAL VERIFICATION
// ==========================================
router.get(
  "/teacher/profile-verification",
  authenticateUser,
  tuitionVerificationController.getTeacherProfileVerification
);
router.put(
  "/teacher/profile-verification/:section",
  authenticateUser,
  tuitionVerificationController.updateTeacherVerificationSection
);
router.post(
  "/teacher/profile-verification/upload",
  authenticateUser,
  tuitionMediaUpload.single("file"),
  tuitionVerificationController.uploadVerificationFile
);

export default router;
