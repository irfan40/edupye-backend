/**
 * Admin Phase 1: security regression tests for the admin-audit findings.
 *  - S-02: admin-created students never get a shared default password.
 *  - S-03: user removal archives; only a Super Admin deletes permanently; admin accounts are protected.
 *  - S-04: module permissions are enforced on the server.
 *
 * Run: npm test
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";
import bcrypt from "bcryptjs";

import { startTestEnvironment, stopTestEnvironment, clearDatabase, uniqueEmail } from "./setup";
import User, { IUser } from "../../models/User";
import TuitionProgram from "../../models/TuitionProgram";
import TuitionRequest from "../../models/TuitionRequest";
import AuditLog from "../../models/AuditLog";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";
import { capturedMail } from "../../services/mail_service";

let app: Express;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const flush = () => new Promise((resolve) => setImmediate(resolve));
const TEST_PASSWORD = "Phase1-test-9x"; // credential-scan: allow (in-memory test DB only)

type AdminRole = "Super Admin" | "Admin" | "Tuition Operations Admin" | "Staff";

async function createUser(overrides: Record<string, unknown> = {}): Promise<IUser> {
  const userType = (overrides.userType as string) || "student";
  return (await User.create({
    email: uniqueEmail(userType),
    name: "Test User",
    userType,
    activeRole: userType,
    roles: [userType],
    ...overrides,
  } as any)) as unknown as IUser;
}

async function createAdmin(adminRole: AdminRole, overrides: Record<string, unknown> = {}) {
  const hash = await bcrypt.hash(TEST_PASSWORD, 4);
  const user = await createUser({
    role: adminRole,
    adminRole,
    tokenVersion: 0,
    status: "Active",
    username: `${adminRole.replace(/\s+/g, "").toLowerCase()}${Date.now()}${Math.floor(Math.random() * 1000)}`,
    password: hash,
    passwordHash: hash,
    ...overrides,
  });
  return { user, token: generateAdminToken(user) };
}

before(async () => {
  app = await startTestEnvironment();
});
after(async () => {
  await stopTestEnvironment();
});
beforeEach(async () => {
  await clearDatabase();
  capturedMail.length = 0;
});

// ---------------------------------------------------------------------------
describe("S-02: admin-created students", () => {
  it("never stores a shared default password; the password is random and hashed", async () => {
    const { token } = await createAdmin("Tuition Operations Admin");
    const emails = [uniqueEmail("s02a"), uniqueEmail("s02b")];
    for (const email of emails) {
      const res = await request(app).post("/api/admin/tuition/students").set(bearer(token)).send({ name: "Asha Student", email });
      assert.equal(res.status, 201, res.text);
    }
    const [a, b] = await Promise.all(emails.map((email) => User.findOne({ email }).lean()));
    for (const u of [a, b]) {
      assert.ok(u?.password && String(u.password).startsWith("$2"), "password must be a bcrypt hash");
    }
    assert.notEqual(a!.password, b!.password);
  });

  it("e-mails a one-time setup link and does not return a password when the student has an e-mail", async () => {
    const { token } = await createAdmin("Tuition Operations Admin");
    const email = uniqueEmail("s02link");
    const res = await request(app).post("/api/admin/tuition/students").set(bearer(token)).send({ name: "Link Student", email });
    await flush();
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.setupLinkSent, true);
    assert.equal(res.body.temporaryPassword, undefined);
    const mail = capturedMail.find((m) => m.to === email);
    assert.ok(mail, "setup e-mail should be sent");
    assert.match(mail!.text, /reset-password\?token=/);
  });

  it("returns a one-time temporary password only for phone-only admissions, and it works", async () => {
    const { token } = await createAdmin("Tuition Operations Admin");
    const res = await request(app).post("/api/admin/tuition/students").set(bearer(token)).send({ name: "Phone Student", phone: "9876543210" });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.setupLinkSent, false);
    assert.equal(typeof res.body.temporaryPassword, "string");
    const stored = await User.findById(res.body.student.id).lean();
    assert.ok(await bcrypt.compare(res.body.temporaryPassword, String(stored!.password)));
  });

  it("rejects an admin-supplied password that fails the policy, and hashes a valid one", async () => {
    const { token } = await createAdmin("Admin");
    const weak = await request(app).post("/api/admin/tuition/students").set(bearer(token)).send({ name: "Weak", email: uniqueEmail("weak"), password: "short" });
    assert.equal(weak.status, 400);

    const email = uniqueEmail("strong");
    const ok = await request(app).post("/api/admin/tuition/students").set(bearer(token)).send({ name: "Strong", email, password: TEST_PASSWORD });
    assert.equal(ok.status, 201, ok.text);
    assert.equal(ok.body.temporaryPassword, undefined);
    const stored = await User.findOne({ email }).lean();
    assert.notEqual(stored!.password, TEST_PASSWORD);
    assert.ok(await bcrypt.compare(TEST_PASSWORD, String(stored!.password)));
  });
});

// ---------------------------------------------------------------------------
describe("S-03: user removal (archive; permanent delete is Super Admin only)", () => {
  it("Tuition Ops and Admin can no longer delete a Super Admin or any admin/staff account", async () => {
    const superAdmin = await createAdmin("Super Admin");
    const otherAdmin = await createAdmin("Admin");
    const staff = await createAdmin("Staff");
    for (const actor of [await createAdmin("Tuition Operations Admin"), await createAdmin("Admin")]) {
      for (const target of [superAdmin.user, otherAdmin.user, staff.user]) {
        for (const [method, path] of [
          ["delete", `/api/admin/tuition/users/${target._id}`],
          ["patch", `/api/admin/tuition/users/${target._id}/revoke`],
          ["patch", `/api/admin/tuition/users/${target._id}/restore`],
        ] as const) {
          const res = await (request(app) as any)[method](path).set(bearer(actor.token));
          assert.equal(res.status, 403, `${method} ${path}: ${res.text}`);
        }
      }
    }
    assert.ok(await User.findById(superAdmin.user._id), "Super Admin must still exist");
    assert.equal((await User.findById(otherAdmin.user._id).lean())!.status, "Active");
  });

  it("DELETE archives a student: blocked from sign-in and sessions, removed from rosters, records kept", async () => {
    const { token } = await createAdmin("Tuition Operations Admin");
    const hash = await bcrypt.hash(TEST_PASSWORD, 4);
    const student = await createUser({ password: hash, passwordHash: hash, studentCode: "STU-ARCH01" });
    const program = await TuitionProgram.create({
      title: "Physics", code: "PRG-ARCH01", subject: "Physics", grade: "Class 12", enrolledStudentIds: [student._id],
    } as any);
    await TuitionRequest.create({ studentId: student._id, subject: "Physics", classLevel: "Class 12", classFormat: "group", teachingMode: "online", curriculum: "CBSE", status: "enrolled" } as any);

    const before = await request(app).post("/api/auth/login").send({ email: student.email, password: TEST_PASSWORD });
    assert.equal(before.status, 200, before.text);

    const res = await request(app).delete(`/api/admin/tuition/users/${student._id}`).set(bearer(token));
    assert.equal(res.status, 200, res.text);

    const stored = await User.findById(student._id).lean();
    assert.ok(stored, "archived account is not deleted");
    assert.equal(stored!.status, "Archived");
    assert.ok(stored!.archivedAt);
    assert.equal(await TuitionRequest.countDocuments({ studentId: student._id }), 1, "tuition history kept");
    const prog = await TuitionProgram.findById(program._id).lean();
    assert.equal(prog!.enrolledStudentIds.length, 0);

    const login = await request(app).post("/api/auth/login").send({ email: student.email, password: TEST_PASSWORD });
    assert.equal(login.status, 403);
    if (before.body.token) {
      const me = await request(app).get("/api/auth/me").set(bearer(before.body.token));
      assert.notEqual(me.status, 200, "existing session must end");
    }

    const again = await request(app).delete(`/api/admin/tuition/users/${student._id}`).set(bearer(token));
    assert.equal(again.status, 409);
  });

  it("restore un-archives the account", async () => {
    const { token } = await createAdmin("Admin");
    const student = await createUser({ studentCode: "STU-ARCH02" });
    await request(app).delete(`/api/admin/tuition/users/${student._id}`).set(bearer(token)).expect(200);
    const res = await request(app).patch(`/api/admin/tuition/users/${student._id}/restore`).set(bearer(token));
    assert.equal(res.status, 200, res.text);
    const stored = await User.findById(student._id).lean();
    assert.equal(stored!.status, "Active");
    assert.equal(stored!.archivedAt, null);
  });

  it("permanent delete: Super Admin only, and only after archiving", async () => {
    const admin = await createAdmin("Admin");
    const tuitionOps = await createAdmin("Tuition Operations Admin");
    const superAdmin = await createAdmin("Super Admin");
    const student = await createUser();

    for (const actor of [admin, tuitionOps]) {
      const res = await request(app).delete(`/api/admin/tuition/users/${student._id}/permanent`).set(bearer(actor.token));
      assert.equal(res.status, 403);
    }
    const notArchived = await request(app).delete(`/api/admin/tuition/users/${student._id}/permanent`).set(bearer(superAdmin.token));
    assert.equal(notArchived.status, 409);

    await request(app).delete(`/api/admin/tuition/users/${student._id}`).set(bearer(superAdmin.token)).expect(200);
    const res = await request(app).delete(`/api/admin/tuition/users/${student._id}/permanent`).set(bearer(superAdmin.token));
    assert.equal(res.status, 200, res.text);
    assert.equal(await User.findById(student._id), null);

    const selfDelete = await request(app).delete(`/api/admin/tuition/users/${superAdmin.user._id}/permanent`).set(bearer(superAdmin.token));
    assert.equal(selfDelete.status, 403);

    for (let i = 0; i < 20 && !(await AuditLog.findOne({ action: "admin.tuition_user_deleted_permanently" })); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(await AuditLog.findOne({ action: "admin.tuition_user_deleted_permanently" }), "permanent delete is audited");
  });

  it("user management: an Admin's delete archives their staff account; a Super Admin's delete is permanent", async () => {
    const admin = await createAdmin("Admin");
    const superAdmin = await createAdmin("Super Admin");
    const staffA = await createAdmin("Staff", { createdBy: admin.user._id, assignedAdminId: String(admin.user._id) });
    const staffB = await createAdmin("Staff");

    const byAdmin = await request(app).delete(`/api/users/${staffA.user._id}`).set(bearer(admin.token));
    assert.equal(byAdmin.status, 200, byAdmin.text);
    assert.equal(byAdmin.body.archived, true);
    assert.equal((await User.findById(staffA.user._id).lean())!.status, "Archived");

    const staffLogin = await request(app).post("/api/auth/staff/login").send({ username: staffA.user.username, password: TEST_PASSWORD });
    assert.equal(staffLogin.status, 403, "archived staff cannot sign in to the admin app");
    const staffSession = await request(app).get("/api/tasks").set(bearer(staffA.token));
    assert.equal(staffSession.status, 403, "archived staff sessions end");
    assert.match(staffSession.body.message, /not active/);

    const bySuper = await request(app).delete(`/api/users/${staffB.user._id}`).set(bearer(superAdmin.token));
    assert.equal(bySuper.status, 200, bySuper.text);
    assert.equal(await User.findById(staffB.user._id), null);
  });

  it("archived admin accounts cannot use any admin login", async () => {
    for (const [role, path] of [
      ["Super Admin", "/api/auth/super-admin/login"],
      ["Admin", "/api/auth/admin/login"],
      ["Tuition Operations Admin", "/api/auth/tuition-admin/login"],
      ["Staff", "/api/auth/staff/login"],
    ] as const) {
      const { user } = await createAdmin(role, { status: "Archived" });
      const res = await request(app).post(path).send({ username: user.username, password: TEST_PASSWORD });
      assert.equal(res.status, 403, `${path}: ${res.text}`);
    }
  });
});

// ---------------------------------------------------------------------------
describe("S-04: module permissions enforced on the server", () => {
  it("an Admin limited to the Dashboard cannot call Academy, CMS or user-management APIs", async () => {
    const { token } = await createAdmin("Admin", { allowedModules: [1] });
    for (const [method, path] of [
      ["get", "/api/admin/tuition/students"],
      ["get", "/api/admin/cms"],
      ["get", "/api/users"],
      ["get", "/api/platform/candidates"],
    ] as const) {
      const res = await (request(app) as any)[method](path).set(bearer(token));
      assert.equal(res.status, 403, `${method} ${path}: ${res.text}`);
    }
    const allowed = await request(app).get("/api/admin/edupye-analytics").set(bearer(token));
    assert.equal(allowed.status, 200, allowed.text);
  });

  it("a Tuition Ops admin without EduPye Academy in their list is refused; with it, allowed", async () => {
    const without = await createAdmin("Tuition Operations Admin", { allowedModules: [1, 2] });
    assert.equal((await request(app).get("/api/admin/tuition/students").set(bearer(without.token))).status, 403);

    const withModule = await createAdmin("Tuition Operations Admin", { allowedModules: [1, 33] });
    assert.equal((await request(app).get("/api/admin/tuition/students").set(bearer(withModule.token))).status, 200);

    const defaults = await createAdmin("Tuition Operations Admin");
    assert.equal((await request(app).get("/api/admin/tuition/students").set(bearer(defaults.token))).status, 200);
  });

  it("Super Admin and Admins without a module list keep full access", async () => {
    for (const role of ["Super Admin", "Admin"] as const) {
      const { token } = await createAdmin(role);
      for (const path of ["/api/admin/tuition/students", "/api/admin/cms", "/api/users"]) {
        const res = await request(app).get(path).set(bearer(token));
        assert.equal(res.status, 200, `${role} ${path}: ${res.text}`);
      }
    }
  });

  it("unauthenticated requests still get 401, not 403", async () => {
    for (const path of ["/api/admin/tuition/students", "/api/admin/cms", "/api/users", "/api/platform/candidates"]) {
      assert.equal((await request(app).get(path)).status, 401, path);
    }
  });
});
