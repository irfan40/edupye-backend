import { Router } from "express";
import adminUserController from "../controllers/admin_user_controller";
import { requireAdminOrSuperAdmin, requireModule, ADMIN_MODULES } from "../middlewares/admin_module_middleware";

const router = Router();
// S-04: module permission enforced on the server.
router.use(requireModule(ADMIN_MODULES.USER_MANAGEMENT));

router.get("/", requireAdminOrSuperAdmin, adminUserController.getUsers);
router.get("/stats", requireAdminOrSuperAdmin, adminUserController.getUserStats);
router.post("/", requireAdminOrSuperAdmin, adminUserController.createUser);
router.put("/:id", requireAdminOrSuperAdmin, adminUserController.updateUser);
router.post("/:id/reset-password", requireAdminOrSuperAdmin, adminUserController.resetPassword);
router.patch("/:id/status", requireAdminOrSuperAdmin, adminUserController.toggleStatus);
router.delete("/:id", requireAdminOrSuperAdmin, adminUserController.deleteUser);

export default router;

