/**
 * Admin role names, shared by the admin module guards and the EduPye app guards.
 *
 * Owner decision (2026-12-14): admin accounts work only in the EduPye admin application.
 * The EduPye learner / teacher app refuses them (login, session middleware, live classroom).
 */

export function isSuperAdmin(role?: string): boolean {
  if (!role) return false;
  const r = role.trim().toLowerCase();
  return r === "super admin" || r === "super_admin" || r === "platform super admin";
}

export function isAdmin(role?: string): boolean {
  if (!role) return false;
  const r = role.trim().toLowerCase();
  return r === "admin" || r === "general admin" || r === "administrator";
}

export function isTuitionOperationsAdmin(role?: string): boolean {
  if (!role) return false;
  const r = role.trim().toLowerCase();
  return r === "tuition operations admin" || r === "tuition admin" || r === "tuition_admin";
}

export function isStaff(role?: string): boolean {
  if (!role) return false;
  const r = role.trim().toLowerCase();
  return (
    // "user" is the default role of every platform account and must never count as staff.
    r === "staff" ||
    r === "operations staff" ||
    r === "manager" ||
    r === "hr" ||
    r === "finance" ||
    r === "marketing" ||
    r === "support"
  );
}

/**
 * True for an account of the EduPye admin application (Super Admin, Admin, Tuition Operations
 * Admin or Staff). Institution "admin" memberships are not accounts of this kind: they live on
 * InstitutionMembership, never on User.adminRole / User.role.
 */
export function isAdminAccount(user?: { adminRole?: string | null; role?: string | null } | null): boolean {
  if (!user) return false;
  if (typeof user.adminRole === "string" && user.adminRole.trim() !== "") return true;
  const role = user.role || undefined;
  return isSuperAdmin(role) || isAdmin(role) || isTuitionOperationsAdmin(role) || isStaff(role);
}

/** Message shown when an admin account tries to use the EduPye learner / teacher app. */
export const ADMIN_ACCOUNT_REFUSED_MESSAGE =
  "This is an EduPye admin account. Please sign in to the EduPye admin application instead.";
