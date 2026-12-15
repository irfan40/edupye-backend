import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import User, { IUser } from "../models/User";
import { getJwtSecret } from "../utils/token";
import { isBlockedAccountStatus } from "../utils/session";

// Role helpers live in utils/admin_roles so the EduPye app guards can share them without an import cycle.
import { isSuperAdmin, isAdmin, isTuitionOperationsAdmin, isStaff } from "../utils/admin_roles";
export { isSuperAdmin, isAdmin, isTuitionOperationsAdmin, isStaff };

export function generateToken(user: any): string {
  const secret = getJwtSecret();
  const mongoId = (user._id || "").toString();
  return jwt.sign(
    {
      id: typeof user.id === "number" ? user.id : undefined,
      _id: mongoId,
      userId: mongoId || user.userId,
      codeUserId: user.userId || mongoId,
      username: user.username,
      email: user.email,
      displayName: user.displayName || user.fullName || user.username || "User",
      role: user.adminRole || user.role || user.activeRole || "Staff",
      adminRole: user.adminRole || user.role,
      tokenVersion: user.tokenVersion || 0,
      allowedModules: user.allowedModules || [],
    },
    secret,
    { expiresIn: "24h" }
  );
}

/**
 * Core Authentication Middleware for Admin / ERP routes.
 * Validates JWT bearer token, checks account status, and verifies tokenVersion.
 */
export async function verifyAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    // Already verified earlier in this request (e.g. by a module gate before the role guard).
    if (res.locals.adminAuthUser) {
      req.user = res.locals.adminAuthUser;
      next();
      return;
    }

    const authHeader = req.headers.authorization;
    let token: string | null = null;

    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.substring(7).trim();
    } else if (req.headers["x-auth-token"]) {
      token = String(req.headers["x-auth-token"]).trim();
    }

    if (!token) {
      res.status(401).json({
        success: false,
        message: "Authentication required. No token provided.",
      });
      return;
    }

    let decoded: any;
    try {
      decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] });
    } catch {
      res.status(401).json({
        success: false,
        message: "Invalid or expired token. Please log in again.",
      });
      return;
    }

    // Admin tokens are issued only by generateToken() and always carry a numeric tokenVersion.
    // Core user session tokens do not, and must never authenticate admin routes.
    if (!decoded || typeof decoded.tokenVersion !== "number") {
      res.status(401).json({
        success: false,
        message: "Invalid or expired token. Please log in again.",
      });
      return;
    }

    // Look up fresh user from database, by immutable Mongo _id only
    const userObjectId = decoded._id || decoded.userId;
    if (!userObjectId || !mongoose.Types.ObjectId.isValid(String(userObjectId))) {
      res.status(401).json({
        success: false,
        message: "Invalid or expired token. Please log in again.",
      });
      return;
    }

    const user = await User.findById(String(userObjectId));

    if (!user) {
      res.status(401).json({
        success: false,
        message: "User account not found or has been removed.",
      });
      return;
    }

    if (user.status === "Locked") {
      res.status(403).json({
        success: false,
        message: `Account is locked. ${user.lockoutReason || "Please contact an administrator."}`,
      });
      return;
    }

    if (user.status === "Inactive") {
      res.status(403).json({
        success: false,
        message: "Account is deactivated. Please contact an administrator.",
      });
      return;
    }

    // S-03: archived (and any other blocked) accounts cannot use the admin app.
    if (isBlockedAccountStatus(user.status)) {
      res.status(403).json({
        success: false,
        message: "This account is not active. Please contact an administrator.",
      });
      return;
    }

    // Check tokenVersion for immediate session revocation
    {
      if (decoded.tokenVersion !== (user.tokenVersion ?? 0)) {
        res.status(401).json({
          success: false,
          message:
            "Session has been invalidated due to a security update or password reset. Please log in again.",
        });
        return;
      }
    }

    req.user = user;
    res.locals.adminAuthUser = user;
    res.locals.auditAdmin = true; // F-10: admin writes are recorded by auditAdminWrites
    next();
  } catch (err: any) {
    console.error("Error in verifyAuth middleware:", err);
    res.status(500).json({
      success: false,
      message: "Authentication server error.",
    });
  }
}

/**
 * Super Admin Authorization Middleware
 */
export function requireSuperAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  return requireAdminRole(
    req,
    res,
    next,
    (role) => isSuperAdmin(role),
    "Access denied: Only Super Administrators are authorized to perform this operation."
  );
}

/**
 * Admin or Super Admin Authorization Middleware
 */
export function requireAdminOrSuperAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  return requireAdminRole(
    req,
    res,
    next,
    (role) => isSuperAdmin(role) || isAdmin(role),
    "Access denied: Administrator or Super Administrator privileges required."
  );
}

/**
 * Any platform administrator: Super Admin, Admin or Tuition Operations Admin.
 */
export function requireAdminAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  return requireAdminRole(
    req,
    res,
    next,
    (role) => isSuperAdmin(role) || isAdmin(role) || isTuitionOperationsAdmin(role),
    "Access denied: Administrator privileges required."
  );
}

/**
 * Shared admin guard: requires a verified admin JWT (see verifyAuth) and a
 * database-backed admin role accepted by `isAllowed`. There are no static keys
 * or header-based shortcuts.
 */
async function requireAdminRole(
  req: Request,
  res: Response,
  next: NextFunction,
  isAllowed: (role?: string) => boolean,
  deniedMessage: string
): Promise<void> {
  await verifyAuth(req, res, () => {
    const userRole = req.user?.adminRole || req.user?.role;
    if (!req.user || !isAllowed(userRole)) {
      res.status(403).json({ success: false, message: deniedMessage });
      return;
    }
    next();
  });
}

/**
 * S-04: server-side module permissions. This mirrors the admin app's
 * `utils/permission.utils.ts#getEffectiveAllowedModules` so the server enforces exactly
 * what the UI shows:
 *  - Super Admin: every module.
 *  - An account with a non-empty `allowedModules` list: only those modules.
 *  - Tuition Operations Admin without a list: Dashboard, Profile, Calendar, Reports, Settings, EduPye Academy.
 *  - Admin without a list: every module.
 *  - Anyone else (staff) without a list: Dashboard, Profile, Calendar, Reports, Settings.
 * Module gates only narrow access; the role guards on each route still apply.
 */
export const ADMIN_MODULES = {
  DASHBOARD: 1,
  CMS: 7,
  USER_MANAGEMENT: 9,
  CUREMASO: 10,
  TASKMITE: 17,
  EDUPYE_ACADEMY: 33,
  STARTUPS: 38,
  COMPANIES: 39,
  INSTITUTIONS: 40,
  ACMASO: 50,
  CANDIDATES: 51,
} as const;

const DEFAULT_STAFF_MODULE_IDS = [1, 2, 3, 4, 5];
const DEFAULT_TUITION_ADMIN_MODULE_IDS = [1, 2, 3, 4, 5, 33];
/** CMS sub-pages; holding the CMS module (7) grants them too. */
const CMS_SUBMODULE_IDS = [55, 56, 57, 58];

export function getEffectiveModuleIds(user: any): number[] | "all" {
  if (!user) return [];
  const role = String(user.adminRole || user.role || "").trim().toLowerCase();
  if (isSuperAdmin(role)) return "all";
  if (Array.isArray(user.allowedModules) && user.allowedModules.length > 0) {
    return user.allowedModules.map((id: unknown) => Number(id)).filter((id: number) => Number.isFinite(id));
  }
  const department = String(user.department || "").toLowerCase();
  if (role.includes("tuition") || department.includes("tuition")) return DEFAULT_TUITION_ADMIN_MODULE_IDS;
  if (isAdmin(role)) return "all";
  return DEFAULT_STAFF_MODULE_IDS;
}

export function hasModuleAccess(user: any, moduleId: number): boolean {
  const allowed = getEffectiveModuleIds(user);
  if (allowed === "all") return true;
  if (CMS_SUBMODULE_IDS.includes(moduleId) && allowed.includes(ADMIN_MODULES.CMS)) return true;
  return allowed.includes(moduleId);
}

/**
 * Requires a verified admin session holding at least one of the given modules.
 * Use before or after a role guard; the session is verified only once per request.
 */
export function requireModule(...moduleIds: number[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    await verifyAuth(req, res, () => {
      if (!req.user || !moduleIds.some((id) => hasModuleAccess(req.user, id))) {
        res.status(403).json({
          success: false,
          message: "Access denied: your account does not have permission for this module.",
        });
        return;
      }
      next();
    });
  };
}

/** @deprecated kept for existing imports; use requireModule. */
export function requireModuleAccess(moduleId: number) {
  return requireModule(moduleId);
}

