import crypto from "node:crypto";

const generated = new Map<string, string>();

/**
 * Outside production, a missing signing secret is replaced by a random value created once per process
 * (never a hard-coded string, which anyone could use to forge tokens on a non-production deployment).
 * Tokens signed with it stop working when the process restarts; set the variable in .env to keep them.
 */
export function devOnlySecret(name: string): string {
  let value = generated.get(name);
  if (!value) {
    value = crypto.randomBytes(48).toString("hex");
    generated.set(name, value);
    console.warn(
      `[config] ${name} is not set; using a random secret for this process only. Set it in .env to keep sessions across restarts.`
    );
  }
  return value;
}
