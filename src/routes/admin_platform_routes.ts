import { Router } from "express";
import adminPlatformController from "../controllers/admin_platform_controller";
import { requireAdminOrSuperAdmin, requireModule, ADMIN_MODULES } from "../middlewares/admin_module_middleware";

const router = Router();

// S-04: module permissions enforced on the server.
router.use("/candidates", requireModule(ADMIN_MODULES.CANDIDATES));
router.use("/startups", requireModule(ADMIN_MODULES.STARTUPS));
router.use("/companies", requireModule(ADMIN_MODULES.COMPANIES));
router.use(
  "/stats",
  requireModule(ADMIN_MODULES.CANDIDATES, ADMIN_MODULES.STARTUPS, ADMIN_MODULES.COMPANIES, ADMIN_MODULES.INSTITUTIONS)
);

// Aggregated Platform Stats
router.get("/stats", requireAdminOrSuperAdmin, adminPlatformController.getPlatformStats);

// Candidates
router.get("/candidates", requireAdminOrSuperAdmin, adminPlatformController.getCandidates);
router.get("/candidates/stats", requireAdminOrSuperAdmin, adminPlatformController.getCandidateStats);
router.patch("/candidates/:id/status", requireAdminOrSuperAdmin, adminPlatformController.updateCandidateStatus);
router.put("/candidates/:id", requireAdminOrSuperAdmin, adminPlatformController.updateCandidateStatus);
router.delete("/candidates/:id", requireAdminOrSuperAdmin, adminPlatformController.deleteCandidate);

// Startups
router.get("/startups", requireAdminOrSuperAdmin, adminPlatformController.getStartups);
router.get("/startups/stats", requireAdminOrSuperAdmin, adminPlatformController.getStartupStats);
router.patch("/startups/:id/status", requireAdminOrSuperAdmin, adminPlatformController.updateStartupStatus);
router.put("/startups/:id", requireAdminOrSuperAdmin, adminPlatformController.updateStartupStatus);
router.delete("/startups/:id", requireAdminOrSuperAdmin, adminPlatformController.deleteStartup);

// Companies
router.get("/companies", requireAdminOrSuperAdmin, adminPlatformController.getCompanies);
router.get("/companies/stats", requireAdminOrSuperAdmin, adminPlatformController.getCompanyStats);
router.patch("/companies/:id/status", requireAdminOrSuperAdmin, adminPlatformController.updateCompanyStatus);
router.put("/companies/:id", requireAdminOrSuperAdmin, adminPlatformController.updateCompanyStatus);
router.delete("/companies/:id", requireAdminOrSuperAdmin, adminPlatformController.deleteCompany);

// EduPye institutions are managed through /api/admin/institutions (Phase 7); the LetGetIn ones were removed.

export default router;

