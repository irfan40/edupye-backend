/**
 * S-09: one-off command to create the first Super Admin account.
 *
 * Usage (the database comes from MONGODB_URI in .env):
 *   npm run admin:create-super-admin -- --email you@example.com --username yourname --name "Your Name"
 *
 * The password is never taken from the command line (it would be kept in shell history).
 * It is asked for twice without being shown, or read from standard input with --password-stdin:
 *   printf '%s' "$PASSWORD" | npm run admin:create-super-admin -- ... --password-stdin
 *
 * When a Super Admin already exists the command refuses, unless --allow-additional is given.
 */
import "dotenv/config";
import readline from "readline";
import { parseArgs } from "util";
import mongoose from "mongoose";
import { createSuperAdmin, SuperAdminBootstrapError } from "../services/super_admin_bootstrap";

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

/** Reads one line from the terminal without echoing it. */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const output = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    let prompted = false;
    output._writeToOutput = (s: string) => {
      if (!prompted) {
        output.output.write(s);
        prompted = true;
      }
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      email: { type: "string" },
      username: { type: "string" },
      name: { type: "string" },
      "password-stdin": { type: "boolean", default: false },
      "allow-additional": { type: "boolean", default: false },
    },
    strict: true,
  });

  if (!values.email || !values.username || !values.name) {
    fail("--email, --username and --name are required.");
  }

  let password: string;
  if (values["password-stdin"]) {
    password = await readStdin();
  } else {
    if (!process.stdin.isTTY) fail("No terminal for the password prompt; use --password-stdin.");
    password = await askHidden("Password: ");
    const again = await askHidden("Repeat password: ");
    if (password !== again) fail("The passwords do not match.");
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) fail("MONGODB_URI is not set.");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });

  try {
    const created = await createSuperAdmin({
      email: values.email,
      username: values.username,
      displayName: values.name,
      password,
      allowAdditional: values["allow-additional"],
    });
    console.log(`Super Admin created: ${created.username} (${created.userId}). Sign in at the admin app's /super-admin/login.`);
  } catch (err) {
    if (err instanceof SuperAdminBootstrapError) fail(err.message);
    throw err;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error("Error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
