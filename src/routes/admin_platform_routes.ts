import { Router } from "express";
import adminPlatformController from "../controllers/admin_platform_controller";
import { requireAdminOrSuperAdmin } from "../middlewares/admin_module_middleware";

const router = Router();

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

// Institutions
router.get("/institutions", requireAdminOrSuperAdmin, adminPlatformController.getInstitutions);
router.get("/institutions/stats", requireAdminOrSuperAdmin, adminPlatformController.getInstitutionStats);
router.patch("/institutions/:id/status", requireAdminOrSuperAdmin, adminPlatformController.updateInstitutionStatus);
router.put("/institutions/:id", requireAdminOrSuperAdmin, adminPlatformController.updateInstitutionStatus);
router.delete("/institutions/:id", requireAdminOrSuperAdmin, adminPlatformController.deleteInstitution);

export default router;

