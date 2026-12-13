import crypto from "crypto";
import bcrypt from "bcryptjs";

const BCRYPT_SALT_ROUNDS = 12;

/** Owner decision (S-20): new passwords need 8+ characters with at least one letter and one digit. */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
export const PASSWORD_POLICY_MESSAGE = `Password must be ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} characters and contain at least one letter and one digit.`;

/** Returns an error message when the password does not meet the policy, otherwise null. */
export function getPasswordPolicyError(password: unknown): string | null {
  if (typeof password !== "string") return PASSWORD_POLICY_MESSAGE;
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) return PASSWORD_POLICY_MESSAGE;
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) return PASSWORD_POLICY_MESSAGE;
  return null;
}

/** Throws when the password does not meet the policy (for new passwords only, never at login). */
export function assertPasswordPolicy(password: unknown): void {
  const error = getPasswordPolicyError(password);
  if (error) throw new Error(error);
}

/** Generates a random password that always meets the policy. */
export function generatePolicyPassword(length = 14): string {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
  const digits = "23456789";
  const all = `${letters}${digits}!@#$%`;
  const pick = (set: string) => set[crypto.randomInt(set.length)];
  const chars = [pick(letters), pick(digits), ...Array.from({ length: Math.max(0, length - 2) }, () => pick(all))];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

/**
 * Hashes a plain-text password using bcrypt with 12 salt rounds.
 */
export async function hashPassword(password: string): Promise<string> {
  if (!password || typeof password !== "string" || password.trim().length === 0) {
    throw new Error("Password cannot be empty.");
  }
  return bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
}

/**
 * Verifies a candidate password against the stored value.
 * Legacy plaintext values are still accepted (compared in constant time) so those users are
 * not locked out; callers must re-hash them immediately after a successful login.
 */
export async function verifyPassword(
  candidatePassword: string,
  storedHash?: string | null
): Promise<boolean> {
  if (!candidatePassword || !storedHash || typeof candidatePassword !== "string") {
    return false;
  }

  // Bcrypt hash format starts with $2a$, $2b$, or $2y$
  if (storedHash.startsWith("$2")) {
    return bcrypt.compare(candidatePassword, storedHash);
  }

  const a = crypto.createHash("sha256").update(candidatePassword).digest();
  const b = crypto.createHash("sha256").update(storedHash).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Checks if a stored password string is an unhashed legacy plaintext password.
 */
export function isLegacyPlaintext(storedPassword?: string | null): boolean {
  if (!storedPassword || typeof storedPassword !== "string") {
    return false;
  }
  return !storedPassword.startsWith("$2");
}
