import { devOnlySecret } from "./dev_secret";
import { isProductionMode } from "../config/env";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

export interface TokenPayload {
  userId: string;
  email?: string;
  role?: string;
  activeRole?: string;
  roles?: string[];
  /** User.tokenVersion at sign-in; bumping it ends every session of that user (S-19). */
  tv?: number;
  iat?: number;
  exp?: number;
}

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET || process.env.AUTH_SECRET;
  if (!secret) {
    if (isProductionMode()) {
      throw new Error("FATAL: JWT_SECRET or AUTH_SECRET must be set in production mode.");
    }
    return devOnlySecret("JWT_SECRET");
  }
  return secret;
}

const DEFAULT_EXPIRY = "7d"; // 7 days

/**
 * Signs a cryptographic JWT session token containing user claims.
 */
export function generateSessionToken(
  user: {
    _id: string | mongoose.Types.ObjectId;
    email?: string;
    userType?: string;
    activeRole?: string;
    roles?: string[];
    tokenVersion?: number;
  },
  expiresIn = DEFAULT_EXPIRY
): string {
  const secret = getJwtSecret();
  const currentActiveRole = user.activeRole || user.userType || "student";
  const currentRoles =
    user.roles && Array.isArray(user.roles) && user.roles.length > 0
      ? user.roles
      : [currentActiveRole];

  const payload: TokenPayload = {
    userId: user._id.toString(),
    email: user.email,
    role: currentActiveRole,
    activeRole: currentActiveRole,
    roles: currentRoles,
    tv: typeof user.tokenVersion === "number" ? user.tokenVersion : 0,
  };

  const options: jwt.SignOptions = {
    expiresIn: expiresIn as any,
    algorithm: "HS256",
  };

  return jwt.sign(payload as object, secret, options);
}

/**
 * Verifies a session token.
 * Strictly validates cryptographic signature and expiration.
 * Rejects missing, unsigned, malformed, or expired tokens.
 */
export function verifySessionToken(token: string): TokenPayload | null {
  if (!token || typeof token !== "string") {
    return null;
  }

  const trimmed = token.trim();

  // Strictly require signed JWT (3 dot-separated parts)
  if (trimmed.split(".").length === 3) {
    try {
      const secret = getJwtSecret();
      const decoded = jwt.verify(trimmed, secret, { algorithms: ["HS256"] }) as any;
      const resolvedUserId = (decoded._id || decoded.id || decoded.userId)?.toString();
      if (decoded && resolvedUserId) {
        return {
          ...decoded,
          userId: resolvedUserId,
        };
      }
    } catch {
      // Signature mismatch, malformed, or expired
      return null;
    }
  }

  return null;
}
