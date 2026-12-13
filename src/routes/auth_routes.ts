import { Router } from "express";
import {
  registerController,
  loginController,
  loginSuperAdminController,
  loginAdminController,
  loginTuitionAdminController,
  loginStaffController,
  logoutController,
  changePasswordController,
  forgotPasswordController,
  resetPasswordController,
  meController,
  switchRoleController,
  activateRoleController,
  googleAuthController,
  mockGoogleAuthController,
  getMockAccountsController,
} from "../controllers/auth_controller";
import { authenticateUser } from "../middlewares/auth_middleware";

const router = Router();

router.post("/register", registerController);
router.post("/login", loginController);
router.post("/super-admin/login", loginSuperAdminController);
router.post("/admin/login", loginAdminController);
router.post("/tuition-admin/login", loginTuitionAdminController);
router.post("/staff/login", loginStaffController);
router.post("/logout", logoutController);
router.post("/change-password", authenticateUser, changePasswordController);
router.post("/forgot-password", forgotPasswordController);
router.post("/reset-password", resetPasswordController);
router.post("/google", googleAuthController);
router.post("/mock-google", mockGoogleAuthController);
router.get("/mock-accounts", getMockAccountsController);
router.get("/me", meController);
// Legacy alias: same rules as /activate-role (authenticated caller only, privileged roles need approval)
router.post("/select-role", authenticateUser, activateRoleController);
router.post("/switch-role", authenticateUser, switchRoleController);
router.post("/activate-role", authenticateUser, activateRoleController);

export default router;
