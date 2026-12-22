import "dotenv/config";
import express from "express";
import cors from "cors";
import connectDB from "./config/db";
import { isDevOrTest } from "./config/env";
import { authAttemptLimiter, authIpLimiter, aiLimiter } from "./middlewares/rate_limit";
import { auditAdminWrites } from "./services/audit_service";
import { requireSignedUploadAccess, signUploadUrlsInBody, stripSignedUploadLinksFromBody } from "./utils/signed_upload";
import studentRoutes from "./routes/student_routes";
import teacherRoutes from "./routes/teacher_routes";
import teachingContextRoutes from "./routes/teaching_context_routes";
import lessonPlanRoutes from "./routes/lesson_plan_routes";
import lessonPlanTemplateRoutes from "./routes/lesson_plan_template_routes";
import curriculumRoutes from "./routes/curriculum_routes";
import sourceRoutes from "./routes/source_routes";
import authRoutes from "./routes/auth_routes";
import testRoutes from "./routes/test_routes";
import aiRoutes from "./routes/ai_routes";
import workspaceRoutes from "./routes/workspace_routes";
import competitiveRoutes from "./routes/competitive_exam_routes";


import path from "path";
import assessmentRoutes from "./routes/assessment_routes";
import researcherRoutes from "./routes/researcher_routes";
import researchPaperRoutes from "./routes/research_paper_routes";


import classSectionRoutes from "./routes/class_section_routes";
import teacherTaskRoutes from "./routes/teacher_task_routes";
import teacherMaterialRoutes from "./routes/teacher_material_routes";
import studentRecognitionRoutes from "./routes/student_recognition_routes";
import courseRoutes from "./routes/course_routes";
import learnerCourseRoutes from "./routes/learner_course_routes";
import paymentRoutes from "./routes/payment_routes";
import reviewRoutes from "./routes/review_routes";
import institutionRoutes from "./routes/institution_routes";
import ssoRoutes from "./routes/sso_routes";
import assignmentRoutes from "./routes/assignment_routes";
import tuitionRoutes from "./routes/tuition_routes";
import liveClassRoutes from "./routes/live_class_routes";
import adminUserRoutes from "./routes/admin_user_routes";
import adminPlatformRoutes from "./routes/admin_platform_routes";
import adminTaskRoutes from "./routes/admin_task_routes";
import adminCrmRoutes from "./routes/admin_crm_routes";
import adminEdupyeRoutes from "./routes/admin_edupye_routes";
import contentRoutes from "./routes/content_routes";
import landingCmsRoutes from "./routes/landing_cms_routes";
import { siteCmsPublicRouter, siteCmsAdminRouter } from "./routes/site_cms_routes";
import http from "http";
import { setupClassroomSignallingServer } from "./websocket/classroom_signalling";

const app = express();
app.disable("x-powered-by");
const PORT = process.env.PORT || 5000;

// Trust the first reverse proxy hop (AWS ALB / CloudFront / nginx) so req.ip and req.secure are correct
app.set("trust proxy", 1);

const normalizeOrigin = (value: string): string => value.trim().replace(/\/+$/, "").toLowerCase();

const corsOptions = {
  origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    // Non-browser clients (curl, server-to-server, health checks) send no Origin header
    if (!origin) return callback(null, true);

    const requestOrigin = normalizeOrigin(origin);

    const configured = [
      process.env.FRONTEND_URL,
      process.env.ADMIN_FRONTEND_URL,
      ...(process.env.ALLOWED_CORS_ORIGINS || "").split(/[,\s]+/),
    ]
      .filter((v): v is string => Boolean(v && v.trim()))
      .map(normalizeOrigin);

    // Local development origins are trusted only outside production
    const devOrigins = isDevOrTest()
      ? ["http://localhost:5173", "http://localhost:5174", "http://localhost:3000", "http://localhost:3001", "http://localhost:8080"]
      : [];

    if ([...configured, ...devOrigins].includes(requestOrigin)) {
      return callback(null, true);
    }

    // Explicit wildcard subdomains from configuration, e.g. "*.edupye.com" (HTTPS only)
    try {
      const url = new URL(origin);
      const matchesWildcard = configured.some((item) => {
        if (!item.startsWith("*.")) return false;
        const base = item.slice(2);
        return url.protocol === "https:" && (url.hostname === base || url.hostname.endsWith(`.${base}`));
      });
      if (matchesWildcard) return callback(null, true);
    } catch {
      // malformed Origin header: fall through and reject
    }

    // Not allowed: respond without CORS headers (the browser blocks the request)
    callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "Accept",
    "Origin",
    "x-researcher-id",
    "X-Researcher-Id",
    "x-researcher-profile-id",
    "X-Researcher-Profile-Id",
    "x-user-id",
    "X-User-Id",
    "x-user-email",
    "X-User-Email",
    "x-student-profile-id",
    "X-Student-Profile-Id",
    "x-teacher-profile-id",
    "X-Teacher-Profile-Id",
    "x-institution-id",
    "X-Institution-Id",
    "x-sso-token",
    "X-SSO-Token",
    "x-timezone-offset",
    "X-Timezone-Offset",
  ],
};

app.use(cors(corsOptions));

// Performance/DoS: endpoints reachable without signing in accept small bodies only.
// Signed-in routes keep 10 MB (profile photos, whiteboards, CMS content and documents are sent as JSON).
const PUBLIC_SMALL_BODY_PATH =
  /^\/api\/(auth(\/|$)|sso(\/|$)|public(\/|$)|cms\/public(\/|$)|tuition\/(auth\/|programs\/)?code-login|tuition\/tutor-apply)/;
const smallJson = express.json({ limit: "256kb" });
const smallForm = express.urlencoded({ extended: true, limit: "256kb" });
const largeJson = express.json({ limit: "10mb" });
const largeForm = express.urlencoded({ extended: true, limit: "10mb" });
app.use((req, res, next) => (PUBLIC_SMALL_BODY_PATH.test(req.path) ? smallJson : largeJson)(req, res, next));
app.use((req, res, next) => (PUBLIC_SMALL_BODY_PATH.test(req.path) ? smallForm : largeForm)(req, res, next));

// Content-Security-Policy: restrict iframe embedding strictly to verified School and College ERP origins
app.use((req, res, next) => {
  const customOrigins = process.env.ALLOWED_IFRAME_ORIGINS
    ? process.env.ALLOWED_IFRAME_ORIGINS.split(/[,\s]+/).filter(Boolean).join(" ")
    : isDevOrTest()
    ? "http://localhost:3001 http://localhost:3002 http://localhost:5173 http://localhost:3000"
    : "";
  res.setHeader(
    "Content-Security-Policy",
    `frame-ancestors 'self' ${customOrigins}`.trim()
  );
  next();
});

// S-25: baseline security headers for every response
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), payment=(), usb=()");
  if (!isDevOrTest()) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

// S-13 / S-17: rate limits on sign-in endpoints and Gemini-backed AI endpoints
app.use(authIpLimiter, authAttemptLimiter, aiLimiter);

// S-22: in production, never send internal error text to clients on 5xx responses.
// The original message is logged server-side; 4xx (validation) messages are unchanged.
app.use((req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (body?: any) => {
    if (res.statusCode >= 500 && !isDevOrTest() && body && typeof body === "object" && !Array.isArray(body)) {
      console.error(`[${req.method} ${req.path}] ${res.statusCode}:`, body.message || body.error || "(no message)");
      const { stack: _stack, error: _error, details: _details, ...rest } = body;
      body = {
        ...rest,
        message:
          res.statusCode === 503 && typeof body.message === "string" && body.code
            ? body.message // deliberate, user-facing 503s (e.g. payments not configured)
            : "Something went wrong. Please try again later.",
      };
    }
    // S-12: uploaded-file paths in responses become short-lived signed links.
    if (res.statusCode < 400) body = signUploadUrlsInBody(body);
    return originalJson(body);
  };
  next();
});

// S-12: signed links sent back by the client are stored as plain paths.
app.use(stripSignedUploadLinksFromBody);

// F-10: record admin write requests in the audit log.
app.use(auditAdminWrites);

// S-12: uploads are served only with a valid signed link (site CMS images stay public).
app.use("/uploads", requireSignedUploadAccess, express.static(path.resolve("uploads"), { dotfiles: "deny", index: false }));
app.use("/api/auth", authRoutes);
app.use("/api/cms/public", siteCmsPublicRouter);
app.use("/api/admin/cms", siteCmsAdminRouter);
app.use("/api/public", landingCmsRoutes);
app.use("/api/admin", landingCmsRoutes);
app.use("/api/admin", adminEdupyeRoutes);
app.use("/api/content", landingCmsRoutes);
app.use("/api/content", contentRoutes);
app.use("/api/cms", landingCmsRoutes);
app.use("/api/cms", contentRoutes);
app.use("/api/sso", ssoRoutes);
app.use("/api/institutions", institutionRoutes);
app.use("/api/courses", courseRoutes);
app.use("/api/tuition", tuitionRoutes);
app.use("/api/users", adminUserRoutes);
app.use("/api/platform", adminPlatformRoutes);
app.use("/api/tasks", adminTaskRoutes);
app.use("/api/taskmite", adminTaskRoutes);
app.use("/api/acmaso", adminCrmRoutes);
app.use("/api/learner", learnerCourseRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api", reviewRoutes);
app.use("/api/students", studentRoutes);
// F-28: must be mounted before "/api/teacher", whose GET /:id would otherwise treat "materials" as a profile id.
app.use("/api/teacher/materials", teacherMaterialRoutes);
app.use("/api/teachers", teacherRoutes);
app.use("/api/teacher", teacherRoutes);
app.use("/api/researchers", researcherRoutes);
app.use("/api/researcher", researcherRoutes);
app.use("/api/research", researchPaperRoutes);
app.use("/api/teaching-contexts", teachingContextRoutes);
app.use("/api/class-sections", classSectionRoutes);
app.use("/api/student-recognition", studentRecognitionRoutes);
app.use("/api/student-recognitions", studentRecognitionRoutes);
app.use("/api/teacher-tasks", teacherTaskRoutes);
app.use("/api/curriculums", curriculumRoutes);
app.use("/api/lesson-plans", lessonPlanRoutes);
app.use("/api/lesson-plan-templates", lessonPlanTemplateRoutes);
app.use("/api/tests", testRoutes);
app.use("/api/assessments", assessmentRoutes);
app.use("/api/materials", teacherMaterialRoutes);
app.use("/api/assignments", assignmentRoutes);
app.use("/api/live-classes", liveClassRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/workspace", workspaceRoutes);
app.use("/api/competitive", competitiveRoutes);
app.use("/api", sourceRoutes);

import mongoose from "mongoose";

app.get("/api/health", (req, res) => {
  const isDbConnected = mongoose.connection.readyState === 1;
  res.status(isDbConnected ? 200 : 503).json({
    success: isDbConnected,
    server: "running",
    database: isDbConnected ? "connected" : "disconnected",
  });
});

import { clientErrorMessage } from "./utils/http_errors";

// Final error handler: errors thrown or passed to next() never leak stack traces or internals.
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  // F-20: client mistakes are 4xx, not 500 — upload limits, schema validation and malformed ids.
  if (err?.name === "MulterError") {
    const tooLarge = err.code === "LIMIT_FILE_SIZE";
    res.status(tooLarge ? 413 : 400).json({
      success: false,
      message: tooLarge ? "The file is too large." : err.message || "Invalid upload.",
    });
    return;
  }
  if (err?.name === "ValidationError" || err?.name === "CastError") {
    res.status(400).json({ success: false, message: clientErrorMessage(err) });
    return;
  }
  const status = Number(err?.status || err?.statusCode);
  if (status >= 400 && status < 500) {
    res.status(status).json({ success: false, message: err.expose === false ? "Bad request." : err.message || "Bad request." });
    return;
  }
  console.error(`[${req.method} ${req.path}] unhandled error:`, err instanceof Error ? err.message : err);
  res.status(500).json({ success: false, message: "Something went wrong. Please try again later." });
});

app.get("/", (req, res) => {
  res.json({
    message: "EduPye backend is running!",
  });
});

import { validateSSOConfigurationOnStartup } from "./services/sso_service";
import { validateEnvironmentOnStartup } from "./config/env";
import { startPaymentReconciler } from "./services/manual_payment_service";

const httpServer = http.createServer(app);
setupClassroomSignallingServer(httpServer);

const startServer = async (): Promise<void> => {
  validateEnvironmentOnStartup();
  validateSSOConfigurationOnStartup();
  await connectDB();
  // Admin accounts are managed by the separate admin application.
  // The server never creates admins or resets their credentials on startup.

  // Grants access for payments the admin application has marked APPROVED.
  startPaymentReconciler();

  httpServer.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
};

export { app, httpServer, startServer };
export default app;

// Start only when this file is the entry script, not when it is imported (e.g. by tests).
// PM2 fork mode runs the app through its own wrapper, so process.argv[1] is PM2's
// ProcessContainerFork.js; PM2 exposes the real script path as pm_exec_path. When PM2
// runs node as a plain binary (interpreter: "none"), pm_exec_path is node and argv[1] is the script.
const isServerEntry = (p?: string): boolean => Boolean(p && /(^|[\\/])server\.(ts|js)$/i.test(p));
const isDirectRun = isServerEntry(process.argv[1]) || isServerEntry(process.env.pm_exec_path);

if (isDirectRun && process.env.NODE_ENV !== "test") {
  startServer().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}