/**
 * Central environment helpers and fail-fast startup validation.
 *
 * Security model: development conveniences (fallback secrets, mock Google sign-in,
 * local database fallback, auto-approvals) are allowed ONLY when NODE_ENV is
 * explicitly "development" or "test". Any other value, including an unset
 * NODE_ENV on a server, is treated as production and fails closed.
 */

export type RuntimeMode = "production" | "development" | "test";

export function getRuntimeMode(): RuntimeMode {
  const env = (process.env.NODE_ENV || "").trim().toLowerCase();
  if (env === "development") return "development";
  if (env === "test") return "test";
  return "production";
}

/** True for development and automated tests only. */
export function isDevOrTest(): boolean {
  return getRuntimeMode() !== "production";
}

export function isProductionMode(): boolean {
  return getRuntimeMode() === "production";
}

const MIN_SECRET_LENGTH = 32;

/** Variables that must be present in production. */
const REQUIRED_IN_PRODUCTION: Array<{ name: string; minLength?: number; alternatives?: string[] }> = [
  { name: "MONGODB_URI" },
  { name: "JWT_SECRET", minLength: MIN_SECRET_LENGTH, alternatives: ["AUTH_SECRET"] },
  { name: "EDUPYE_SSO_SECRET", minLength: MIN_SECRET_LENGTH, alternatives: ["CROSS_MODULE_SSO_SECRET"] },
  { name: "GOOGLE_CLIENT_ID" },
  { name: "FRONTEND_URL" },
];

/** Development-only switches that must never be enabled in production. */
const FORBIDDEN_TRUE_IN_PRODUCTION = ["ENABLE_MOCK_GOOGLE_AUTH", "AUTO_APPROVE_TUITION_DEV"];

/** Recommended variables: missing values only produce a warning. */
const RECOMMENDED_IN_PRODUCTION = ["GEMINI_API_KEY", "ALLOWED_CORS_ORIGINS", "MAIL_FROM", "SES_REGION"];

/**
 * Returns a list of configuration problems for the current mode.
 * Never includes secret values in messages.
 */
export function collectConfigurationErrors(env: NodeJS.ProcessEnv = process.env): string[] {
  const errors: string[] = [];
  if (getRuntimeMode() !== "production") return errors;

  for (const { name, minLength, alternatives } of REQUIRED_IN_PRODUCTION) {
    const candidates = [name, ...(alternatives || [])];
    const value = candidates.map((n) => env[n]?.trim()).find((v) => Boolean(v));
    if (!value) {
      errors.push(`${candidates.join(" or ")} must be set`);
      continue;
    }
    if (minLength && value.length < minLength) {
      errors.push(`${name} must be at least ${minLength} characters`);
    }
  }

  const jwt = (env.JWT_SECRET || env.AUTH_SECRET)?.trim();
  const sso = (env.EDUPYE_SSO_SECRET || env.CROSS_MODULE_SSO_SECRET)?.trim();
  if (jwt && sso && jwt === sso) {
    errors.push("JWT_SECRET and EDUPYE_SSO_SECRET must be different values");
  }

  for (const flag of FORBIDDEN_TRUE_IN_PRODUCTION) {
    if ((env[flag] || "").trim().toLowerCase() === "true") {
      errors.push(`${flag} must not be "true" in production`);
    }
  }

  const cors = (env.ALLOWED_CORS_ORIGINS || "").split(/[,\s]+/).filter(Boolean);
  if (cors.includes("*")) {
    errors.push('ALLOWED_CORS_ORIGINS must not contain "*" in production');
  }

  return errors;
}

/**
 * Validates configuration at startup. In production, any error stops the process
 * before it begins serving traffic.
 */
export function validateEnvironmentOnStartup(): void {
  const mode = getRuntimeMode();
  const errors = collectConfigurationErrors();

  if (errors.length > 0) {
    const detail = errors.map((e) => `  - ${e}`).join("\n");
    throw new Error(`FATAL CONFIGURATION (NODE_ENV=${mode}): refusing to start.\n${detail}`);
  }

  if (mode === "production") {
    const missing = RECOMMENDED_IN_PRODUCTION.filter((n) => !process.env[n]?.trim());
    if (missing.length > 0) {
      console.warn(`Configuration warning: recommended variables not set: ${missing.join(", ")}`);
    }
  } else {
    console.warn(
      `Running in ${mode} mode: development fallbacks are enabled. Never use this mode on a public server.`
    );
  }
}
