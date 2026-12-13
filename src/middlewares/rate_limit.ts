/**
 * Small in-memory fixed-window rate limiter (S-13, S-17). No external dependency.
 *
 * Limits are per server instance. Behind a load balancer with N instances the effective
 * limit is up to N times higher; move the counters to a shared store (e.g. Redis /
 * ElastiCache) if that matters.
 */
import { Request, Response, NextFunction, RequestHandler } from "express";
import { verifySessionToken } from "../utils/token";

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  /** Unique name, so different limiters never share counters. */
  name: string;
  windowMs: number;
  max: number;
  /** Builds the counter key; return null to skip limiting for this request. */
  key: (req: Request) => string | null;
  message?: string;
}

const stores = new Map<string, Map<string, Bucket>>();

// Periodically drop expired buckets so memory stays bounded.
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const store of stores.values()) {
    for (const [k, b] of store) if (b.resetAt <= now) store.delete(k);
  }
}, 60_000);
sweeper.unref();

/** Rate limiting is off under NODE_ENV=test unless a test switches it on explicitly. */
const isDisabled = () => process.env.NODE_ENV === "test" && process.env.RATE_LIMIT_IN_TESTS !== "true";

export function rateLimit(options: RateLimitOptions): RequestHandler {
  const store = new Map<string, Bucket>();
  stores.set(options.name, store);

  return (req: Request, res: Response, next: NextFunction): void => {
    if (isDisabled()) return next();
    const key = options.key(req);
    if (!key) return next();

    const now = Date.now();
    let bucket = store.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      store.set(key, bucket);
    }
    bucket.count++;

    const remaining = Math.max(0, options.max - bucket.count);
    res.setHeader("RateLimit-Limit", String(options.max));
    res.setHeader("RateLimit-Remaining", String(remaining));
    res.setHeader("RateLimit-Reset", String(Math.ceil((bucket.resetAt - now) / 1000)));

    if (bucket.count > options.max) {
      res.setHeader("Retry-After", String(Math.ceil((bucket.resetAt - now) / 1000)));
      res.status(429).json({
        success: false,
        code: "RATE_LIMITED",
        message: options.message || "Too many requests. Please wait a moment and try again.",
      });
      return;
    }
    next();
  };
}

/** Test helper: clears every limiter's counters. */
export function resetRateLimits(): void {
  for (const store of stores.values()) store.clear();
}

const clientIp = (req: Request): string => req.ip || req.socket.remoteAddress || "unknown";

/** Signed-in user id from the bearer token (no DB lookup), else the client IP. */
const userOrIp = (req: Request): string => {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    const payload = verifySessionToken(auth.substring(7).trim());
    if (payload?.userId) return `u:${payload.userId}`;
  }
  return `ip:${clientIp(req)}`;
};

const envInt = (name: string, fallback: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
};

const AUTH_PATH = /^\/api\/(auth\/((super-admin|admin|tuition-admin|staff)\/)?(login|register|google|mock-google|change-password|forgot-password|reset-password)|tuition\/(auth\/|programs\/)?code-login)\/?$/;

/**
 * Credential endpoints. Keyed by IP + submitted identifier, so one classroom behind a
 * shared NAT address is not locked out together, plus a looser per-IP ceiling.
 */
export const authAttemptLimiter = rateLimit({
  name: "auth-identifier",
  windowMs: 10 * 60 * 1000,
  max: envInt("RATE_LIMIT_AUTH_PER_10_MIN", 10),
  key: (req) => {
    if (req.method !== "POST" || !AUTH_PATH.test(req.path)) return null;
    const b = req.body || {};
    const id = String(b.email || b.username || b.identifier || b.userId || b.code || b.accessCode || "")
      .trim()
      .toLowerCase()
      .slice(0, 200);
    return `${clientIp(req)}|${id}`;
  },
  message: "Too many sign-in attempts. Please wait a few minutes and try again.",
});

export const authIpLimiter = rateLimit({
  name: "auth-ip",
  windowMs: 10 * 60 * 1000,
  max: envInt("RATE_LIMIT_AUTH_IP_PER_10_MIN", 300),
  key: (req) => (req.method === "POST" && AUTH_PATH.test(req.path) ? clientIp(req) : null),
  message: "Too many sign-in attempts from this network. Please try again later.",
});

const AI_PATHS: RegExp[] = [
  /^\/api\/ai\//,
  /\/ai\/(chat|action|query)$/,
  /\/ai-(generate|assist)$/,
  /\/ai-assistant\/chat$/,
  /\/(quiz\/|mocks\/)?generate$/,
  /\/generate-flashcards$/,
  /\/suggest-answers$/,
  /^\/api\/lesson-plan-templates\/analyze$/,
];

/** Gemini-backed endpoints (paid, slow): per signed-in user, else per IP. */
export const aiLimiter = rateLimit({
  name: "ai",
  windowMs: 10 * 60 * 1000,
  max: envInt("RATE_LIMIT_AI_PER_10_MIN", 30),
  key: (req) => (req.method === "POST" && AI_PATHS.some((p) => p.test(req.path)) ? userOrIp(req) : null),
  message: "You have reached the AI usage limit. Please wait a few minutes and try again.",
});
