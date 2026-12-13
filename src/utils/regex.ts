/**
 * Escapes user input before it is used in a RegExp or a MongoDB $regex, so it is matched
 * literally (no wildcard matching, no catastrophic-backtracking patterns: S-18).
 */
export const escapeRegex = (value: unknown): string =>
  String(value ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
