import type { Response } from "express";

/**
 * F-20: maps common error types to an HTTP status so client mistakes are not reported as 500.
 * - explicit err.statusCode / err.status (4xx or 5xx)
 * - Multer upload errors: 413 for size limit, 400 otherwise
 * - Mongoose ValidationError / CastError: 400
 * - Mongo duplicate key (11000): 409
 */
export function statusForError(err: any, fallback = 500): number {
  const explicit = Number(err?.statusCode || err?.status);
  if (explicit >= 400 && explicit < 600) return explicit;
  if (err?.name === "MulterError") return err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
  if (err?.name === "ValidationError" || err?.name === "CastError" || err?.name === "BSONError") return 400;
  if (err?.code === 11000) return 409;
  // Plain Error messages used across the services for ownership / lookup / id problems.
  const msg = String(err?.message || "");
  if (/^(Unauthorized|Forbidden)\b/i.test(msg)) return 403;
  if (/^Invalid\b.*\b(id|ids)\b/i.test(msg) || /must be a 24 character hex string/i.test(msg)) return 400;
  if (/\bnot found\b/i.test(msg)) return 404;
  return fallback;
}

/** A safe, readable message for validation-type errors (field names and allowed values only). */
export function clientErrorMessage(err: any): string {
  if (err?.name === "CastError") {
    return `Invalid value for ${err.path || "a field"}.`;
  }
  if (err?.name === "ValidationError" && err.errors) {
    const parts = Object.values(err.errors as Record<string, any>).map((e: any) => {
      if (e?.kind === "enum" && Array.isArray(e?.properties?.enumValues)) {
        return `${e.path} must be one of: ${e.properties.enumValues.join(", ")}`;
      }
      if (e?.name === "CastError") return `Invalid value for ${e.path}`;
      return e?.message || `Invalid ${e?.path}`;
    });
    return parts.length ? `${parts.join("; ")}.` : "Invalid input.";
  }
  if (err?.name === "MulterError") {
    return err.code === "LIMIT_FILE_SIZE" ? "The file is too large." : err.message || "Invalid upload.";
  }
  if (err?.code === 11000) return "A record with these details already exists.";
  return err?.message || "Bad request.";
}

/** Sends a JSON error with the mapped status; 5xx responses never include internal messages. */
export function sendError(res: Response, err: any, fallbackMessage: string, fallbackStatus = 500): void {
  const status = statusForError(err, fallbackStatus);
  const message = status >= 500 ? (err?.statusCode ? err.message : fallbackMessage) : clientErrorMessage(err);
  if (status >= 500 && !err?.statusCode) {
    console.error(fallbackMessage, err instanceof Error ? err.message : err);
  }
  res.status(status).json({ success: false, code: err?.code && typeof err.code === "string" ? err.code : undefined, message });
}
