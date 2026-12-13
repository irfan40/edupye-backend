/**
 * Manual bank / UPI payments (D1, D2, D11, D12) and D5 approval gates.
 * Runs the real Express app against an isolated in-memory MongoDB (see setup.ts).
 *
 * Run: npm test
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";
import mongoose from "mongoose";

import { startTestEnvironment, stopTestEnvironment, clearDatabase, uniqueEmail } from "./setup";
import User, { IUser } from "../../models/User";
import StudentProfile from "../../models/StudentProfile";
import Course from "../../models/Course";
import Enrollment from "../../models/Enrollment";
import FinancialLedger from "../../models/FinancialLedger";
import PaymentSettings from "../../models/PaymentSettings";
import PaymentSubmission from "../../models/PaymentSubmission";
import TuitionRequest from "../../models/TuitionRequest";
import TuitionEnrollment from "../../models/TuitionEnrollment";
import TuitionTransaction from "../../models/TuitionTransaction";
import Institution from "../../models/Institution";
import { generateSessionToken } from "../../utils/token";
import { reconcileApprovedPayments } from "../../services/manual_payment_service";

let app: Express;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

// Smallest valid PNG (1x1), and a few bytes that only pretend to be an image
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);
const FAKE_IMAGE = Buffer.from("<script>alert(1)</script> definitely not a png");

const today = () => new Date().toISOString().slice(0, 10);
let utrCounter = 0;
const nextUtr = () => `UTR${Date.now()}${++utrCounter}`.slice(0, 30);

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

async function createStudent() {
  const user = await createUser({ userType: "student" });
  await StudentProfile.create({ userId: user._id, name: "Student" });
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
    sections: [
      {
        title: "Section 1",
        order: 1,
        lessons: [
          { title: "Preview", type: "text", content: "free", order: 1, isPreviewFree: true },
          { title: "Paid lesson", type: "text", content: "paid", order: 2, isPreviewFree: false },
        ],
      },
    ],
  });
}

async function configurePayments(active = true) {
  await PaymentSettings.create({
    key: "default",
    isActive: active,
    accountHolderName: "Test Holder",
    bankName: "Test Bank",
    accountNumber: "000011112222",
    ifsc: "TEST0000001",
    upiId: "test@upi",
    instructions: "Pay the exact amount.",
    qrImage: { data: PNG_1X1, mimeType: "image/png", size: PNG_1X1.length },
  });
}

function submit(token: string, fields: Record<string, string>, file: Buffer | null = PNG_1X1) {
  const req = request(app).post("/api/payments/manual/submissions").set(bearer(token));
  for (const [k, v] of Object.entries(fields)) req.field(k, v);
  if (file) req.attach("screenshot", file, { filename: "proof.png", contentType: "image/png" });
  return req;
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
describe("Manual payments: configuration", () => {
  it("requires authentication", async () => {
    const res = await request(app).get("/api/payments/manual/config");
    assert.equal(res.status, 401);
  });

  it("reports not configured when no bank details exist (never invents details)", async () => {
    const student = await createStudent();
    const res = await request(app).get("/api/payments/manual/config").set(bearer(student.token));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.configured, false);
    assert.equal(res.body.data.upiId, undefined);
    assert.equal(res.body.data.accountNumber, undefined);
  });

  it("returns configured details and serves the QR image privately", async () => {
    await configurePayments();
    const student = await createStudent();
    const res = await request(app).get("/api/payments/manual/config").set(bearer(student.token));
    assert.equal(res.body.data.configured, true);
    assert.equal(res.body.data.upiId, "test@upi");
    assert.equal(res.body.data.hasQrImage, true);

    const qr = await request(app).get("/api/payments/manual/qr").set(bearer(student.token));
    assert.equal(qr.status, 200);
    assert.equal(qr.headers["content-type"], "image/png");
    assert.equal(qr.headers["x-content-type-options"], "nosniff");
    assert.equal((await request(app).get("/api/payments/manual/qr")).status, 401);
  });

  it("refuses submissions while payments are not configured", async () => {
    const student = await createStudent();
    const course = await createPaidCourse();
    const res = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    assert.equal(res.status, 503);
    assert.equal(await PaymentSubmission.countDocuments({}), 0);
  });

  it("an inactive configuration counts as not configured", async () => {
    await configurePayments(false);
    const student = await createStudent();
    const res = await request(app).get("/api/payments/manual/config").set(bearer(student.token));
    assert.equal(res.body.data.configured, false);
  });
});

// ---------------------------------------------------------------------------
describe("Manual payments: quote is computed by the server", () => {
  it("returns the course price and a reference", async () => {
    const student = await createStudent();
    const course = await createPaidCourse(2499);
    const res = await request(app)
      .get(`/api/payments/manual/quote?courseId=${course._id}`)
      .set(bearer(student.token));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.amount, 2499);
    assert.equal(res.body.data.currency, "INR");
    assert.match(res.body.data.reference, /^EDUPYE-C-/);
  });

  it("rejects free courses", async () => {
    const student = await createStudent();
    const course = await createPaidCourse(0);
    const res = await request(app)
      .get(`/api/payments/manual/quote?courseId=${course._id}`)
      .set(bearer(student.token));
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "COURSE_IS_FREE");
  });

  it("rejects unpublished courses", async () => {
    const student = await createStudent();
    const course = await createPaidCourse();
    await Course.updateOne({ _id: course._id }, { status: "draft" });
    const res = await request(app)
      .get(`/api/payments/manual/quote?courseId=${course._id}`)
      .set(bearer(student.token));
    assert.equal(res.status, 404);
  });
});

// ---------------------------------------------------------------------------
describe("Manual payments: course submission and verification", () => {
  it("creates a PENDING_VERIFICATION record with the server amount and does NOT grant access", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse(1499);
    const res = await submit(student.token, {
      courseId: String(course._id),
      utr: nextUtr(),
      paymentDate: today(),
      amount: "1", // must be ignored
      status: "APPROVED", // must be ignored
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.status, "PENDING_VERIFICATION");

    const sub = await PaymentSubmission.findById(res.body.data._id);
    assert.ok(sub);
    assert.equal(sub.amount, 1499);
    assert.equal(sub.status, "PENDING_VERIFICATION");
    assert.equal(String(sub.learner), String(student.user._id));
    assert.equal(String(sub.course), String(course._id));
    assert.equal(sub.screenshot?.mimeType, "image/png");
    assert.ok(sub.screenshot?.sha256);

    await reconcileApprovedPayments();
    assert.equal(await Enrollment.countDocuments({ course: course._id }), 0);
    const learning = await request(app)
      .get(`/api/learner/courses/${course._id}`)
      .set(bearer(student.token));
    assert.notEqual(learning.status, 200);
  });

  it("rejects a second submission while one is pending", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse();
    const first = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    assert.equal(first.status, 201);
    const second = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, "ALREADY_PENDING");
    assert.equal(await PaymentSubmission.countDocuments({}), 1);
  });

  it("rejects a UTR already used by another learner", async () => {
    await configurePayments();
    const a = await createStudent();
    const b = await createStudent();
    const course = await createPaidCourse();
    const utr = nextUtr();
    assert.equal((await submit(a.token, { courseId: String(course._id), utr, paymentDate: today() })).status, 201);
    const res = await submit(b.token, { courseId: String(course._id), utr, paymentDate: today() });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "DUPLICATE_UTR");
  });

  it("validates the screenshot by content, not by name or declared type", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse();
    const res = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() }, FAKE_IMAGE);
    assert.equal(res.status, 400);
    assert.equal(await PaymentSubmission.countDocuments({}), 0);
  });

  it("requires a screenshot", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse();
    const res = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() }, null);
    assert.equal(res.status, 400);
  });

  it("rejects screenshots over 5 MB", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse();
    const big = Buffer.concat([PNG_1X1, Buffer.alloc(5 * 1024 * 1024 + 10)]);
    const res = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() }, big);
    assert.equal(res.status, 400);
    assert.equal(await PaymentSubmission.countDocuments({}), 0);
  });

  it("validates UTR and payment date", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse();
    const future = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    const old = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    for (const fields of [
      { utr: "12", paymentDate: today() },
      { utr: "ABC$%^123456", paymentDate: today() },
      { utr: nextUtr(), paymentDate: future },
      { utr: nextUtr(), paymentDate: old },
      { utr: nextUtr(), paymentDate: "yesterday" },
    ]) {
      const res = await submit(student.token, { courseId: String(course._id), ...fields });
      assert.equal(res.status, 400, JSON.stringify(fields));
    }
    assert.equal(await PaymentSubmission.countDocuments({}), 0);
  });

  it("APPROVED in the database grants access exactly once (idempotent)", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse(1000);
    const res = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    const id = res.body.data._id;

    // What the separate admin application does: update the status directly in MongoDB
    await PaymentSubmission.updateOne({ _id: id }, { status: "APPROVED", reviewedAt: new Date() });

    // Listing payments reconciles lazily
    const mine = await request(app).get("/api/payments/manual/submissions/mine").set(bearer(student.token));
    assert.equal(mine.status, 200);
    assert.equal(mine.body.data[0].status, "APPROVED");
    assert.equal(mine.body.data[0].accessGranted, true);

    await reconcileApprovedPayments();
    await reconcileApprovedPayments();

    const enrollments = await Enrollment.find({ course: course._id });
    assert.equal(enrollments.length, 1);
    assert.equal(enrollments[0].paymentStatus, "paid");
    const ledger = await FinancialLedger.find({ transactionId: `MANUAL-${id}` });
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].grossAmount, 1000);
    assert.equal(ledger[0].providerShare, 800);
    assert.equal((await Course.findById(course._id))!.enrollmentCount, 1);

    const learning = await request(app)
      .get(`/api/learner/courses/${course._id}`)
      .set(bearer(student.token));
    assert.equal(learning.status, 200, JSON.stringify(learning.body));

    const again = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "ALREADY_PAID");
  });

  it("access opens on course open without waiting for the background reconciler", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse();
    const res = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    await PaymentSubmission.updateOne({ _id: res.body.data._id }, { status: "APPROVED" });
    const paidLesson = course.sections[0].lessons[1];
    const access = await request(app)
      .get(`/api/courses/${course._id}/lessons/${paidLesson._id}/access`)
      .set(bearer(student.token));
    assert.equal(access.status, 200, JSON.stringify(access.body));
  });

  it("a pending payment never opens a paid lesson; free previews stay open", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse();
    await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    const [preview, paid] = course.sections[0].lessons;
    const paidRes = await request(app)
      .get(`/api/courses/${course._id}/lessons/${paid._id}/access`)
      .set(bearer(student.token));
    assert.equal(paidRes.status, 403);
    const previewRes = await request(app)
      .get(`/api/courses/${course._id}/lessons/${preview._id}/access`)
      .set(bearer(student.token));
    assert.equal(previewRes.status, 200);
  });

  it("a revoked (pending) enrolment is locked, can pay, and is upgraded to paid on approval", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse(800);
    await Enrollment.create({ learner: student.user._id, course: course._id, status: "active", paymentStatus: "pending" });
    const paidLesson = course.sections[0].lessons[1];

    const locked = await request(app)
      .get(`/api/courses/${course._id}/lessons/${paidLesson._id}/access`)
      .set(bearer(student.token));
    assert.equal(locked.status, 403);

    const res = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    await PaymentSubmission.updateOne({ _id: res.body.data._id }, { status: "APPROVED" });

    const open = await request(app)
      .get(`/api/courses/${course._id}/lessons/${paidLesson._id}/access`)
      .set(bearer(student.token));
    assert.equal(open.status, 200);
    const enrollments = await Enrollment.find({ course: course._id });
    assert.equal(enrollments.length, 1);
    assert.equal(enrollments[0].paymentStatus, "paid");
  });

  it("REJECTED gives no access, shows the reason, and allows resubmission", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse();
    const utr = nextUtr();
    const res = await submit(student.token, { courseId: String(course._id), utr, paymentDate: today() });
    await PaymentSubmission.updateOne(
      { _id: res.body.data._id },
      { status: "REJECTED", rejectionReason: "Amount does not match" }
    );
    await reconcileApprovedPayments();
    assert.equal(await Enrollment.countDocuments({ course: course._id }), 0);

    const mine = await request(app).get("/api/payments/manual/submissions/mine").set(bearer(student.token));
    assert.equal(mine.body.data[0].status, "REJECTED");
    assert.equal(mine.body.data[0].rejectionReason, "Amount does not match");

    // The same UTR may be corrected and resubmitted after a rejection
    const resubmit = await submit(student.token, { courseId: String(course._id), utr, paymentDate: today() });
    assert.equal(resubmit.status, 201, JSON.stringify(resubmit.body));
  });

  it("the learner cannot change status through any EduPye API", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse();
    const res = await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    const id = res.body.data._id;
    for (const [method, path] of [
      ["patch", `/api/payments/manual/submissions/${id}`],
      ["put", `/api/payments/manual/submissions/${id}`],
      ["post", `/api/payments/manual/submissions/${id}/approve`],
    ] as const) {
      const r = await (request(app) as any)[method](path).set(bearer(student.token)).send({ status: "APPROVED" });
      assert.equal(r.status, 404, `${method} ${path}`);
    }
    assert.equal((await PaymentSubmission.findById(id))!.status, "PENDING_VERIFICATION");
  });
});

// ---------------------------------------------------------------------------
describe("Manual payments: screenshot privacy", () => {
  it("only the owner can read the screenshot; listings never include image bytes", async () => {
    await configurePayments();
    const owner = await createStudent();
    const other = await createStudent();
    const course = await createPaidCourse();
    const res = await submit(owner.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    const id = res.body.data._id;

    const own = await request(app).get(`/api/payments/manual/submissions/${id}/screenshot`).set(bearer(owner.token));
    assert.equal(own.status, 200);
    assert.equal(own.headers["content-type"], "image/png");
    assert.match(String(own.headers["cache-control"]), /no-store/);

    const foreign = await request(app).get(`/api/payments/manual/submissions/${id}/screenshot`).set(bearer(other.token));
    assert.equal(foreign.status, 404);
    assert.equal((await request(app).get(`/api/payments/manual/submissions/${id}/screenshot`)).status, 401);

    const mine = await request(app).get("/api/payments/manual/submissions/mine").set(bearer(owner.token));
    assert.equal(mine.body.data[0].screenshot, undefined);
    const otherList = await request(app).get("/api/payments/manual/submissions/mine").set(bearer(other.token));
    assert.equal(otherList.body.data.length, 0);
  });

  it("screenshots are not reachable under /uploads", async () => {
    await configurePayments();
    const student = await createStudent();
    const course = await createPaidCourse();
    await submit(student.token, { courseId: String(course._id), utr: nextUtr(), paymentDate: today() });
    const res = await request(app).get("/uploads/proof.png");
    assert.notEqual(res.status, 200);
  });
});

// ---------------------------------------------------------------------------
describe("Manual payments: 1:1 tuition (D11)", () => {
  async function createTuitionRequest(studentId: mongoose.Types.ObjectId, withAmount = true) {
    const teacher = await createUser({ userType: "teacher" });
    return TuitionRequest.create({
      studentId,
      subject: "Mathematics",
      classLevel: "Class 10",
      classFormat: "1:1",
      teachingMode: "online",
      status: "teacher_assigned",
      selectedTeacherId: teacher._id,
      pricingSnapshot: { studentHourlyRate: 500, teacherHourlyPayoutRate: 350, currency: "INR" },
      ...(withAmount ? { paymentAmount: 5000, paymentHours: 10 } : {}),
    } as any);
  }

  it("needs the admin-set amount before payment", async () => {
    await configurePayments();
    const student = await createStudent();
    const req = await createTuitionRequest(student.user._id as mongoose.Types.ObjectId, false);
    const res = await request(app)
      .get(`/api/payments/manual/quote?tuitionRequestId=${req._id}`)
      .set(bearer(student.token));
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "AMOUNT_NOT_SET");
  });

  it("cannot pay for another student's tuition request", async () => {
    await configurePayments();
    const owner = await createStudent();
    const other = await createStudent();
    const req = await createTuitionRequest(owner.user._id as mongoose.Types.ObjectId);
    const res = await submit(other.token, { tuitionRequestId: String(req._id), utr: nextUtr(), paymentDate: today() });
    assert.equal(res.status, 404);
  });

  it("pending does not enrol; APPROVED activates the enrolment with the admin-set hours", async () => {
    await configurePayments();
    const student = await createStudent();
    const req = await createTuitionRequest(student.user._id as mongoose.Types.ObjectId);
    const res = await submit(student.token, { tuitionRequestId: String(req._id), utr: nextUtr(), paymentDate: today() });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.amount, 5000);

    await reconcileApprovedPayments();
    assert.equal(await TuitionEnrollment.countDocuments({ requestId: req._id }), 0);

    await PaymentSubmission.updateOne({ _id: res.body.data._id }, { status: "APPROVED" });
    await reconcileApprovedPayments();
    await reconcileApprovedPayments();

    const enrollments = await TuitionEnrollment.find({ requestId: req._id });
    assert.equal(enrollments.length, 1);
    assert.equal(enrollments[0].hoursPurchased, 10);
    const txn = await TuitionTransaction.findOne({ requestId: req._id });
    assert.equal(txn?.paymentMethod, "manual_bank_upi");
    assert.equal(txn?.grossAmount, 5000);
    assert.equal((await TuitionRequest.findById(req._id))!.status, "enrolled");
  });
});

// ---------------------------------------------------------------------------
describe("D5: approval gates", () => {
  it("new institutions start pending and cannot invite members until approved", async () => {
    const owner = await createUser({ userType: "institution" });
    const token = generateSessionToken(owner);
    const created = await request(app)
      .post("/api/institutions")
      .set(bearer(token))
      .send({ name: "Pending Academy", institutionType: "training_institute" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const institution = await Institution.findOne({ owner: owner._id });
    assert.equal(institution?.status, "pending");

    const invite = await request(app)
      .post(`/api/institutions/${institution!._id}/members`)
      .set(bearer(token))
      .send({ email: uniqueEmail("invitee"), role: "trainer" });
    assert.equal(invite.status, 403);
    assert.equal(invite.body.code, "INSTITUTION_PENDING_APPROVAL");

    const dept = await request(app)
      .post(`/api/institutions/${institution!._id}/departments`)
      .set(bearer(token))
      .send({ name: "Sales" });
    assert.equal(dept.status, 403);

    // Approved by the admin application
    await Institution.updateOne({ _id: institution!._id }, { status: "active" });
    const afterApproval = await request(app)
      .post(`/api/institutions/${institution!._id}/departments`)
      .set(bearer(token))
      .send({ name: "Sales" });
    assert.notEqual(afterApproval.status, 403);
  });

  it("the owner cannot self-approve by updating the institution", async () => {
    const owner = await createUser({ userType: "institution" });
    const token = generateSessionToken(owner);
    await request(app).post("/api/institutions").set(bearer(token)).send({ name: "Self Approve Inc" });
    const institution = await Institution.findOne({ owner: owner._id });
    await request(app).put(`/api/institutions/${institution!._id}`).set(bearer(token)).send({ status: "active" });
    assert.equal((await Institution.findById(institution!._id))!.status, "pending");
  });

  it("registering as a provider starts pending approval", async () => {
    const email = uniqueEmail("provider");
    const res = await request(app)
      .post("/api/auth/register")
      .send({ email, password: "Str0ng!Passw0rd", name: "Provider", userType: "provider" });
    assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
    const user = await User.findOne({ email });
    assert.equal(user?.providerApprovalStatus, "pending");
  });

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

  it("unapproved teachers cannot publish paid courses and are queued for review", async () => {
    const teacher = await createUser({ userType: "teacher" });
    const token = generateSessionToken(teacher);
    const course = await draftCourse(teacher._id as mongoose.Types.ObjectId, 999);
    const res = await request(app).post(`/api/courses/${course._id}/publish`).set(bearer(token)).send({});
    assert.equal(res.status, 403);
    assert.equal((await Course.findById(course._id))!.status, "draft");
    assert.equal((await User.findById(teacher._id))!.providerApprovalStatus, "pending");
  });

  it("unapproved teachers can still publish free courses", async () => {
    const teacher = await createUser({ userType: "teacher" });
    const token = generateSessionToken(teacher);
    const course = await draftCourse(teacher._id as mongoose.Types.ObjectId, 0);
    const res = await request(app).post(`/api/courses/${course._id}/publish`).set(bearer(token)).send({});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await Course.findById(course._id))!.status, "published");
  });

  it("unapproved teachers cannot turn a published free course into a paid one", async () => {
    const teacher = await createUser({ userType: "teacher" });
    const token = generateSessionToken(teacher);
    const course = await draftCourse(teacher._id as mongoose.Types.ObjectId, 0);
    await Course.updateOne({ _id: course._id }, { status: "published" });
    const res = await request(app).put(`/api/courses/${course._id}`).set(bearer(token)).send({ price: 500 });
    assert.equal(res.status, 403);
    assert.equal((await Course.findById(course._id))!.price, 0);
  });

  it("approved providers can publish paid courses", async () => {
    const teacher = await createUser({ userType: "teacher", providerApprovalStatus: "approved" });
    const token = generateSessionToken(teacher);
    const course = await draftCourse(teacher._id as mongoose.Types.ObjectId, 999);
    const res = await request(app).post(`/api/courses/${course._id}/publish`).set(bearer(token)).send({});
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });
});
