/**
 * Admin Phase 8: reports and configuration.
 *  - GET /api/admin/dashboard/overview          work queues by role; money for Admin + Super Admin only
 *  - GET /api/admin/audit-logs[/actions]        read-only, Admin + Super Admin
 *  - GET /api/admin/payment-settings/status|qr  read-only status of what students see
 *  - PATCH /api/users/:id/status is now audited
 *
 * Run: npm test
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";
import bcrypt from "bcryptjs";

import { startTestEnvironment, stopTestEnvironment, clearDatabase, uniqueEmail } from "./setup";
import User, { IUser } from "../../models/User";
import Course from "../../models/Course";
import PaymentSubmission from "../../models/PaymentSubmission";
import PaymentSettings from "../../models/PaymentSettings";
import Institution from "../../models/Institution";
import LiveClassSession from "../../models/LiveClassSession";
import AuditLog from "../../models/AuditLog";
import { generateSessionToken } from "../../utils/token";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";

let app: Express;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);
const PAYMENT_ENV = ["PAYMENT_ACCOUNT_HOLDER", "PAYMENT_BANK_NAME", "PAYMENT_ACCOUNT_NUMBER", "PAYMENT_IFSC", "PAYMENT_UPI_ID", "PAYMENT_INSTRUCTIONS", "PAYMENT_QR_IMAGE_PATH"];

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
  const hash = await bcrypt.hash("Phase8-test-9x", 4);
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

let utr = 0;
async function payment(status: string, amount: number, purpose: "course", reviewedAt?: Date) {
  const learner = await createUser();
  const course = await Course.create({
    title: "C", slug: `c-${Date.now()}-${Math.random().toString(36).slice(2)}`, description: "x", provider: learner._id, level: "Beginner", status: "published", price: amount,
  } as any);
  return PaymentSubmission.create({
    purpose, learner: learner._id, course: course._id, purchaseKey: `k:${++utr}:${Math.random()}`, amount, currency: "INR", reference: "R", utr: `UTRP8${Date.now()}${utr}`,
    paymentDate: new Date(), status, reviewedAt, submittedAt: new Date(),
    screenshot: { data: PNG_1X1, mimeType: "image/png", size: PNG_1X1.length, sha256: "a".repeat(64) },
  } as any);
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
afterEach(() => {
  for (const key of PAYMENT_ENV) delete process.env[key];
});

describe("Dashboard overview", () => {
  it("shows work queues by role and money to Admin / Super Admin only", async () => {
    await payment("PENDING_VERIFICATION", 1000, "course");
    await payment("PENDING_VERIFICATION", 500, "course");
    await payment("APPROVED", 1499, "course", new Date());
    await payment("APPROVED", 4000, "course", new Date(Date.now() - 86400000));
    await payment("APPROVED", 999, "course", new Date(Date.now() - 60 * 86400000)); // outside both windows
    await payment("REJECTED", 700, "course", new Date());
    await createUser({ userType: "teacher", providerApprovalStatus: "pending" });
    const owner = await createUser({ userType: "institution" });
    await Institution.create({ name: "Pending Org", slug: `po-${Date.now()}`, institutionType: "school", owner: owner._id, status: "pending" } as any);
    await LiveClassSession.create({ title: "Forgotten", hostId: owner._id, hostRole: "teacher", status: "live", sessionType: "smartboard_ad_hoc", startedAt: new Date(Date.now() - 9 * 3600000), settings: {} } as any);

    const { token: admin } = await createAdmin("Admin");
    const res = await request(app).get("/api/admin/dashboard/overview").set(bearer(admin));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const q = res.body.data.queues;
    assert.equal(q.paymentsToVerify, 2);
    assert.equal(q.providersToReview, 1);
    assert.equal(q.institutionsToApprove, 1);
    assert.equal(q.liveRoomsLeftOpen, 1);
    const last30 = res.body.data.revenue.last30Days;
    assert.equal(last30.total, 5499);
    assert.equal(last30.count, 2);
    assert.equal(last30.course.amount, 5499);
    assert.equal(last30.tuition, undefined, "course fees only");

    const { token: ops } = await createAdmin("Tuition Operations Admin");
    const opsRes = await request(app).get("/api/admin/dashboard/overview").set(bearer(ops));
    assert.equal(opsRes.status, 200);
    assert.equal(opsRes.body.data.revenue, null);
    assert.equal(opsRes.body.data.queues.paymentsToVerify, 2);
    assert.equal(opsRes.body.data.queues.institutionsToApprove, undefined);

    const { token: noAcademy } = await createAdmin("Admin", { allowedModules: [1] });
    const limited = await request(app).get("/api/admin/dashboard/overview").set(bearer(noAcademy));
    assert.equal(limited.body.data.queues.paymentsToVerify, undefined);
    assert.equal((await request(app).get("/api/admin/dashboard/overview")).status, 401);
  });
});

describe("Audit log", () => {
  it("Admin and Super Admin can read and filter it; Tuition Ops and learners cannot", async () => {
    const { user: admin, token } = await createAdmin("Admin");
    await AuditLog.create([
      { action: "admin.payment_approved", outcome: "success", actor: { userId: admin._id, email: admin.email, kind: "admin" }, target: { type: "PaymentSubmission", id: "p1" }, details: { amount: 1000 } },
      { action: "admin.payment_rejected", outcome: "success", actor: { userId: admin._id, email: admin.email, kind: "admin" }, target: { type: "PaymentSubmission", id: "p2" } },
      { action: "auth.login_failed", outcome: "failure", actor: { email: "someone@x.test", kind: "user" } },
    ]);
    const res = await request(app).get("/api/admin/audit-logs?action=admin.payment").set(bearer(token));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.total, 2);
    assert.equal((await request(app).get("/api/admin/audit-logs?action=admin.payment_approved&exact=true").set(bearer(token))).body.data.total, 1);
    assert.equal((await request(app).get("/api/admin/audit-logs?outcome=failure").set(bearer(token))).body.data.items[0].action, "auth.login_failed");
    assert.equal((await request(app).get(`/api/admin/audit-logs?actor=${encodeURIComponent(admin.email!)}`).set(bearer(token))).body.data.total >= 2, true);
    assert.equal((await request(app).get("/api/admin/audit-logs?targetId=p2").set(bearer(token))).body.data.total, 1);
    assert.equal((await request(app).get("/api/admin/audit-logs?from=13-12-2026").set(bearer(token))).status, 400);
    const actions = await request(app).get("/api/admin/audit-logs/actions").set(bearer(token));
    assert.ok(actions.body.data.some((a: any) => a.action === "admin.payment_approved"));

    const { token: superAdmin } = await createAdmin("Super Admin");
    assert.equal((await request(app).get("/api/admin/audit-logs").set(bearer(superAdmin))).status, 200);
    const { token: ops } = await createAdmin("Tuition Operations Admin");
    assert.equal((await request(app).get("/api/admin/audit-logs").set(bearer(ops))).status, 403);
    const learner = generateSessionToken(await createUser());
    assert.ok([401, 403].includes((await request(app).get("/api/admin/audit-logs").set(bearer(learner))).status));
  });

  it("the audit log is read-only through the API", async () => {
    const { token } = await createAdmin("Super Admin");
    const entry = await AuditLog.create({ action: "admin.test", actor: { kind: "admin" } });
    for (const method of ["post", "put", "patch", "delete"] as const) {
      const res = await (request(app) as any)[method](`/api/admin/audit-logs/${entry._id}`).set(bearer(token)).send({});
      assert.equal(res.status, 404, method);
    }
    assert.equal(await AuditLog.countDocuments({ action: "admin.test" }), 1);
  });

  it("changing a user's status is now audited", async () => {
    const target = await createUser({ userType: "researcher", username: `r${Date.now()}`, status: "Active" });
    const { token } = await createAdmin("Super Admin");
    const res = await request(app).patch(`/api/users/${target._id}/status`).set(bearer(token)).send({ status: "Locked", reason: "Spam uploads" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const audit = await waitForAudit({ action: "admin.user_status_changed", "target.id": String(target._id) });
    assert.ok(audit);
    assert.equal(audit.details.from, "Active");
    assert.equal(audit.details.to, "Locked");
    assert.equal(audit.details.reason, "Spam uploads");
  });
});

describe("Payment settings status (read-only)", () => {
  it("reports payments off when nothing is configured, and refuses Tuition Ops", async () => {
    const { token } = await createAdmin("Admin");
    const res = await request(app).get("/api/admin/payment-settings/status").set(bearer(token));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.source, "none");
    assert.equal(res.body.data.studentsCanPay, false);
    assert.equal(res.body.data.live, null);
    assert.ok(res.body.data.warnings.some((w: string) => /switched off/.test(w)));
    assert.equal((await request(app).get("/api/admin/payment-settings/qr").set(bearer(token))).status, 404);
    const { token: ops } = await createAdmin("Tuition Operations Admin");
    assert.equal((await request(app).get("/api/admin/payment-settings/status").set(bearer(ops))).status, 403);
  });

  it("shows the environment as the source, masks the account number and flags ignored database settings", async () => {
    Object.assign(process.env, {
      PAYMENT_ACCOUNT_HOLDER: "Test Holder", PAYMENT_BANK_NAME: "Test Bank", PAYMENT_ACCOUNT_NUMBER: "123456789012", PAYMENT_IFSC: "TEST0000001", PAYMENT_UPI_ID: "test@upi",
      PAYMENT_QR_IMAGE_PATH: "does-not-exist.png",
    });
    await PaymentSettings.create({ key: "default", isActive: true, accountHolderName: "Db Holder", bankName: "Db Bank", accountNumber: "999988887777", ifsc: "DBBK0000001", upiId: "db@upi" } as any);
    const { token } = await createAdmin("Super Admin");
    const res = await request(app).get("/api/admin/payment-settings/status").set(bearer(token));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.source, "environment");
    assert.equal(res.body.data.live.accountHolderName, "Test Holder");
    assert.equal(res.body.data.live.accountNumberMasked, "••••••••9012");
    assert.ok(!JSON.stringify(res.body).includes("123456789012"));
    assert.ok(res.body.data.warnings.some((w: string) => /ignored while the environment/.test(w)));
    assert.ok(res.body.data.warnings.some((w: string) => /No QR image/.test(w)));
  });

  it("names (never shows) invalid environment variables and reports the database fallback in use", async () => {
    Object.assign(process.env, { PAYMENT_ACCOUNT_HOLDER: "Test Holder", PAYMENT_BANK_NAME: "Test Bank", PAYMENT_ACCOUNT_NUMBER: "12AB", PAYMENT_IFSC: "bad", PAYMENT_UPI_ID: "test@upi" });
    await PaymentSettings.create({
      key: "default", isActive: true, accountHolderName: "Db Holder", bankName: "Db Bank", accountNumber: "999988887777", ifsc: "DBBK0000001", upiId: "db@upi",
      qrImage: { data: PNG_1X1, mimeType: "image/png", size: PNG_1X1.length },
    } as any);
    const { token } = await createAdmin("Admin");
    const res = await request(app).get("/api/admin/payment-settings/status").set(bearer(token));
    assert.equal(res.body.data.source, "database");
    assert.deepEqual(res.body.data.environment.problems, ["PAYMENT_ACCOUNT_NUMBER", "PAYMENT_IFSC"]);
    assert.ok(!JSON.stringify(res.body).includes("12AB"));
    assert.ok(res.body.data.warnings.some((w: string) => /database fallback/.test(w)));

    const qr = await request(app).get("/api/admin/payment-settings/qr").set(bearer(token)).buffer(true);
    assert.equal(qr.status, 200);
    assert.equal(qr.headers["content-type"], "image/png");
    assert.match(String(qr.headers["cache-control"]), /no-store/);
  });
});
