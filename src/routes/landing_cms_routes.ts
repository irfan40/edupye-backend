import { Router } from "express";
import landingCmsController from "../controllers/landing_cms_controller";
import { requireAdminOrSuperAdmin, requireModule, ADMIN_MODULES } from "../middlewares/admin_module_middleware";

const router = Router();

// Public read access
router.get("/landing-content", landingCmsController.getPublicLandingContent);
router.get("/landing-page", landingCmsController.getPublicLandingContent);

// Writes: Super Admin and Admin only, with a verified admin session token
router.put("/landing-content", requireAdminOrSuperAdmin, requireModule(ADMIN_MODULES.CMS), landingCmsController.updateAdminLandingContent);
router.put("/landing-page", requireAdminOrSuperAdmin, requireModule(ADMIN_MODULES.CMS), landingCmsController.updateAdminLandingContent);
router.post("/landing-content/reset", requireAdminOrSuperAdmin, requireModule(ADMIN_MODULES.CMS), landingCmsController.resetLandingContent);

export default router;
