/**
 * Safety guard for developer verification / seed scripts (audit §7).
 *
 * Importing this module first in a script stops it when MONGODB_URI points at a
 * non-local database, so a script run with a production .env can never write test
 * data into production. To run a script against a remote database deliberately
 * (for example to seed the real exam catalogue), set ALLOW_SCRIPT_ON_REMOTE_DB=yes.
 *
 * The connection string itself is never printed.
 */
import "dotenv/config";

const uri = (process.env.MONGODB_URI || "").trim();
const hostPart = (uri.replace(/^[a-z+]+:\/\//i, "").split("@").pop() || "").split("/")[0];
const isLocal = !uri || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(,|$)/i.test(hostPart);

if (!isLocal && process.env.ALLOW_SCRIPT_ON_REMOTE_DB !== "yes") {
  console.error(
    "Refusing to run: MONGODB_URI points at a non-local database. " +
      "This is a developer script. Set ALLOW_SCRIPT_ON_REMOTE_DB=yes only if you really mean to run it there."
  );
  process.exit(1);
}

export {};
