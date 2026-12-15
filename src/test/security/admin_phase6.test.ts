/**
 * Admin Phase 6: manual payment review (course fees only).
 *  - GET  /api/admin/tuition/payments[/:id]          queue, detail, warnings
 *  - GET  /api/admin/tuition/payments/:id/screenshot  admin-only, never cached
 *  - POST /api/admin/tuition/payments/:id/review      approve / reject (from pending only)
 *  - POST /api/admin/tuition/payments/:id/grant       retry granting access
 *  - The one-to-one tuition payment terms were removed (owner decision, 2026-12-14: programmes only).
 * D-6: every admin role with the EduPye Academy module may review payments.
 *
 * Run: npm test
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";

import { startTestEnvironment, stopTestEnvironment, clearDatabase, uniqueEmail } from "./setup";
import User, { IUser } from "../../models/User";
import StudentProfile from "../../models/StudentProfile";
import Course from "../../models/Course";
import Enrollment from "../../models/Enrollment";
import FinancialLedger from "../../models/FinancialLedger";
import PaymentSettings from "../../models/PaymentSettings";
import PaymentSubmission from "../../models/PaymentSubmission";
import TuitionRequest from "../../models/TuitionRequest";
import AuditLog from "../../models/AuditLog";
import { generateSessionToken } from "../../utils/token";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";
import { capturedMail } from "../../services/mail_service";

let app: Express;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);
const today = () => new Date().toISOString().slice(0, 10);
let utrCounter = 0;
const nextUtr = () => `UTR${Date.now()}${++utrCounter}`.slice(0, 30);

async function waitForAudit(filter: Record<string, unknown>): Promise<any> {
  for (let i = 0; i < 60; i++) {
    const found = await AuditLog.findOne(filter).sort({ _id: -1 }).lean();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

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

async function createAdmin(adminRole: string, overrides: Record<string, unknown> = {}) {
  const hash = await bcrypt.hash("Phase6-test-9x", 4);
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

async function createStudent(name = "Sara Student") {
  const user = await createUser({ userType: "student", name });
  await StudentProfile.create({ userId: user._id, name });
  return { user, token: generateSessionToken(user) };
}

async function createPaidCourse(price = 1499) {
  const provider = await createUser({ userType: "teacher", providerApprovalStatus: "approved" });
  return Course.create({
    title: "Paid Course",
    slug: `paid-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    description: "Test course",
    provider: provider._id,
    level: "Beginner",
    status: "published",
    price,
    sections: [{ title: "S1", order: 1, lessons: [{ title: "L1", type: "text", content: "x", order: 1 }] }],
  });
}

async function configurePayments() {
  await PaymentSettings.create({
    key: "default",
    isActive: true,
    accountHolderName: "Test Holder",
    bankName: "Test Bank",
    accountNumber: "000011112222",
    ifsc: "TEST0000001",
    upiId: "test@upi",
    qrImage: { data: PNG_1X1, mimeType: "image/png", size: PNG_1X1.length },
  });
}

async function submit(token: string, fields: Record<string, string>) {
  const req = request(app).post("/api/payments/manual/submissions").set(bearer(token));
  for (const [k, v] of Object.entries({ utr: nextUtr(), paymentDate: today(), ...fields })) req.field(k, v);
  req.attach("screenshot", PNG_1X1, { filename: "proof.png", contentType: "image/png" });
  const res = await req;
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data._id as string;
}

async function coursePayment(price = 1499) {
  await configurePayments();
  const student = await createStudent();
  const course = await createPaidCourse(price);
  const id = await submit(student.token, { courseId: String(course._id) });
  return { student, course, id };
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

describe("Payment review access", () => {
  it("needs an admin session with module 33; Tuition Ops may review (D-6); learners may not", async () => {
    const { id } = await coursePayment();
    const student = await createStudent("Other");
    const paths = ["/api/admin/tuition/payments", `/api/admin/tuition/payments/${id}`, `/api/admin/tuition/payments/${id}/screenshot`];
    const { token: noModule } = await createAdmin("Admin", { allowedModules: [1] });
    const { token: ops } = await createAdmin("Tuition Operations Admin");
    for (const path of paths) {
      assert.equal((await request(app).get(path)).status, 401, path);
      assert.ok([401, 403].includes((await request(app).get(path).set(bearer(student.token))).status), path);
      assert.equal((await request(app).get(path).set(bearer(noModule))).status, 403, path);
      assert.equal((await request(app).get(path).set(bearer(ops))).status, 200, path);
    }
    const approve = await request(app).post(`/api/admin/tuition/payments/${id}/review`).set(bearer(ops)).send({ decision: "approve" });
    assert.equal(approve.status, 200, JSON.stringify(approve.body));
  });
});

describe("Payment queue and detail", () => {
  it("lists pending payments without screenshot bytes, with counts", async () => {
    const { id } = await coursePayment();
    const { token } = await createAdmin("Admin");
    const res = await request(app).get("/api/admin/tuition/payments").set(bearer(token));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.total, 1);
    assert.equal(res.body.data.counts.PENDING_VERIFICATION, 1);
    const item = res.body.data.items[0];
    assert.equal(item._id, id);
    assert.equal(item.learner.name, "Sara Student");
    assert.equal(item.item.title, "Paid Course");
    assert.equal(item.screenshot.data, undefined);
    assert.ok(!JSON.stringify(res.body).includes(PNG_1X1.toString("base64").slice(0, 20)));

    const search = await request(app).get("/api/admin/tuition/payments?status=all&q=sara").set(bearer(token));
    assert.equal(search.body.data.total, 1);
    const none = await request(app).get("/api/admin/tuition/payments?status=REJECTED").set(bearer(token));
    assert.equal(none.body.data.total, 0);
    assert.equal((await request(app).get("/api/admin/tuition/payments?status=PAID").set(bearer(token))).status, 400);
  });

  it("warns about a changed price and a screenshot reused by another payment", async () => {
    const { course, id } = await coursePayment(1499);
    const other = await createStudent("Ravi");
    await submit(other.token, { courseId: String(course._id) }); // same PNG bytes
    await Course.updateOne({ _id: course._id }, { price: 1999 });
    const { token } = await createAdmin("Admin");
    const res = await request(app).get(`/api/admin/tuition/payments/${id}`).set(bearer(token));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.currentAmount, 1999);
    assert.equal(res.body.data.sameScreenshot.length, 1);
    assert.equal(res.body.data.sameScreenshot[0].sameLearner, false);
    assert.ok(res.body.data.warnings.some((w: string) => w.includes("1999")));
    assert.ok(res.body.data.warnings.some((w: string) => w.includes("same screenshot")));
  });

  it("serves the screenshot only to admins, uncached and sandboxed, and audits the view", async () => {
    const { id } = await coursePayment();
    const { token } = await createAdmin("Admin");
    const res = await request(app).get(`/api/admin/tuition/payments/${id}/screenshot`).set(bearer(token)).buffer(true);
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "image/png");
    assert.match(String(res.headers["cache-control"]), /no-store/);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.match(String(res.headers["content-security-policy"]), /default-src 'none'/);
    assert.ok(Buffer.from(res.body).equals(PNG_1X1));
    assert.ok(await waitForAudit({ action: "admin.payment_screenshot_viewed" }));
  });
});

describe("Approve and reject", () => {
  it("approving grants course access, records the reviewer, audits and e-mails the learner", async () => {
    const { student, course, id } = await coursePayment();
    const { user: admin, token } = await createAdmin("Admin");
    const res = await request(app).post(`/api/admin/tuition/payments/${id}/review`).set(bearer(token)).send({ decision: "approve" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, "APPROVED");
    assert.equal(res.body.data.accessGranted, true);
    assert.equal(res.body.data.learnerNotified, true);

    const sub = await PaymentSubmission.findById(id).lean();
    assert.equal(sub!.reviewedBy, String(admin._id));
    assert.ok(sub!.reviewedAt);
    const enrolment = await Enrollment.findOne({ learner: student.user._id, course: course._id }).lean();
    assert.equal(enrolment?.paymentStatus, "paid");
    assert.equal(await FinancialLedger.countDocuments({ transactionId: `MANUAL-${id}` }), 1);
    assert.ok(await waitForAudit({ action: "admin.payment_approved", "target.id": id }));
    const mail = capturedMail.find((m) => m.to === student.user.email);
    assert.ok(mail && /verified/i.test(mail.subject));

    // A second decision on the same payment is refused
    const again = await request(app).post(`/api/admin/tuition/payments/${id}/review`).set(bearer(token)).send({ decision: "reject", reason: "Changed my mind" });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "ALREADY_REVIEWED");
    assert.equal((await PaymentSubmission.findById(id).lean())!.status, "APPROVED");
  });

  it("two admins deciding at once: exactly one wins", async () => {
    const { id } = await coursePayment();
    const { token: a } = await createAdmin("Admin");
    const { token: b } = await createAdmin("Tuition Operations Admin");
    const results = await Promise.all([
      request(app).post(`/api/admin/tuition/payments/${id}/review`).set(bearer(a)).send({ decision: "approve" }),
      request(app).post(`/api/admin/tuition/payments/${id}/review`).set(bearer(b)).send({ decision: "reject", reason: "UTR not found" }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  });

  it("rejecting needs a reason, which the learner sees; the learner can then submit again", async () => {
    const { student, course, id } = await coursePayment();
    const { token } = await createAdmin("Admin");
    const noReason = await request(app).post(`/api/admin/tuition/payments/${id}/review`).set(bearer(token)).send({ decision: "reject" });
    assert.equal(noReason.status, 400);
    assert.equal((await PaymentSubmission.findById(id).lean())!.status, "PENDING_VERIFICATION");

    const res = await request(app).post(`/api/admin/tuition/payments/${id}/review`).set(bearer(token)).send({ decision: "reject", reason: "UTR not found in the bank statement" });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, "REJECTED");
    assert.equal(await Enrollment.countDocuments({ learner: student.user._id }), 0);
    assert.ok(await waitForAudit({ action: "admin.payment_rejected", "target.id": id }));

    const mine = await request(app).get("/api/payments/manual/submissions/mine").set(bearer(student.token));
    assert.equal(mine.body.data[0].rejectionReason, "UTR not found in the bank statement");
    const mail = capturedMail.find((m) => m.to === student.user.email);
    assert.ok(mail && mail.text.includes("UTR not found in the bank statement"));

    await submit(student.token, { courseId: String(course._id) });
  });

  it("an approval that cannot grant access shows the error, and can be retried", async () => {
    const { course, id } = await coursePayment();
    const { token } = await createAdmin("Admin");
    await Course.deleteOne({ _id: course._id });
    const res = await request(app).post(`/api/admin/tuition/payments/${id}/review`).set(bearer(token)).send({ decision: "approve" });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.accessGranted, false);
    assert.match(res.body.data.processingError, /no longer exists/);

    const stuck = await request(app).get("/api/admin/tuition/payments?stuck=true").set(bearer(token));
    assert.equal(stuck.body.data.total, 1);
    assert.equal(stuck.body.data.counts.approvedNotGranted, 1);

    const retry = await request(app).post(`/api/admin/tuition/payments/${id}/grant`).set(bearer(token));
    assert.equal(retry.status, 200);
    assert.equal(retry.body.data.accessGranted, false);
    assert.ok(await waitForAudit({ action: "admin.payment_grant_retried", outcome: "failure" }));
  });
});

describe("One-to-one tuition payments are gone (programmes only)", () => {
  it("has no payment-terms endpoints and refuses a tuition payment", async () => {
    const { token } = await createAdmin("Admin");
    const student = await createStudent();
    const teacher = await createUser({ userType: "teacher" });
    const req = await TuitionRequest.create({
      studentId: student.user._id,
      subject: "Mathematics",
      classLevel: "Class 10",
      classFormat: "1:1",
      teachingMode: "online",
      status: "teacher_assigned",
      selectedTeacherId: teacher._id,
    } as any);
    assert.equal((await request(app).get("/api/admin/tuition/payment-terms").set(bearer(token))).status, 404);
    const patch = await request(app).patch(`/api/admin/tuition/payment-terms/${req._id}`).set(bearer(token)).send({ hours: 4, amount: 2000 });
    assert.equal(patch.status, 404);
    await configurePayments();
    const quote = await request(app).get(`/api/payments/manual/quote?tuitionRequestId=${req._id}`).set(bearer(student.token));
    assert.equal(quote.status, 400, quote.text);
    assert.equal(await PaymentSubmission.countDocuments({}), 0);
    assert.equal((await request(app).get("/api/admin/tuition/payments?purpose=tuition").set(bearer(token))).status, 400);
  });
});
