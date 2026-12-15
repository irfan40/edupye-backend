import { Router } from "express";
import adminEdupyeController from "../controllers/admin_edupye_controller";
import academyController from "../controllers/academy_controller";
import contentController from "../controllers/content_controller";
import { tuitionVerificationController } from "../controllers/tuition_verification_controller";
import adminAccountsController from "../controllers/admin_accounts_controller";
import adminCoursesController from "../controllers/admin_courses_controller";
import adminOversightController, { forceEndLiveClass } from "../controllers/admin_oversight_controller";
import adminPaymentsController from "../controllers/admin_payments_controller";
import adminInstitutionsController from "../controllers/admin_institutions_controller";
import adminReportsController from "../controllers/admin_reports_controller";
import adminAcademicReportsController from "../controllers/admin_academic_reports_controller";
import adminAnalyticsController from "../controllers/admin_analytics_controller";
import adminProgrammeFeesController from "../controllers/admin_programme_fees_controller";
import courseUpload from "../config/course_upload";
import { uploadCourseAssetController } from "../controllers/course_controller";
import { requireAdminAuth, requireAdminOrSuperAdmin, requireSuperAdmin, requireModule, ADMIN_MODULES } from "../middlewares/admin_module_middleware";

const router = Router();

// S-04: module permissions are enforced on the server as well as in the admin app.
router.use("/tuition", requireModule(ADMIN_MODULES.EDUPYE_ACADEMY));
router.use("/academy", requireModule(ADMIN_MODULES.EDUPYE_ACADEMY));
router.use("/providers", requireModule(ADMIN_MODULES.EDUPYE_ACADEMY));
// Phase 4: course management is Admin / Super Admin work (Tuition Ops stays on tuition).
router.use("/courses", requireAdminOrSuperAdmin, requireModule(ADMIN_MODULES.EDUPYE_ACADEMY));
// Phase 7: institutions and researchers are Admin / Super Admin work (owner decision; Tuition Ops stays on tuition).
router.use("/institutions", requireAdminOrSuperAdmin, requireModule(ADMIN_MODULES.INSTITUTIONS));
router.use("/researchers", requireAdminOrSuperAdmin, requireModule(ADMIN_MODULES.USER_MANAGEMENT));

// Platform Overview Analytics (Dashboard / Module 1)
// Read-only overview for every admin role that holds the Dashboard module (incl. Tuition Ops).
router.get("/edupye-analytics", requireAdminAuth, requireModule(ADMIN_MODULES.DASHBOARD), adminEdupyeController.getEdupyeAnalytics);

// CMS Content Management (Module 5 / CMS)
router.put("/content/:key", requireAdminOrSuperAdmin, requireModule(ADMIN_MODULES.CMS), contentController.updateContentByKey);

// Module 33: Tuition Operations Hub - Teachers
router.get("/tuition/teachers", requireAdminAuth, adminEdupyeController.getTuitionTeachers);
router.post("/tuition/teachers", requireAdminAuth, adminEdupyeController.createTuitionTeacher);
router.get("/tuition/teachers/:teacherId/profile-verification", requireAdminAuth, tuitionVerificationController.getAdminTeacherProfileVerification);
router.patch("/tuition/teachers/:teacherId/profile-verification/:section/review", requireAdminAuth, tuitionVerificationController.reviewTeacherVerificationSection);
router.patch("/tuition/teachers/:id/verify", requireAdminAuth, adminEdupyeController.verifyTeacher);
router.patch("/tuition/teachers/:id/interview", requireAdminAuth, adminEdupyeController.scheduleTeacherInterview);
router.patch("/tuition/teachers/:id/accept", requireAdminAuth, adminEdupyeController.acceptTeacher);
router.patch("/tuition/teachers/:id/reject", requireAdminAuth, adminEdupyeController.rejectTeacher);

// Module 33: Tuition Operations Hub - Students
router.get("/tuition/students", requireAdminAuth, adminEdupyeController.getTuitionStudents);
router.post("/tuition/students", requireAdminAuth, adminEdupyeController.createTuitionStudent);
router.patch("/tuition/students/:id/approve", requireAdminAuth, adminEdupyeController.approveStudent);

// Module 33: User Access Controls (Revoke, Restore, Archive; permanent delete is Super Admin only — S-03 / D-3)
router.patch("/tuition/users/:id/revoke", requireAdminAuth, adminEdupyeController.revokeTuitionUser);
router.patch("/tuition/users/:id/restore", requireAdminAuth, adminEdupyeController.restoreTuitionUser);
router.delete("/tuition/users/:id/permanent", requireSuperAdmin, adminEdupyeController.permanentlyDeleteTuitionUser);
router.delete("/tuition/users/:id", requireAdminAuth, adminEdupyeController.archiveTuitionUser);

// Phase 3: read-only student / teacher overview
router.get("/tuition/users/:id/overview", requireAdminAuth, adminAccountsController.getAccountOverview);

// Phase 3: course-provider approval queue (D5: only approved providers publish paid courses)
router.get("/providers", requireAdminAuth, adminAccountsController.listProviders);
router.patch("/providers/:id/approval", requireAdminAuth, adminAccountsController.reviewProvider);

// Phase 5: scheduling and live-class oversight (read-only; module 33 via router.use("/tuition")).
router.get("/tuition/timetable", requireAdminAuth, adminOversightController.getTimetable);
router.get("/tuition/live-classes", requireAdminAuth, adminOversightController.listLiveClasses);
router.post("/tuition/live-classes/:id/end", requireAdminAuth, forceEndLiveClass);

// Phase 6: manual payment review (D-6: every admin role with module 33) and tuition payment terms.
router.get("/tuition/payments", requireAdminAuth, adminPaymentsController.listPayments);
router.get("/tuition/payments/:id", requireAdminAuth, adminPaymentsController.getPayment);
router.get("/tuition/payments/:id/screenshot", requireAdminAuth, adminPaymentsController.getPaymentScreenshot);
router.post("/tuition/payments/:id/review", requireAdminAuth, adminPaymentsController.reviewPayment);
router.post("/tuition/payments/:id/grant", requireAdminAuth, adminPaymentsController.retryGrant);

// Phase 7: EduPye institutions (approve / reject / suspend / reinstate) and researchers (no verification, D-7).
router.get("/institutions", adminInstitutionsController.listInstitutions);
router.get("/institutions/:id", adminInstitutionsController.getInstitution);
router.patch("/institutions/:id/status", adminInstitutionsController.setInstitutionStatus);
router.get("/researchers", adminInstitutionsController.listResearchers);
router.get("/researchers/:id", adminInstitutionsController.getResearcher);

// Phase 8: reports and configuration.
// Dashboard work queues for every admin role (filtered by role and modules); money for Admin + Super Admin.
router.get("/dashboard/overview", requireAdminAuth, adminReportsController.getDashboardOverview);
// Analytics (Dashboard module, every admin role; money for Admin and Super Admin only) and the all-enrolments list.
router.get("/analytics", requireAdminAuth, requireModule(ADMIN_MODULES.DASHBOARD), adminAnalyticsController.getAnalytics);
router.get("/enrollments", requireAdminAuth, adminAnalyticsController.listAllEnrollments);
// Audit log: read-only, Admin + Super Admin (owner decision).
router.get("/audit-logs", requireAdminOrSuperAdmin, adminReportsController.listAuditLogs);
router.get("/audit-logs/actions", requireAdminOrSuperAdmin, adminReportsController.listAuditActions);
// Payment settings: read-only status; the environment stays the source of truth (owner decision).
router.get("/payment-settings/status", requireAdminOrSuperAdmin, requireModule(ADMIN_MODULES.EDUPYE_ACADEMY), adminReportsController.getPaymentSettingsStatus);
router.get("/payment-settings/qr", requireAdminOrSuperAdmin, requireModule(ADMIN_MODULES.EDUPYE_ACADEMY), adminReportsController.getPaymentSettingsQr);

// Phase 4 (D-2): admin course management. Admin / Super Admin + module 33 (see router.use above).
router.get("/courses", adminCoursesController.listCourses);
router.post("/courses", adminCoursesController.createCourse);
// Course files (thumbnails, lesson videos, PDFs) are uploaded by admins only; teachers no longer build courses.
router.post("/courses/upload-asset", courseUpload.single("file"), uploadCourseAssetController);
router.get("/courses/owners", adminCoursesController.listOwners);
router.get("/courses/:id", adminCoursesController.getCourse);
router.patch("/courses/:id", adminCoursesController.updateCourse);
router.get("/courses/:id/enrollments", adminCoursesController.listEnrollments);
router.patch("/courses/:id/status", adminCoursesController.setStatus);
router.delete("/courses/:id/lock", adminCoursesController.liftLock);
router.patch("/courses/:id/owner", adminCoursesController.reassignOwner);
router.post("/courses/:id/sections", adminCoursesController.addSection);
router.put("/courses/:id/sections/:sectionId", adminCoursesController.updateSection);
router.delete("/courses/:id/sections/:sectionId", adminCoursesController.deleteSection);
router.post("/courses/:id/sections/:sectionId/lessons", adminCoursesController.addLesson);
router.put("/courses/:id/sections/:sectionId/lessons/:lessonId", adminCoursesController.updateLesson);
router.delete("/courses/:id/sections/:sectionId/lessons/:lessonId", adminCoursesController.deleteLesson);

// Module 33: Tuition Programs & Student-Teacher Pairing
router.get("/tuition/programs", requireAdminAuth, adminEdupyeController.getPrograms);
router.post("/tuition/programs", requireAdminAuth, adminEdupyeController.createProgram);
router.put("/tuition/programs/:id", requireAdminAuth, adminEdupyeController.updateProgram);
router.delete("/tuition/programs/:id", requireAdminAuth, adminEdupyeController.deleteProgram);
router.post("/tuition/programs/:id/teachers", requireAdminAuth, adminEdupyeController.assignTeachersToProgram);
router.delete("/tuition/programs/:id/teachers/:teacherId", requireAdminAuth, adminEdupyeController.removeTeacherFromProgram);
router.post("/tuition/programs/:id/students", requireAdminAuth, adminEdupyeController.enrollStudentsInProgram);
router.delete("/tuition/programs/:id/students/:studentId", requireAdminAuth, adminEdupyeController.removeStudentFromProgram);
// D-4: fee waivers for students in paid programmes (Admin and Super Admin only)
router.post("/tuition/programs/:id/fee-waivers", requireAdminOrSuperAdmin, adminProgrammeFeesController.waiveProgrammeFee);
router.delete("/tuition/programs/:id/fee-waivers/:studentId", requireAdminOrSuperAdmin, adminProgrammeFeesController.removeProgrammeFeeWaiver);
router.put("/tuition/programs/:id/roster", requireAdminAuth, adminEdupyeController.updateProgramRoster);

// Module 33: Compliance Vault (Recordings & Chat Archive)
router.get("/tuition/recordings", requireAdminAuth, adminEdupyeController.getComplianceVault);

// Module 33: Complaints & Grievance Tickets
router.get("/tuition/complaints", requireAdminAuth, adminEdupyeController.getComplaints);
router.patch("/tuition/complaints/:id", requireAdminAuth, adminEdupyeController.updateComplaint);

// ========================================================
// EduPye Academy: Tuition Fees, Attendance & Dashboard KPIs
// ========================================================
router.get("/academy/fees/structures", requireAdminOrSuperAdmin, academyController.getFeeStructures);
router.post("/academy/fees/structures", requireAdminOrSuperAdmin, academyController.createFeeStructure);
router.get("/academy/fees/payments", requireAdminOrSuperAdmin, academyController.getFeePayments);
router.post("/academy/fees/payments", requireAdminOrSuperAdmin, academyController.collectFeePayment);
router.post("/academy/fees/collect", requireAdminOrSuperAdmin, academyController.collectFeePayment);
router.get("/academy/fees/defaulters", requireAdminOrSuperAdmin, academyController.getFeeDefaulters);
router.get("/academy/fees/not-recorded", requireAdminOrSuperAdmin, adminProgrammeFeesController.getFeesNotRecorded);
router.get("/academy/dashboard-kpis", requireAdminAuth, academyController.getDashboardKpis);

// EduPye Academy: read-only attendance and results reports, built from what teachers record in the
// EduPye app (owner decision, 2026-12-14: teachers record, admins view).
router.get("/academy/reports/attendance", requireAdminAuth, adminAcademicReportsController.getAttendanceReport);
router.get("/academy/reports/results", requireAdminAuth, adminAcademicReportsController.getResultsReport);

// EduPye Academy: Center Expenses & Finance Summary (P&L)
router.get("/academy/expenses", requireAdminOrSuperAdmin, academyController.getExpenses);
router.post("/academy/expenses", requireAdminOrSuperAdmin, academyController.createExpense);
router.get("/academy/finance/summary", requireAdminOrSuperAdmin, academyController.getFinanceSummary);

// EduPye Academy: Batch & Center Notices
router.get("/academy/notices", requireAdminAuth, academyController.getNotices);
router.post("/academy/notices", requireAdminAuth, academyController.createNotice);
router.delete("/academy/notices/:id", requireAdminAuth, academyController.deleteNotice);

// EduPye Academy: Admission Enquiries / Leads
router.get("/academy/enquiries", requireAdminAuth, academyController.getEnquiries);
router.post("/academy/enquiries", requireAdminAuth, academyController.createEnquiry);
router.patch("/academy/enquiries/:id/status", requireAdminAuth, academyController.updateEnquiryStatus);
router.post("/academy/enquiries/:id/schedule-demo", requireAdminAuth, academyController.scheduleDemo);

export default router;
