/**
 * Checkpoint 3: functional regression tests (password reset, audit log).
 * Each block maps to a finding in the Checkpoint 1 production-readiness audit (report kept outside the repository).
 *
 * Run: npm test
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";
import fs from "fs";
import path from "path";

import { startTestEnvironment, stopTestEnvironment, clearDatabase, uniqueEmail } from "./setup";
import User, { IUser } from "../../models/User";
import PasswordResetToken from "../../models/PasswordResetToken";
import { generateSessionToken } from "../../utils/token";
import { hashPassword } from "../../utils/password";
import { capturedMail } from "../../services/mail_service";
import { hashResetToken } from "../../services/password_reset_service";
import { resetRateLimits } from "../../middlewares/rate_limit";
import AuditLog from "../../models/AuditLog";
import { sanitizeAuditDetails } from "../../services/audit_service";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";

let app: Express;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const OLD_PASSWORD = "OldPass123";
const NEW_PASSWORD = "NewPass456";

async function createUser(overrides: Record<string, unknown> = {}): Promise<IUser> {
  return (await User.create({
    email: uniqueEmail("reset"),
    name: "Reset User",
    userType: "student",
    activeRole: "student",
    roles: ["student"],
    password: await hashPassword(OLD_PASSWORD),
    ...overrides,
  } as any)) as unknown as IUser;
}

const tokenFromMail = (to: string): string => {
  const mail = [...capturedMail].reverse().find((m) => m.to === to);
  assert.ok(mail, `expected a reset e-mail to ${to}`);
  const match = /reset-password\?token=([A-Za-z0-9_\-%]+)/.exec(mail!.text);
  assert.ok(match, "reset link missing from e-mail");
  return decodeURIComponent(match![1]);
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

before(async () => {
  app = await startTestEnvironment();
});

after(async () => {
  await stopTestEnvironment();
});

beforeEach(async () => {
  await clearDatabase();
  resetRateLimits();
  capturedMail.length = 0;
});

// ---------------------------------------------------------------------------
describe("F-03: forgot / reset password", () => {
  it("answers identically for known and unknown e-mails, and only mails real accounts", async () => {
    const user = await createUser();
    const known = await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    const unknown = await request(app).post("/api/auth/forgot-password").send({ email: "nobody@example.test" });
    await flush();
    assert.equal(known.status, 200);
    assert.equal(unknown.status, 200);
    assert.equal(known.body.message, unknown.body.message);
    assert.equal(capturedMail.length, 1);
    assert.equal(capturedMail[0].to, user.email);
  });

  it("rejects an invalid e-mail format", async () => {
    const res = await request(app).post("/api/auth/forgot-password").send({ email: "not-an-email" });
    assert.equal(res.status, 400);
  });

  it("stores only a hash of the token", async () => {
    const user = await createUser();
    await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    await flush();
    const token = tokenFromMail(user.email);
    const stored = await PasswordResetToken.findOne({ user: user._id }).lean();
    assert.ok(stored);
    assert.notEqual(stored!.tokenHash, token);
    assert.equal(stored!.tokenHash, hashResetToken(token));
  });

  it("resets the password once, ends all sessions and clears a lockout", async () => {
    const user = await createUser({ failedLoginAttempts: 3, lockoutUntil: new Date(Date.now() + 600_000) });
    const session = generateSessionToken(user);
    await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    await flush();
    const token = tokenFromMail(user.email);

    const weak = await request(app).post("/api/auth/reset-password").send({ token, newPassword: "weak" });
    assert.equal(weak.status, 400);

    const ok = await request(app).post("/api/auth/reset-password").send({ token, newPassword: NEW_PASSWORD });
    assert.equal(ok.status, 200, ok.body.message);

    const again = await request(app).post("/api/auth/reset-password").send({ token, newPassword: "Another789" });
    assert.equal(again.status, 400, "a link works only once");

    assert.equal((await request(app).get("/api/auth/me").set(bearer(session))).status, 401);
    const stored = await User.findById(user._id).lean();
    assert.equal(stored?.lockoutUntil ?? null, null);
    assert.equal((await request(app).post("/api/auth/login").send({ email: user.email, password: OLD_PASSWORD })).status, 401);
    assert.equal((await request(app).post("/api/auth/login").send({ email: user.email, password: NEW_PASSWORD })).status, 200);
  });

  it("refuses expired, unknown and superseded links", async () => {
    const user = await createUser();
    await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    await flush();
    const first = tokenFromMail(user.email);
    await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    await flush();
    const second = tokenFromMail(user.email);
    assert.notEqual(first, second);

    const superseded = await request(app).post("/api/auth/reset-password").send({ token: first, newPassword: NEW_PASSWORD });
    assert.equal(superseded.status, 400);

    await PasswordResetToken.updateOne({ tokenHash: hashResetToken(second) }, { expiresAt: new Date(Date.now() - 1000) });
    const expired = await request(app).post("/api/auth/reset-password").send({ token: second, newPassword: NEW_PASSWORD });
    assert.equal(expired.status, 400);

    const unknown = await request(app).post("/api/auth/reset-password").send({ token: "made-up", newPassword: NEW_PASSWORD });
    assert.equal(unknown.status, 400);
  });

  it("does not send links to locked accounts", async () => {
    const user = await createUser({ status: "Locked" });
    const res = await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    await flush();
    assert.equal(res.status, 200);
    assert.equal(capturedMail.length, 0);
  });
});

// ---------------------------------------------------------------------------
describe("F-10: audit log", () => {
  const waitForAudit = async (action: string, tries = 20) => {
    for (let i = 0; i < tries; i++) {
      const found = await AuditLog.findOne({ action }).lean();
      if (found) return found;
      await new Promise((r) => setTimeout(r, 25));
    }
    return null;
  };

  it("never stores secret-looking fields", () => {
    const clean = sanitizeAuditDetails({ email: "a@b.c", password: "x", newPassword: "y", token: "t", nested: { otp: 1, ok: 2 } }) as any;
    assert.deepEqual(clean, { email: "a@b.c", nested: { ok: 2 } });
  });

  it("records password reset and completion without the token", async () => {
    const user = await createUser();
    await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    await flush();
    const token = tokenFromMail(user.email);
    await request(app).post("/api/auth/reset-password").send({ token, newPassword: NEW_PASSWORD });

    const requested = await waitForAudit("auth.password_reset_requested");
    const completed = await waitForAudit("auth.password_reset_completed");
    assert.ok(requested && completed);
    assert.equal(String(completed!.target?.id), String(user._id));
    const all = JSON.stringify(await AuditLog.find().lean());
    assert.ok(!all.includes(token), "token must never appear in the audit log");
    assert.ok(!all.includes(NEW_PASSWORD));
  });

  it("records an account lockout", async () => {
    const user = await createUser();
    for (let i = 0; i < 5; i++) {
      await request(app).post("/api/auth/login").send({ email: user.email, password: "Wrong1234" });
    }
    const entry = await waitForAudit("auth.account_locked_out");
    assert.ok(entry);
    assert.equal(String(entry!.actor?.userId), String(user._id));
  });

  it("records admin write requests with actor, path and status (no body)", async () => {
    const admin = await createUser({ role: "Admin", adminRole: "Admin", tokenVersion: 0, status: "Active" });
    const token = generateAdminToken(admin);
    const res = await request(app)
      .put("/api/admin/landing-content")
      .set(bearer(token))
      .send({ secretNote: "should-not-be-logged", hero: { title: "Hello" } });
    assert.ok(res.status < 500);
    const entry = await waitForAudit("admin.request");
    assert.ok(entry, "admin write should be audited");
    assert.equal(entry!.actor?.kind, "admin");
    assert.equal(String(entry!.actor?.userId), String(admin._id));
    assert.equal((entry!.details as any).path, "/api/admin/landing-content");
    assert.ok(!JSON.stringify(entry).includes("should-not-be-logged"));
  });

  it("does not audit ordinary user writes as admin actions", async () => {
    const user = await createUser();
    await request(app).post("/api/auth/logout").set(bearer(generateSessionToken(user)));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await AuditLog.countDocuments({ action: "admin.request" }), 0);
    assert.ok(await waitForAudit("auth.logout_all_sessions"));
  });
});

// ---------------------------------------------------------------------------
describe("Payment details from environment config + bundled QR", () => {
  const KEYS = ["PAYMENT_ACCOUNT_HOLDER", "PAYMENT_BANK_NAME", "PAYMENT_ACCOUNT_NUMBER", "PAYMENT_IFSC", "PAYMENT_UPI_ID", "PAYMENT_QR_IMAGE_PATH"];
  const setEnv = (values: Record<string, string>) => {
    for (const k of KEYS) process.env[k] = values[k] ?? "";
  };
  const REAL = {
    PAYMENT_ACCOUNT_HOLDER: "INWORTH IT SOLUTIONS PVT LTD",
    PAYMENT_BANK_NAME: "Federal Bank",
    PAYMENT_ACCOUNT_NUMBER: "15430200013565",
    PAYMENT_IFSC: "FDRL0001543",
    PAYMENT_UPI_ID: "biz.inworthi980@fbl",
    PAYMENT_QR_IMAGE_PATH: "payment-assets/upi-qr.png",
  };
  after(() => setEnv({}));

  it("serves the configured details and the bundled QR image", async () => {
    setEnv(REAL);
    const user = await createUser();
    const token = generateSessionToken(user);
    const cfg = await request(app).get("/api/payments/manual/config").set(bearer(token));
    assert.equal(cfg.status, 200);
    const data = cfg.body.data;
    assert.equal(data.configured, true);
    assert.equal(data.accountHolderName, REAL.PAYMENT_ACCOUNT_HOLDER);
    assert.equal(data.accountNumber, REAL.PAYMENT_ACCOUNT_NUMBER);
    assert.equal(data.ifsc, REAL.PAYMENT_IFSC);
    assert.equal(data.upiId, REAL.PAYMENT_UPI_ID);
    assert.equal(data.hasQrImage, true);

    const qr = await request(app).get("/api/payments/manual/qr").set(bearer(token)).buffer(true);
    assert.equal(qr.status, 200);
    assert.match(String(qr.headers["content-type"]), /image\/png/);
    const onDisk = fs.readFileSync(path.resolve("payment-assets/upi-qr.png"));
    assert.ok(Buffer.compare(qr.body as Buffer, onDisk) === 0, "QR bytes must match the bundled file");
  });

  it("treats invalid details as not configured (never shows bad payment info)", async () => {
    setEnv({ ...REAL, PAYMENT_IFSC: "BAD" });
    const user = await createUser();
    const cfg = await request(app).get("/api/payments/manual/config").set(bearer(generateSessionToken(user)));
    assert.equal(cfg.status, 200);
    assert.equal(cfg.body.data.configured, false);
    assert.equal(cfg.body.data.accountNumber, undefined);
  });

  it("requires sign-in for payment details", async () => {
    setEnv(REAL);
    assert.equal((await request(app).get("/api/payments/manual/config")).status, 401);
    assert.equal((await request(app).get("/api/payments/manual/qr")).status, 401);
  });
});
