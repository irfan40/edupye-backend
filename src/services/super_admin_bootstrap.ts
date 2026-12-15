import User from "../models/User";
import { getPasswordPolicyError, hashPassword } from "../utils/password";
import { recordAudit } from "./audit_service";

/**
 * S-09: creates a Super Admin account from operator-supplied values (used by the
 * admin:create-super-admin command). Nothing is hard-coded and nothing is seeded on start-up.
 *
 * By default it only bootstraps the first Super Admin: when one already exists it refuses,
 * unless `allowAdditional` is set. Existing accounts are never modified.
 */
export interface CreateSuperAdminInput {
  email: string;
  username: string;
  displayName: string;
  password: string;
  allowAdditional?: boolean;
}

export class SuperAdminBootstrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SuperAdminBootstrapError";
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_PATTERN = /^[a-z0-9._-]{3,40}$/;

export async function createSuperAdmin(input: CreateSuperAdminInput) {
  const email = String(input.email || "").trim().toLowerCase();
  const username = String(input.username || "").trim().toLowerCase();
  const displayName = String(input.displayName || "").trim();

  if (!EMAIL_PATTERN.test(email) || email.length > 254) throw new SuperAdminBootstrapError("Enter a valid e-mail address.");
  if (!USERNAME_PATTERN.test(username)) {
    throw new SuperAdminBootstrapError("Username must be 3–40 characters: lowercase letters, digits, dot, dash or underscore.");
  }
  if (displayName.length < 2 || displayName.length > 120) throw new SuperAdminBootstrapError("Name must be 2–120 characters.");
  const policyError = getPasswordPolicyError(input.password);
  if (policyError) throw new SuperAdminBootstrapError(policyError);

  if (!input.allowAdditional) {
    const existing = await User.countDocuments({ adminRole: "Super Admin" });
    if (existing > 0) {
      throw new SuperAdminBootstrapError(
        "A Super Admin already exists. Create further admins in the admin app, or pass --allow-additional."
      );
    }
  }

  const clash = await User.findOne({ $or: [{ email }, { username }] }).select("_id").lean();
  if (clash) throw new SuperAdminBootstrapError("An account with this e-mail address or username already exists.");

  let userId = "";
  for (let i = 0; i < 20 && !userId; i++) {
    const candidate = `SA-${Math.floor(100 + Math.random() * 900)}`;
    if (!(await User.exists({ userId: candidate }))) userId = candidate;
  }
  if (!userId) throw new SuperAdminBootstrapError("Could not allocate a Super Admin ID; try again.");

  const passwordHash = await hashPassword(input.password);
  const user = await User.create({
    userId,
    username,
    email,
    name: displayName,
    displayName,
    fullName: displayName,
    role: "Super Admin",
    adminRole: "Super Admin",
    department: "Administration",
    password: passwordHash,
    passwordHash,
    status: "Active",
    tokenVersion: 0,
    createdByName: "admin:create-super-admin",
    createdByRole: "System",
  } as any);

  await recordAudit({
    action: "admin.super_admin_created",
    actor: { kind: "system" },
    target: { type: "User", id: user._id },
    details: { userId, via: "cli" },
  });

  return { id: String(user._id), userId, username, email };
}
