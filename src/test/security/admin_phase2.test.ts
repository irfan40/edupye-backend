/**
 * Admin Phase 2: backend changes behind the admin app clean-up.
 *  - I-1: the dashboard figures are served to every admin role that holds the Dashboard module.
 *  - S-09: the first Super Admin is created by a command, never from code or a seed.
 *
 * Run: npm test
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import { spawn } from "child_process";

/** Runs a command without blocking the event loop (the in-memory MongoDB is served from this process). */
function runCommand(args: string[], options: { cwd: string; input?: string; env: NodeJS.ProcessEnv }): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: options.cwd, env: options.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 60000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(options.input ?? "");
  });
}
import request from "supertest";
import type { Express } from "express";
import bcrypt from "bcryptjs";

import { startTestEnvironment, stopTestEnvironment, clearDatabase, uniqueEmail } from "./setup";
import User, { IUser } from "../../models/User";
import AuditLog from "../../models/AuditLog";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";
import { createSuperAdmin, SuperAdminBootstrapError } from "../../services/super_admin_bootstrap";

let app: Express;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const VALID_PASSWORD = "Bootstrap-test-7q"; // credential-scan: allow (in-memory test DB only)

async function createAdmin(adminRole: string, overrides: Record<string, unknown> = {}): Promise<IUser> {
  return (await User.create({
    email: uniqueEmail("admin"),
    name: "Admin",
    role: adminRole,
    adminRole,
    status: "Active",
    tokenVersion: 0,
    ...overrides,
  } as any)) as unknown as IUser;
}

before(async () => {
  app = await startTestEnvironment();
});
after(async () => {
  await stopTestEnvironment();
});
beforeEach(async () => {
  await clearDatabase();
});

describe("I-1: dashboard figures", () => {
  it("are returned to Super Admin, Admin and Tuition Ops, and contain no derived placeholder fields", async () => {
    for (const role of ["Super Admin", "Admin", "Tuition Operations Admin"]) {
      const admin = await createAdmin(role);
      const res = await request(app).get("/api/admin/edupye-analytics").set(bearer(generateAdminToken(admin)));
      assert.equal(res.status, 200, `${role}: ${res.text}`);
      assert.equal(typeof res.body.data.totalStudents, "number");
      assert.equal("activeLiveSessions" in res.body.data, false);
    }
  });

  it("never count or list admin/staff accounts as students or teachers", async () => {
    const superAdmin = await createAdmin("Super Admin");
    await createAdmin("Staff");
    await User.create({ email: uniqueEmail("student"), name: "Real Student", userType: "student", activeRole: "student", roles: ["student"] } as any);
    const token = generateAdminToken(superAdmin);

    const analytics = await request(app).get("/api/admin/edupye-analytics").set(bearer(token));
    assert.equal(analytics.status, 200, analytics.text);
    assert.equal(analytics.body.data.totalStudents, 1);
    assert.equal(analytics.body.data.totalTeachers, 0);

    const students = await request(app).get("/api/admin/tuition/students").set(bearer(token));
    assert.equal(students.status, 200, students.text);
    const list = students.body.students || students.body.data || [];
    assert.equal(list.length, 1, JSON.stringify(list.map((s: any) => s.email)));
  });

  it("require a session and the Dashboard module", async () => {
    assert.equal((await request(app).get("/api/admin/edupye-analytics")).status, 401);
    const limited = await createAdmin("Tuition Operations Admin", { allowedModules: [33] });
    const res = await request(app).get("/api/admin/edupye-analytics").set(bearer(generateAdminToken(limited)));
    assert.equal(res.status, 403);
  });
});

describe("S-09: Super Admin bootstrap", () => {
  it("creates a hashed, active Super Admin who can sign in, and records it in the audit log", async () => {
    const email = uniqueEmail("sa");
    const created = await createSuperAdmin({ email, username: "first.admin", displayName: "First Admin", password: VALID_PASSWORD });
    assert.match(created.userId, /^SA-\d{3}$/);

    const stored = await User.findOne({ email }).lean();
    assert.equal(stored!.adminRole, "Super Admin");
    assert.equal(stored!.status, "Active");
    assert.ok(String(stored!.password).startsWith("$2"));
    assert.ok(await bcrypt.compare(VALID_PASSWORD, String(stored!.password)));

    const login = await request(app).post("/api/auth/super-admin/login").send({ username: "first.admin", password: VALID_PASSWORD });
    assert.equal(login.status, 200, login.text);
    assert.ok(await AuditLog.findOne({ action: "admin.super_admin_created" }));
  });

  it("refuses a second Super Admin unless allowAdditional is set, and never modifies existing accounts", async () => {
    await createSuperAdmin({ email: uniqueEmail("sa1"), username: "admin.one", displayName: "One", password: VALID_PASSWORD });
    await assert.rejects(
      createSuperAdmin({ email: uniqueEmail("sa2"), username: "admin.two", displayName: "Two", password: VALID_PASSWORD }),
      SuperAdminBootstrapError
    );
    const student = await User.create({ email: uniqueEmail("student"), name: "Student", username: "taken.name" } as any);
    await assert.rejects(
      createSuperAdmin({ email: uniqueEmail("sa3"), username: "taken.name", displayName: "Three", password: VALID_PASSWORD, allowAdditional: true }),
      /already exists/
    );
    assert.equal((await User.findById(student._id).lean())!.adminRole ?? null, null);
    await createSuperAdmin({ email: uniqueEmail("sa4"), username: "admin.four", displayName: "Four", password: VALID_PASSWORD, allowAdditional: true });
    assert.equal(await User.countDocuments({ adminRole: "Super Admin" }), 2);
  });

  it("enforces the password policy and validates the e-mail and username", async () => {
    await assert.rejects(createSuperAdmin({ email: uniqueEmail("w"), username: "weak.pw", displayName: "Weak", password: "short" }), SuperAdminBootstrapError);
    await assert.rejects(createSuperAdmin({ email: "not-an-email", username: "bad.email", displayName: "Bad", password: VALID_PASSWORD }), SuperAdminBootstrapError);
    await assert.rejects(createSuperAdmin({ email: uniqueEmail("u"), username: "No Spaces!", displayName: "Bad", password: VALID_PASSWORD }), SuperAdminBootstrapError);
    assert.equal(await User.countDocuments({}), 0);
  });

  it("the command reads the password from stdin, never from its arguments", async () => {
    const backendRoot = path.resolve(__dirname, "../../..");
    const tsxCli = path.join(backendRoot, "node_modules", "tsx", "dist", "cli.mjs");
    const email = uniqueEmail("cli");
    const run = await runCommand(
      [tsxCli, "src/scripts/create_super_admin.ts", "--email", email, "--username", "cli.admin", "--name", "CLI Admin", "--password-stdin"],
      { cwd: backendRoot, input: VALID_PASSWORD, env: { ...process.env } }
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /Super Admin created: cli\.admin/);
    assert.ok(!run.stdout.includes(VALID_PASSWORD) && !run.stderr.includes(VALID_PASSWORD), "the password is never printed");
    const stored = await User.findOne({ email }).lean();
    assert.ok(await bcrypt.compare(VALID_PASSWORD, String(stored!.password)));

    const unknownFlag = await runCommand(
      [tsxCli, "src/scripts/create_super_admin.ts", "--email", uniqueEmail("x"), "--username", "x.admin", "--name", "X", "--password", VALID_PASSWORD],
      { cwd: backendRoot, env: { ...process.env } }
    );
    assert.notEqual(unknownFlag.status, 0, "a --password argument is rejected");
  });
});
