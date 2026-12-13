import { Router } from "express";
import adminEdupyeController from "../controllers/admin_edupye_controller";
import academyController from "../controllers/academy_controller";
import contentController from "../controllers/content_controller";
import { tuitionVerificationController } from "../controllers/tuition_verification_controller";
import { requireAdminAuth, requireAdminOrSuperAdmin } from "../middlewares/admin_module_middleware";

const router = Router();

// Platform Overview Analytics (Dashboard / Module 1)
router.get("/edupye-analytics", requireAdminOrSuperAdmin, adminEdupyeController.getEdupyeAnalytics);

// EduPye Financials, Sales & Revenue (Accounting / Module 3)
router.get("/edupye-accounts", requireAdminOrSuperAdmin, adminEdupyeController.getEdupyeAccounts);

// CMS Content Management (Module 5 / CMS)
router.put("/content/:key", requireAdminOrSuperAdmin, contentController.updateContentByKey);

// Module 33: Tuition Operations Hub - Teachers
router.get("/tuition/teachers", requireAdminAuth, adminEdupyeController.getTuitionTeachers);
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

// Module 33: User Access Controls (Revoke, Restore, Delete)
router.patch("/tuition/users/:id/revoke", requireAdminAuth, adminEdupyeController.revokeTuitionUser);
router.patch("/tuition/users/:id/restore", requireAdminAuth, adminEdupyeController.restoreTuitionUser);
router.delete("/tuition/users/:id", requireAdminAuth, adminEdupyeController.deleteTuitionUser);

// Module 33: Tuition Programs & Student-Teacher Pairing
router.get("/tuition/programs", requireAdminAuth, adminEdupyeController.getPrograms);
router.post("/tuition/programs", requireAdminAuth, adminEdupyeController.createProgram);
router.put("/tuition/programs/:id", requireAdminAuth, adminEdupyeController.updateProgram);
router.delete("/tuition/programs/:id", requireAdminAuth, adminEdupyeController.deleteProgram);
router.post("/tuition/programs/:id/teachers", requireAdminAuth, adminEdupyeController.assignTeachersToProgram);
router.delete("/tuition/programs/:id/teachers/:teacherId", requireAdminAuth, adminEdupyeController.removeTeacherFromProgram);
router.post("/tuition/programs/:id/students", requireAdminAuth, adminEdupyeController.enrollStudentsInProgram);
router.delete("/tuition/programs/:id/students/:studentId", requireAdminAuth, adminEdupyeController.removeStudentFromProgram);
router.put("/tuition/programs/:id/roster", requireAdminAuth, adminEdupyeController.updateProgramRoster);

// Module 33: Teacher Payouts
router.get("/tuition/payouts", requireAdminAuth, adminEdupyeController.getPayouts);
router.post("/tuition/payouts/:id/approve", requireAdminAuth, adminEdupyeController.approvePayout);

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
router.get("/academy/dashboard-kpis", requireAdminAuth, academyController.getDashboardKpis);

// EduPye Academy: Attendance (1-on-1 Personal Tuition & 1-to-N Group Batches)
router.get("/academy/attendance", requireAdminAuth, academyController.getAttendance);
router.post("/academy/attendance", requireAdminAuth, academyController.saveAttendance);
router.get("/academy/attendance/report", requireAdminAuth, academyController.getAttendanceReport);

// EduPye Academy: Assessments, Marks & Student Progress
router.get("/academy/exams/student-progress", requireAdminAuth, academyController.getStudentProgress);
router.get("/academy/exams", requireAdminAuth, academyController.getExams);
router.post("/academy/exams", requireAdminAuth, academyController.createExam);
router.post("/academy/exams/:id/marks", requireAdminAuth, academyController.saveExamMarks);

// EduPye Academy: Tutor Payroll (Session-based & Retainer)
router.get("/academy/payroll/calculate", requireAdminOrSuperAdmin, academyController.calculatePayrollForMonth);
router.get("/academy/payroll", requireAdminOrSuperAdmin, academyController.getPayouts);
router.post("/academy/payroll", requireAdminOrSuperAdmin, academyController.saveTutorPayout);
router.patch("/academy/payroll/:id/pay", requireAdminOrSuperAdmin, academyController.payTutorPayout);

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
