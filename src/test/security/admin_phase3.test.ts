/**
 * Admin Phase 3: account overview (student/teacher detail) and course-provider approval.
 *  - GET  /api/admin/tuition/users/:id/overview
 *  - GET  /api/admin/providers
 *  - PATCH /api/admin/providers/:id/approval
 *
 * Run: npm test
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";

import { startTestEnvironment, stopTestEnvironment, clearDatabase, uniqueEmail } from "./setup";
import User, { IUser } from "../../models/User";
import Course from "../../models/Course";
import PaymentSubmission from "../../models/PaymentSubmission";
import AuditLog from "../../models/AuditLog";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";
import { generateSessionToken } from "../../utils/token";

let app: Express;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Audit entries are written without blocking the response: wait for them (up to 3 s). */
async function waitForAudit(filter: Record<string, unknown>, count = 1): Promise<any> {
  for (let i = 0; i < 60; i++) {
    const n = await AuditLog.countDocuments(filter);
    if (n >= count) return AuditLog.findOne(filter).sort({ _id: -1 }).lean();
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}
const TEST_PASSWORD = "Phase3-test-9x"; // credential-scan: allow (in-memory test DB only)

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

async function draftCourse(providerId: mongoose.Types.ObjectId, price: number) {
  return Course.create({
    title: "Draft",
    slug: `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    description: "Draft course",
    provider: providerId,
    level: "Beginner",
    status: "draft",
    price,
    sections: [{ title: "S1", order: 1, lessons: [{ title: "L1", type: "text", content: "x", order: 1 }] }],
    totalLessons: 1,
  });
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

// ---------------------------------------------------------------------------
describe("Account overview", () => {
  it("returns a student's data without password hashes or payment screenshots", async () => {
    const { token } = await createAdmin("Tuition Operations Admin");
    const student = await createUser({ userType: "student", password: await bcrypt.hash("Secret-123x", 4) });
    const course = await draftCourse(new mongoose.Types.ObjectId(), 500);
    await PaymentSubmission.create({
      purpose: "course",
      learner: student._id,
      course: course._id,
      purchaseKey: `course:${course._id}:${student._id}`,
      amount: 500,
      currency: "INR",
      reference: "REF-1",
      utr: "UTR123456789",
      paymentDate: new Date(),
      screenshot: { data: Buffer.from("png-bytes"), mimeType: "image/png", size: 9, sha256: "a".repeat(64) },
    } as any);

    const res = await request(app).get(`/api/admin/tuition/users/${student._id}/overview`).set(bearer(token));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.user.id, String(student._id));
    assert.equal(res.body.student.payments.length, 1);
    assert.equal(res.body.student.payments[0].course.title, "Draft");
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes("screenshot"), "screenshots must never be returned");
    assert.ok(!text.includes("$2"), "password hashes must never be returned");
    assert.ok(!/"password/i.test(text), "no password fields");
  });

  it("returns 404 for admin accounts and 400 for a malformed id", async () => {
    const { token } = await createAdmin("Admin");
    const { user: other } = await createAdmin("Super Admin");
    const res = await request(app).get(`/api/admin/tuition/users/${other._id}/overview`).set(bearer(token));
    assert.equal(res.status, 404);
    const bad = await request(app).get(`/api/admin/tuition/users/not-an-id/overview`).set(bearer(token));
    assert.equal(bad.status, 400);
  });

  it("requires an admin session and the EduPye Academy module", async () => {
    const student = await createUser();
    const anon = await request(app).get(`/api/admin/tuition/users/${student._id}/overview`);
    assert.equal(anon.status, 401);

    const learnerToken = generateSessionToken(student);
    const asLearner = await request(app).get(`/api/admin/tuition/users/${student._id}/overview`).set(bearer(learnerToken));
    assert.ok([401, 403].includes(asLearner.status), `learner got ${asLearner.status}`);

    const { token: noModule } = await createAdmin("Admin", { allowedModules: [1, 9] });
    const denied = await request(app).get(`/api/admin/tuition/users/${student._id}/overview`).set(bearer(noModule));
    assert.equal(denied.status, 403);
  });
});

// ---------------------------------------------------------------------------
describe("Provider approval queue", () => {
  it("lists pending providers by default, with counts and course stats; excludes admins", async () => {
    const { token } = await createAdmin("Admin");
    const pending = await createUser({ userType: "teacher", name: "Pending Pat", providerApprovalStatus: "pending" });
    await createUser({ userType: "teacher", name: "Approved Ann", providerApprovalStatus: "approved" });
    await createUser({ userType: "teacher", name: "Rejected Ray", providerApprovalStatus: "rejected" });
    await createUser({ userType: "teacher", name: "Plain teacher" });
    await createAdmin("Staff", { providerApprovalStatus: "pending" });
    await draftCourse(pending._id as mongoose.Types.ObjectId, 999);
    await draftCourse(pending._id as mongoose.Types.ObjectId, 0);

    const res = await request(app).get("/api/admin/providers").set(bearer(token));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.total, 1);
    assert.equal(res.body.providers[0].name, "Pending Pat");
    assert.deepEqual(res.body.providers[0].courses, { total: 2, paid: 1, published: 0 });
    assert.equal(res.body.counts.pending, 1);
    assert.equal(res.body.counts.approved, 1);
    assert.equal(res.body.counts.rejected, 1);

    const all = await request(app).get("/api/admin/providers?status=all").set(bearer(token));
    assert.equal(all.body.total, 3);

    const search = await request(app).get("/api/admin/providers?status=all&search=ann").set(bearer(token));
    assert.equal(search.body.total, 1);
    assert.equal(search.body.providers[0].name, "Approved Ann");

    const bad = await request(app).get("/api/admin/providers?status=bogus").set(bearer(token));
    assert.equal(bad.status, 400);
  });

  it("is closed to admins without the EduPye Academy module", async () => {
    const { token } = await createAdmin("Admin", { allowedModules: [1] });
    const res = await request(app).get("/api/admin/providers").set(bearer(token));
    assert.equal(res.status, 403);
  });

  it("approving a provider is stored and audited", async () => {
    const { user: admin, token } = await createAdmin("Tuition Operations Admin");
    const teacher = await createUser({ userType: "teacher", providerApprovalStatus: "pending" });

    const res = await request(app).patch(`/api/admin/providers/${teacher._id}/approval`).set(bearer(token)).send({ decision: "approved" });
    assert.equal(res.status, 200, res.text);
    const stored = await User.findById(teacher._id).lean();
    assert.equal(stored!.providerApprovalStatus, "approved");
    assert.equal(String((stored as any).providerReviewedBy), String(admin._id));
    assert.ok((stored as any).providerReviewedAt);

    await flush();
    const audit = await waitForAudit({ action: "admin.provider_approved" });
    assert.ok(audit, "approval must be audited");
  });

  it("rejecting requires a reason and stores it", async () => {
    const { token } = await createAdmin("Admin");
    const teacher = await createUser({ userType: "teacher", providerApprovalStatus: "pending" });

    const noReason = await request(app).patch(`/api/admin/providers/${teacher._id}/approval`).set(bearer(token)).send({ decision: "rejected" });
    assert.equal(noReason.status, 400);
    assert.equal((await User.findById(teacher._id))!.providerApprovalStatus, "pending");

    const res = await request(app)
      .patch(`/api/admin/providers/${teacher._id}/approval`)
      .set(bearer(token))
      .send({ decision: "rejected", reason: "Missing qualification documents" });
    assert.equal(res.status, 200, res.text);
    const stored = await User.findById(teacher._id).lean();
    assert.equal(stored!.providerApprovalStatus, "rejected");
    assert.equal((stored as any).providerReviewNote, "Missing qualification documents");
  });

  it("returns 409 when the decision matches the current status, 404 for admins and non-providers, 400 for bad input", async () => {
    const { token } = await createAdmin("Admin");
    const approved = await createUser({ userType: "teacher", providerApprovalStatus: "approved" });
    const plainStudent = await createUser({ userType: "student" });
    const { user: staff } = await createAdmin("Staff", { providerApprovalStatus: "pending" });

    const same = await request(app).patch(`/api/admin/providers/${approved._id}/approval`).set(bearer(token)).send({ decision: "approved" });
    assert.equal(same.status, 409);

    const notProvider = await request(app).patch(`/api/admin/providers/${plainStudent._id}/approval`).set(bearer(token)).send({ decision: "approved" });
    assert.equal(notProvider.status, 404);

    const adminTarget = await request(app).patch(`/api/admin/providers/${staff._id}/approval`).set(bearer(token)).send({ decision: "approved" });
    assert.equal(adminTarget.status, 404);

    const badDecision = await request(app).patch(`/api/admin/providers/${approved._id}/approval`).set(bearer(token)).send({ decision: "pending" });
    assert.equal(badDecision.status, 400);
  });

  it("refuses a decision made on a stale screen", async () => {
    const { token } = await createAdmin("Admin");
    const teacher = await createUser({ userType: "teacher", providerApprovalStatus: "pending" });
    const url = `/api/admin/providers/${teacher._id}/approval`;
    assert.equal((await request(app).patch(url).set(bearer(token)).send({ decision: "approved", expectedStatus: "pending" })).status, 200);
    const stale = await request(app).patch(url).set(bearer(token)).send({ decision: "rejected", reason: "Not eligible", expectedStatus: "pending" });
    assert.equal(stale.status, 409);
    assert.equal((await User.findById(teacher._id))!.providerApprovalStatus, "approved");
  });

  it("only one of two concurrent decisions wins", async () => {
    const { token } = await createAdmin("Admin");
    const teacher = await createUser({ userType: "teacher", providerApprovalStatus: "pending" });
    const [a, b] = await Promise.all([
      request(app).patch(`/api/admin/providers/${teacher._id}/approval`).set(bearer(token)).send({ decision: "approved", expectedStatus: "pending" }),
      request(app).patch(`/api/admin/providers/${teacher._id}/approval`).set(bearer(token)).send({ decision: "rejected", reason: "Not eligible", expectedStatus: "pending" }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409], `got ${statuses}`);
  });
});
