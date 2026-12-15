import crypto from "crypto";
import User from "../models/User";
import { recordAudit } from "./audit_service";
import PasswordResetToken from "../models/PasswordResetToken";
import { assertPasswordPolicy, hashPassword } from "../utils/password";
import { isSessionStillValid } from "../utils/session";
import { sendMail } from "./mail_service";
import { isDevOrTest } from "../config/env";

/**
 * F-03: self-service password reset by e-mailed one-time link.
 *  - The link is valid for 30 minutes and can be used once.
 *  - Requesting a new link cancels earlier unused links.
 *  - A successful reset ends every existing session (tokenVersion++) and clears lockouts.
 *  - The request endpoint never reveals whether an e-mail address has an account.
 */

export const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;

export class PasswordResetError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "PasswordResetError";
    this.statusCode = statusCode;
  }
}

export const hashResetToken = (token: string): string =>
  crypto.createHash("sha256").update(token, "utf8").digest("hex");

const getFrontendBase = (): string => {
  const configured = (process.env.FRONTEND_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  return isDevOrTest() ? "http://localhost:5173" : "";
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const buildResetEmail = (name: string, link: string) => {
  const greeting = name ? `Hello ${name},` : "Hello,";
  const text = [
    greeting,
    "",
    "We received a request to reset your EduPye password.",
    "Open this link within 30 minutes to choose a new password (it can be used once):",
    link,
    "",
    "If you did not ask for this, you can ignore this e-mail; your password will not change.",
    "",
    "EduPye",
  ].join("\n");
  const html = `<p>${escapeHtml(greeting)}</p>
<p>We received a request to reset your EduPye password.</p>
<p><a href="${escapeHtml(link)}">Choose a new password</a></p>
<p>This link is valid for 30 minutes and can be used once.</p>
<p>If you did not ask for this, you can ignore this e-mail; your password will not change.</p>
<p>EduPye</p>`;
  return { subject: "Reset your EduPye password", text, html };
};

/**
 * Creates a reset link and e-mails it when the address belongs to an active account.
 * Always resolves the same way for unknown, blocked or valid addresses (no account enumeration).
 */
export async function requestPasswordReset(rawEmail: unknown, requestedIp?: string): Promise<void> {
  const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new PasswordResetError("Please enter a valid e-mail address.");
  }

  const user = await User.findOne({ email });
  // Locked/inactive accounts stay locked: a reset must not re-open an account an admin closed.
  if (!user || !isSessionStillValid(user, user.tokenVersion || 0)) return;

  const frontendBase = getFrontendBase();
  if (!frontendBase) {
    console.error("[password-reset] FRONTEND_URL is not set; cannot build a reset link.");
    return;
  }

  const token = crypto.randomBytes(32).toString("base64url");
  await PasswordResetToken.deleteMany({ user: user._id, usedAt: null });
  await PasswordResetToken.create({
    user: user._id,
    tokenHash: hashResetToken(token),
    expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
    requestedIp,
  });

  void recordAudit({
    action: "auth.password_reset_requested",
    actor: { userId: user._id, email: user.email, kind: "user" },
    target: { type: "User", id: user._id },
    details: { ip: requestedIp },
  });

  const link = `${frontendBase}/reset-password?token=${encodeURIComponent(token)}`;
  // Not awaited, so response time does not reveal whether the address has an account.
  // Failures are logged without the link or token; the client response stays the same.
  void sendMail({ to: user.email, ...buildResetEmail(user.name || "", link) }).catch((err) => {
    console.error("[password-reset] Could not send reset e-mail:", err instanceof Error ? err.message : err);
  });
}

/** S-02: accounts created by an admin get a one-time "set your password" link that lasts longer. */
export const SETUP_TOKEN_TTL_MS = 72 * 60 * 60 * 1000;

const buildSetupEmail = (name: string, link: string) => {
  const greeting = name ? `Hello ${name},` : "Hello,";
  const text = [
    greeting,
    "",
    "An EduPye account has been created for you.",
    "Open this link within 72 hours to choose your password (it can be used once):",
    link,
    "",
    "If you were not expecting this, you can ignore this e-mail.",
    "",
    "EduPye",
  ].join("\n");
  const html = `<p>${escapeHtml(greeting)}</p>
<p>An EduPye account has been created for you.</p>
<p><a href="${escapeHtml(link)}">Choose your password</a></p>
<p>This link is valid for 72 hours and can be used once.</p>
<p>If you were not expecting this, you can ignore this e-mail.</p>
<p>EduPye</p>`;
  return { subject: "Set up your EduPye account", text, html };
};

/**
 * Creates a one-time password-setup link for an account an admin has just created and e-mails it.
 * Returns true when the link was created and handed to the mailer; false when no link could be built.
 * The link uses the same reset page and token store as self-service reset.
 */
export async function sendPasswordSetupLink(
  user: { _id: any; email: string; name?: string },
  actor?: { userId?: any; email?: string }
): Promise<boolean> {
  const frontendBase = getFrontendBase();
  if (!frontendBase) {
    console.error("[password-setup] FRONTEND_URL is not set; cannot build a setup link.");
    return false;
  }

  const token = crypto.randomBytes(32).toString("base64url");
  await PasswordResetToken.deleteMany({ user: user._id, usedAt: null });
  await PasswordResetToken.create({
    user: user._id,
    tokenHash: hashResetToken(token),
    expiresAt: new Date(Date.now() + SETUP_TOKEN_TTL_MS),
  });

  void recordAudit({
    action: "auth.password_setup_link_issued",
    actor: { userId: actor?.userId, email: actor?.email, kind: "admin" },
    target: { type: "User", id: user._id },
  });

  const link = `${frontendBase}/reset-password?token=${encodeURIComponent(token)}`;
  void sendMail({ to: user.email, ...buildSetupEmail(user.name || "", link) }).catch((err) => {
    console.error("[password-setup] Could not send setup e-mail:", err instanceof Error ? err.message : err);
  });
  return true;
}

/** Sets a new password from a valid, unused, unexpired reset token. */
export async function resetPasswordWithToken(rawToken: unknown, newPassword: unknown): Promise<void> {
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!token || token.length > 200) {
    throw new PasswordResetError("This reset link is invalid or has expired. Please request a new one.");
  }
  assertPasswordPolicy(newPassword);

  // Claim the token atomically so two simultaneous submissions cannot both succeed.
  const claimed = await PasswordResetToken.findOneAndUpdate(
    { tokenHash: hashResetToken(token), usedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { usedAt: new Date() } },
    { returnDocument: "after" }
  );
  if (!claimed) {
    throw new PasswordResetError("This reset link is invalid or has expired. Please request a new one.");
  }

  const user = await User.findById(claimed.user);
  if (!user || !isSessionStillValid(user, user.tokenVersion || 0)) {
    throw new PasswordResetError("This reset link is invalid or has expired. Please request a new one.");
  }

  user.password = await hashPassword(newPassword as string);
  if ((user as any).passwordHash) (user as any).passwordHash = user.password;
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  user.failedLoginAttempts = 0;
  user.lockoutUntil = null;
  await user.save();

  await PasswordResetToken.deleteMany({ user: user._id, usedAt: null });
  void recordAudit({
    action: "auth.password_reset_completed",
    actor: { userId: user._id, email: user.email, kind: "user" },
    target: { type: "User", id: user._id },
  });
}
