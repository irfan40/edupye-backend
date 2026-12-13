import type { NextFunction, Request, Response } from "express";
import mongoose from "mongoose";
import AuditLog from "../models/AuditLog";

/**
 * F-10: audit logging. Recording never throws and never blocks the user's request on failure.
 */

export type AuditActorKind = "user" | "admin" | "system";

export interface AuditEntry {
  action: string;
  outcome?: "success" | "failure";
  actor?: {
    userId?: string | mongoose.Types.ObjectId | null;
    email?: string | null;
    role?: string | null;
    kind?: AuditActorKind;
  };
  target?: { type: string; id?: string | mongoose.Types.ObjectId | null };
  details?: Record<string, unknown>;
  req?: Request;
}

const SENSITIVE_KEY = /pass(word)?|token|secret|otp|code|signature|sig|authorization|cookie|screenshot|image|file/i;

/** Drops secret-looking keys and truncates long values so audit records stay safe and small. */
export const sanitizeAuditDetails = (value: unknown, depth = 0): unknown => {
  if (depth > 4) return "[truncated]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return value.length > 300 ? `${value.slice(0, 300)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof mongoose.Types.ObjectId) return value.toString();
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => sanitizeAuditDetails(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      if (SENSITIVE_KEY.test(key)) continue;
      out[key] = sanitizeAuditDetails(v, depth + 1);
    }
    return out;
  }
  return undefined;
};

const toObjectId = (value: unknown): mongoose.Types.ObjectId | undefined => {
  if (!value) return undefined;
  const str = String(value);
  return mongoose.isValidObjectId(str) ? new mongoose.Types.ObjectId(str) : undefined;
};

export async function recordAudit(entry: AuditEntry): Promise<void> {
  try {
    const reqUser = entry.req?.user as { _id?: unknown; email?: string; activeRole?: string; role?: string; adminRole?: string } | undefined;
    const actor: AuditEntry["actor"] = entry.actor ?? (reqUser ? { userId: reqUser._id as any, email: reqUser.email } : undefined);
    await AuditLog.create({
      action: entry.action,
      outcome: entry.outcome ?? "success",
      actor: actor
        ? {
            userId: toObjectId(actor.userId),
            email: actor.email || undefined,
            role: actor.role || reqUser?.adminRole || reqUser?.role || reqUser?.activeRole || undefined,
            kind: actor.kind ?? "user",
          }
        : { kind: "system" },
      target: entry.target ? { type: entry.target.type, id: entry.target.id ? String(entry.target.id) : undefined } : undefined,
      details: entry.details ? (sanitizeAuditDetails(entry.details) as Record<string, unknown>) : undefined,
      ip: entry.req?.ip,
      userAgent: entry.req?.get?.("user-agent")?.slice(0, 200),
    });
  } catch (err) {
    console.error("[audit] Failed to record audit entry:", entry.action, err instanceof Error ? err.message : err);
  }
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Records every write request that passed admin authentication (`res.locals.auditAdmin`
 * is set by the admin guard). Only method, path, status and actor are stored; request
 * bodies are not, so no passwords or uploaded content end up in the log.
 */
export const auditAdminWrites = (req: Request, res: Response, next: NextFunction): void => {
  if (!MUTATING.has(req.method)) return next();
  res.on("finish", () => {
    if (!res.locals.auditAdmin) return;
    const user = req.user as { _id?: unknown; email?: string; adminRole?: string; role?: string } | undefined;
    void recordAudit({
      action: "admin.request",
      outcome: res.statusCode < 400 ? "success" : "failure",
      actor: { userId: user?._id as any, email: user?.email, role: user?.adminRole || user?.role, kind: "admin" },
      details: { method: req.method, path: req.originalUrl.split("?")[0], status: res.statusCode },
      req,
    });
  });
  next();
};
