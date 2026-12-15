/**
 * Owner decision (2026-12-14): admin accounts work only in the EduPye admin application, and the
 * EduPye learner / teacher app has no admin powers.
 *
 * - EduPye sign-in (email + password, Google) refuses admin accounts.
 * - EduPye session middleware refuses admin tokens, so admins cannot act as teachers or students.
 * - The admin sign-in branch of /api/auth/login accepts admin accounts only.
 * - /api/auth/me stays shared (the admin application uses it).
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";
import { startTestEnvironment, stopTestEnvironment, clearDatabase, uniqueEmail } from "./setup";
import User, { IUser } from "../../models/User";
import TuitionProgram from "../../models/TuitionProgram";
import { generateSessionToken } from "../../utils/token";
import { hashPassword } from "../../utils/password";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";
import { isAdminAccount } from "../../utils/admin_roles";

let app: Express;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const PASSWORD = "Str0ng!Passw0rd";

async function createAccount(overrides: Record<string, unknown> = {}): Promise<IUser> {
  const userType = (overrides.userType as string) || "student";
  return (await User.create({
    email: uniqueEmail(userType),
    name: "Test User",
    userType,
    activeRole: userType,
    roles: [userType],
    password: await hashPassword(PASSWORD),
    ...overrides,
  } as any)) as unknown as IUser;
}

const createAdmin = (adminRole: string) =>
  createAccount({ role: adminRole, adminRole, tokenVersion: 0, status: "Active", username: `adm${Date.now()}${Math.random().toString(36).slice(2, 6)}` });

before(async () => {
  app = await startTestEnvironment();
});
after(async () => {
  await stopTestEnvironment();
});
beforeEach(async () => {
  await clearDatabase();
});

describe("Admin accounts are refused by the EduPye app", () => {
  it("recognises every admin-application role, and never a learner or teacher", () => {
    for (const adminRole of ["Super Admin", "Admin", "Tuition Operations Admin", "Staff"]) {
      assert.equal(isAdminAccount({ adminRole }), true, adminRole);
    }
    assert.equal(isAdminAccount({ role: "Super Admin" }), true, "legacy role field");
    for (const role of ["student", "teacher", "user", "institution", undefined]) {
      assert.equal(isAdminAccount({ role, adminRole: null }), false, String(role));
    }
  });

  it("refuses an admin account at EduPye email + password sign-in", async () => {
    for (const role of ["Super Admin", "Admin", "Tuition Operations Admin", "Staff"]) {
      const admin = await createAdmin(role);
      const res = await request(app).post("/api/auth/login").send({ email: admin.email, password: PASSWORD });
      assert.equal(res.status, 403, `${role}: ${res.text}`);
      assert.match(res.body.message, /admin application/i);
    }
  });

  it("refuses an admin account at EduPye Google sign-in", async () => {
    const admin = await createAdmin("Admin");
    const res = await request(app).post("/api/auth/google").send({ credential: `test-mock-google-token:${admin.email}` });
    assert.equal(res.status, 403, res.text);
    assert.match(res.body.message, /admin application/i);
  });

  it("refuses an archived or locked account at EduPye Google sign-in", async () => {
    for (const status of ["archived", "Locked", "inactive"]) {
      const learner = await createAccount({ status });
      const res = await request(app).post("/api/auth/google").send({ credential: `test-mock-google-token:${learner.email}` });
      assert.equal(res.status, 403, `${status}: ${res.text}`);
    }
  });

  it("still lets learners sign in with email + password and Google", async () => {
    const learner = await createAccount();
    const pw = await request(app).post("/api/auth/login").send({ email: learner.email, password: PASSWORD });
    assert.equal(pw.status, 200, pw.text);
    const google = await request(app).post("/api/auth/google").send({ credential: `test-mock-google-token:${learner.email}` });
    assert.equal(google.status, 200, google.text);
  });

  it("refuses admin tokens (admin-app or EduPye format) on EduPye app routes", async () => {
    const admin = await createAdmin("Super Admin");
    for (const token of [generateAdminToken(admin), generateSessionToken(admin)]) {
      for (const path of ["/api/tuition/programs", "/api/tuition/my-schedule", "/api/live-classes"]) {
        const res = await request(app).get(path).set(bearer(token));
        assert.equal(res.status, 401, `${path}: ${res.status}`);
      }
    }
  });

  it("does not let an admin act as a teacher in a tuition programme", async () => {
    const admin = await createAdmin("Admin");
    const program = await TuitionProgram.create({ title: "Maths", code: "PRG-BND1", subject: "Maths", grade: "Class 10", status: "active" } as any);
    const roster = await request(app).get(`/api/tuition/programs/${program._id}/roster`).set(bearer(generateAdminToken(admin)));
    assert.equal(roster.status, 401);
    const schedule = await request(app)
      .patch(`/api/tuition/programs/${program._id}/schedule`)
      .set(bearer(generateAdminToken(admin)))
      .send({ slots: [] });
    assert.equal(schedule.status, 401);
  });

  it("has no teacher-side programme creation (programmes are created in the admin application)", async () => {
    const teacher = await createAccount({ userType: "teacher" });
    const res = await request(app).post("/api/tuition/programs").set(bearer(generateSessionToken(teacher))).send({ title: "Mine", subject: "Maths" });
    assert.equal(res.status, 404);
    assert.equal(await TuitionProgram.countDocuments({}), 0);
  });

  it("keeps /api/auth/me working for admin-application tokens", async () => {
    const admin = await createAdmin("Admin");
    const res = await request(app).get("/api/auth/me").set(bearer(generateAdminToken(admin)));
    assert.equal(res.status, 200, res.text);
  });
});

describe("The admin sign-in branch accepts admin accounts only", () => {
  it("refuses a learner or teacher on the admin sign-in branch", async () => {
    for (const userType of ["student", "teacher"]) {
      const user = await createAccount({ userType, username: `u${userType}${Date.now()}` });
      const res = await request(app).post("/api/auth/login").send({ username: user.username, password: PASSWORD });
      assert.equal(res.status, 403, `${userType}: ${res.text}`);
      assert.equal(res.body.token, undefined);
    }
  });

  it("still signs in an admin account on the admin sign-in branch", async () => {
    const admin = await createAdmin("Admin");
    const res = await request(app).post("/api/auth/login").send({ username: admin.username, password: PASSWORD, selectedRole: "Admin" });
    assert.equal(res.status, 200, res.text);
    assert.ok(res.body.token);
  });
});
