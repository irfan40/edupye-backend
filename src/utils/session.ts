import User, { IUser } from "../models/User";
import { isAdminAccount } from "./admin_roles";

/** Account statuses that end all access immediately (S-19; "archived" from S-03). */
const BLOCKED_ACCOUNT_STATUSES = new Set(["locked", "inactive", "suspended", "disabled", "deactivated", "archived"]);

/** True when an account status blocks all access (locked, inactive, archived, …). */
export function isBlockedAccountStatus(status?: string | null): boolean {
  return Boolean(status && BLOCKED_ACCOUNT_STATUSES.has(String(status).toLowerCase()));
}

/** False when the account is locked / inactive or the token predates the user's tokenVersion. */
export function isSessionStillValid(
  user: Pick<IUser, "status" | "tokenVersion"> & { isSuspended?: boolean },
  tokenVersion?: number
): boolean {
  if (user.isSuspended) return false;
  if (user.status && BLOCKED_ACCOUNT_STATUSES.has(String(user.status).toLowerCase())) return false;
  return (user.tokenVersion ?? 0) === (tokenVersion ?? 0);
}

/**
 * Loads the user behind a verified session token, or null when the session is no longer
 * valid: unknown user, locked / inactive account, or a token issued before the user's
 * tokenVersion was bumped (password change, logout from all devices).
 */
export async function loadSessionUser(userId: string, tokenVersion?: number): Promise<IUser | null> {
  const user = await User.findById(userId);
  if (!user || !isSessionStillValid(user as any, tokenVersion)) return null;
  return user;
}

/**
 * Like loadSessionUser, for the EduPye learner / teacher app: also null for admin-application
 * accounts, which work only in the EduPye admin application (owner decision, 2026-12-14).
 */
export async function loadAppSessionUser(userId: string, tokenVersion?: number): Promise<IUser | null> {
  const user = await loadSessionUser(userId, tokenVersion);
  if (!user || isAdminAccount(user as any)) return null;
  return user;
}
