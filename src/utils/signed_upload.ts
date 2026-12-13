import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * S-12: uploaded files are no longer publicly readable.
 *
 * Stored URLs stay as plain `/uploads/...` paths (backward compatible). Whenever an API
 * response carries such a path, it is rewritten into a short-lived signed link
 * (`?exp=<unix seconds>&sig=<hmac>`). The static file handler only serves a file when the
 * signature is valid and unexpired. Because only authorised endpoints return these paths,
 * only users who were allowed to see the record can open the file, and leaked links expire.
 *
 * Site CMS images (`/uploads/cms/...`) stay public: they are shown on public marketing pages.
 */

export const PUBLIC_UPLOAD_PREFIXES = ["cms/"];

const DEFAULT_TTL_SECONDS = 60 * 60; // 1 hour

const getTtlSeconds = (): number => {
  const configured = Number(process.env.UPLOAD_LINK_TTL_SECONDS);
  return Number.isFinite(configured) && configured >= 60 ? Math.floor(configured) : DEFAULT_TTL_SECONDS;
};

let cachedKey: { source: string; key: Buffer } | null = null;
const getSigningKey = (): Buffer => {
  const source = (process.env.UPLOAD_LINK_SECRET || process.env.JWT_SECRET || process.env.AUTH_SECRET || "").trim();
  if (!source) throw new Error("Upload link signing secret is not configured");
  if (!cachedKey || cachedKey.source !== source) {
    // Derive a dedicated key so upload signatures can never be confused with JWT signatures.
    cachedKey = { source, key: crypto.createHmac("sha256", source).update("edupye-upload-links-v1").digest() };
  }
  return cachedKey.key;
};

const computeSignature = (relativePath: string, exp: number): string =>
  crypto.createHmac("sha256", getSigningKey()).update(`${relativePath}\n${exp}`).digest("hex");

/** Normalised path below /uploads, e.g. "tuition_media/a.pdf". Returns null for traversal attempts. */
const normaliseRelativePath = (value: string): string | null => {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  const trimmed = decoded.replace(/^\/+/, "");
  if (!trimmed || trimmed.split("/").some((segment) => segment === ".." || segment === ".")) return null;
  if (trimmed.includes("\\") || trimmed.includes("\0")) return null;
  return trimmed;
};

export const isPublicUploadPath = (relativePath: string): boolean =>
  PUBLIC_UPLOAD_PREFIXES.some((prefix) => relativePath.startsWith(prefix));

/** Returns `/uploads/<path>?exp=..&sig=..` (public paths are returned unchanged). */
export const signUploadUrl = (uploadUrl: string, nowMs: number = Date.now()): string => {
  const match = /^\/uploads\/([^?#]+)$/.exec(uploadUrl);
  if (!match) return uploadUrl;
  const relativePath = normaliseRelativePath(match[1]);
  if (!relativePath || isPublicUploadPath(relativePath)) return uploadUrl;
  const exp = Math.floor(nowMs / 1000) + getTtlSeconds();
  return `${uploadUrl}?exp=${exp}&sig=${computeSignature(relativePath, exp)}`;
};

export const verifyUploadSignature = (
  requestPath: string,
  exp: unknown,
  sig: unknown,
  nowMs: number = Date.now()
): boolean => {
  const relativePath = normaliseRelativePath(requestPath);
  if (!relativePath) return false;
  if (typeof exp !== "string" || typeof sig !== "string" || !/^\d{1,12}$/.test(exp) || !/^[a-f0-9]{64}$/.test(sig)) {
    return false;
  }
  const expiry = Number(exp);
  if (expiry * 1000 < nowMs) return false;
  const expected = Buffer.from(computeSignature(relativePath, expiry), "hex");
  const provided = Buffer.from(sig, "hex");
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
};

// `/uploads/<path>` not already followed by a query string. Path chars match what multer filenames produce.
const UPLOAD_PATH_IN_TEXT = /(?<![A-Za-z0-9_])\/uploads\/((?:[A-Za-z0-9._~%-]+\/)*[A-Za-z0-9._~%-]+)(?![A-Za-z0-9._~%/?-])/g;

/** Signs every `/uploads/...` path found inside a JSON-serialisable value. */
export const signUploadUrlsInBody = <T>(body: T): T => {
  if (body === null || body === undefined) return body;
  let text: string | undefined;
  try {
    text = JSON.stringify(body);
  } catch {
    return body;
  }
  if (typeof text !== "string" || !text.includes("/uploads/")) return body;
  const nowMs = Date.now();
  const rewritten = text.replace(UPLOAD_PATH_IN_TEXT, (full) => signUploadUrl(full, nowMs));
  return rewritten === text ? body : (JSON.parse(rewritten) as T);
};

const SIGNED_QUERY_IN_TEXT = /(\/uploads\/[^\s"'?#<>]+)\?exp=\d+&sig=[a-fA-F0-9]+/g;

const stripSignatures = (value: unknown, depth = 0): unknown => {
  if (depth > 20) return value;
  if (typeof value === "string") {
    return value.includes("/uploads/") ? value.replace(SIGNED_QUERY_IN_TEXT, "$1") : value;
  }
  if (Array.isArray(value)) return value.map((item) => stripSignatures(item, depth + 1));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = stripSignatures(item, depth + 1);
    return out;
  }
  return value;
};

/**
 * Request middleware: when the frontend sends a signed link back (e.g. saving a lesson that
 * already has an attachment), store the plain path so saved records never hold expiring links.
 */
export const stripSignedUploadLinksFromBody = (req: Request, _res: Response, next: NextFunction) => {
  if (req.body && typeof req.body === "object") {
    req.body = stripSignatures(req.body);
  }
  next();
};

/** Guards the `/uploads` static handler: public prefixes pass; everything else needs a valid signature. */
export const requireSignedUploadAccess = (req: Request, res: Response, next: NextFunction) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.status(405).end();
    return;
  }
  const relativePath = normaliseRelativePath(req.path);
  if (!relativePath) {
    res.status(404).end();
    return;
  }
  if (isPublicUploadPath(relativePath)) return next();

  if (!verifyUploadSignature(req.path, req.query.exp, req.query.sig)) {
    res.status(403).json({
      success: false,
      code: "UPLOAD_LINK_INVALID",
      message: "This file link has expired or is not valid. Please reopen it from the app.",
    });
    return;
  }
  res.setHeader("Cache-Control", "private, max-age=300");
  next();
};
