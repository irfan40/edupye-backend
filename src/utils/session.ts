import User, { IUser } from "../models/User";

/** Account statuses that end all access immediately (S-19). */
const BLOCKED_ACCOUNT_STATUSES = new Set(["locked", "inactive", "suspended", "disabled", "deactivated"]);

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
