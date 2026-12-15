/**
 * Admin Phase 4 (D-2: admins have full control of courses).
 *  - /api/admin/courses: list, detail, enrolments, create, edit, publish/unpublish/archive,
 *    owner reassignment and curriculum editing.
 *  - Access: Admin / Super Admin with the EduPye Academy module only.
 *  - The teacher's rules still apply: curriculum needed to publish, paid publishing needs an
 *    approved provider, everything audited.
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
import Enrollment from "../../models/Enrollment";
import PaymentSubmission from "../../models/PaymentSubmission";
import AuditLog from "../../models/AuditLog";
import TuitionProgram from "../../models/TuitionProgram";
import AcademyNotice from "../../models/AcademyNotice";
import { generateSessionToken } from "../../utils/token";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";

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
  const hash = await bcrypt.hash("Phase4-test-9x", 4);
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

async function makeCourse(provider: IUser, overrides: Record<string, unknown> = {}) {
  return Course.create({
    title: "Algebra Basics",
    slug: `course-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    description: "Course description",
    provider: provider._id,
    providerName: provider.name,
    category: "Maths",
    level: "Beginner",
    status: "draft",
    price: 0,
    sections: [{ title: "S1", order: 0, lessons: [{ title: "L1", type: "text", content: "x", order: 0 }] }],
    totalLessons: 1,
    ...overrides,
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

// ---------------------------------------------------------------------------
describe("Admin courses: access", () => {
  it("is limited to Admin / Super Admin with the EduPye Academy module", async () => {
    const anon = await request(app).get("/api/admin/courses");
    assert.equal(anon.status, 401);

    const { token: ops } = await createAdmin("Tuition Operations Admin");
    assert.equal((await request(app).get("/api/admin/courses").set(bearer(ops))).status, 403);

    const { token: noModule } = await createAdmin("Admin", { allowedModules: [1, 9] });
    assert.equal((await request(app).get("/api/admin/courses").set(bearer(noModule))).status, 403);

    const { token: admin } = await createAdmin("Admin");
    assert.equal((await request(app).get("/api/admin/courses").set(bearer(admin))).status, 200);
    const { token: sa } = await createAdmin("Super Admin");
    assert.equal((await request(app).get("/api/admin/courses").set(bearer(sa))).status, 200);
  });
});

describe("Admin courses: list, detail and enrolments", () => {
  it("lists every teacher's courses with filters, counts, enrolment and pending-payment figures", async () => {
    const { token } = await createAdmin("Admin");
    const t1 = await createUser({ userType: "teacher", name: "Tara Teacher", providerApprovalStatus: "approved" });
    const t2 = await createUser({ userType: "teacher", name: "Omar Owner" });
    const paid = await makeCourse(t1, { title: "Paid Physics", status: "published", price: 999 });
    await makeCourse(t2, { title: "Free Chemistry", status: "draft" });
    await makeCourse(t2, { title: "Old Biology", status: "archived" });
    const s1 = await createUser();
    const s2 = await createUser();
    await Enrollment.create({ learner: s1._id, course: paid._id, paymentStatus: "paid" } as any);
    await Enrollment.create({ learner: s2._id, course: paid._id, paymentStatus: "pending" } as any);
    await PaymentSubmission.create({
      purpose: "course", learner: s2._id, course: paid._id, purchaseKey: `course:${paid._id}:${s2._id}`,
      amount: 999, currency: "INR", reference: "R1", utr: "UTR99887766", paymentDate: new Date(),
      screenshot: { data: Buffer.from("x"), mimeType: "image/png", size: 1, sha256: "b".repeat(64) },
    } as any);

    const all = await request(app).get("/api/admin/courses").set(bearer(token));
    assert.equal(all.status, 200, all.text);
    assert.equal(all.body.total, 3);
    assert.deepEqual(all.body.counts, { published: 1, draft: 1, archived: 1 });
    const row = all.body.courses.find((c: any) => c.title === "Paid Physics");
    assert.equal(row.provider.name, "Tara Teacher");
    assert.equal(row.enrolments.total, 2);
    assert.deepEqual(row.enrolments.byPaymentStatus, { paid: 1, pending: 1 });
    assert.equal(row.pendingPayments, 1);
    assert.equal(row.sections, undefined, "the list never ships curricula");

    const paidOnly = await request(app).get("/api/admin/courses?pricing=paid").set(bearer(token));
    assert.equal(paidOnly.body.total, 1);
    const archived = await request(app).get("/api/admin/courses?status=archived").set(bearer(token));
    assert.equal(archived.body.courses[0].title, "Old Biology");
    const byOwner = await request(app).get("/api/admin/courses?search=omar").set(bearer(token));
    assert.equal(byOwner.body.total, 2, "search matches the owner's name");
    assert.equal((await request(app).get("/api/admin/courses?status=bogus").set(bearer(token))).status, 400);

    const detail = await request(app).get(`/api/admin/courses/${paid._id}`).set(bearer(token));
    assert.equal(detail.status, 200);
    assert.equal(detail.body.course.sections.length, 1);
    assert.equal(detail.body.enrolments.total, 2);
    assert.equal(detail.body.pendingPayments, 1);

    const enrol = await request(app).get(`/api/admin/courses/${paid._id}/enrollments?paymentStatus=pending`).set(bearer(token));
    assert.equal(enrol.status, 200);
    assert.equal(enrol.body.total, 1);
    assert.equal(enrol.body.enrollments[0].learner.id, String(s2._id));
    assert.ok(!JSON.stringify(enrol.body).includes("password"));

    assert.equal((await request(app).get(`/api/admin/courses/${new mongoose.Types.ObjectId()}`).set(bearer(token))).status, 404);
  });
});

describe("Admin courses: create and edit", () => {
  it("creates a draft course for an active teacher only", async () => {
    const { token } = await createAdmin("Admin");
    const teacher = await createUser({ userType: "teacher" });
    const student = await createUser();
    const { user: otherAdmin } = await createAdmin("Staff");

    await createUser({ userType: "teacher", status: "Archived" });
    const owners = await request(app).get("/api/admin/courses/owners").set(bearer(token));
    assert.equal(owners.status, 200, owners.text);
    assert.deepEqual(owners.body.owners.map((o: any) => o.id), [String(teacher._id)], "only active, non-admin teachers can own courses");

    for (const providerId of [String(student._id), String(otherAdmin._id), "nope"]) {
      const bad = await request(app).post("/api/admin/courses").set(bearer(token)).send({ providerId, title: "T", description: "D" });
      assert.equal(bad.status, 400, `owner ${providerId} must be refused`);
    }
    const res = await request(app)
      .post("/api/admin/courses")
      .set(bearer(token))
      .send({ providerId: String(teacher._id), title: "New Course", description: "About it", category: "Maths", level: "Beginner", price: 499 });
    assert.equal(res.status, 201, res.text);
    const stored = await Course.findById(res.body.course.id).lean();
    assert.equal(stored!.status, "draft");
    assert.equal(String(stored!.provider), String(teacher._id));
    assert.equal(stored!.price, 499);
    await flush();
    assert.ok(await waitForAudit({ action: "admin.course_created" }));
  });

  it("edits details and price, audits the price change, and keeps the paid-course gate", async () => {
    const { token } = await createAdmin("Admin");
    const unapproved = await createUser({ userType: "teacher", name: "Una Unapproved" });
    const course = await makeCourse(unapproved, { status: "published", price: 0 });

    const blocked = await request(app).patch(`/api/admin/courses/${course._id}`).set(bearer(token)).send({ price: 1500 });
    assert.equal(blocked.status, 409, blocked.text);
    assert.equal(blocked.body.code, "OWNER_NOT_APPROVED_PROVIDER");
    assert.match(blocked.body.message, /Una Unapproved/);
    assert.equal((await Course.findById(course._id).lean())!.price, 0, "a refused change is not saved");

    const approved = await createUser({ userType: "teacher", providerApprovalStatus: "approved" });
    const paidCourse = await makeCourse(approved, { status: "published", price: 1000 });
    const ok = await request(app).patch(`/api/admin/courses/${paidCourse._id}`).set(bearer(token)).send({ price: 1200, title: "Renamed" });
    assert.equal(ok.status, 200, ok.text);
    const stored = await Course.findById(paidCourse._id).lean();
    assert.equal(stored!.price, 1200);
    assert.equal(stored!.title, "Renamed");
    await flush();
    const audit: any = await waitForAudit({ action: "admin.course_updated" });
    assert.deepEqual(audit.details.price, { from: 1000, to: 1200 });

    assert.equal((await request(app).patch(`/api/admin/courses/${paidCourse._id}`).set(bearer(token)).send({ price: -5 })).status, 400);
    assert.equal((await request(app).patch(`/api/admin/courses/${paidCourse._id}`).set(bearer(token)).send({ title: "  " })).status, 400);
    assert.equal((await request(app).patch(`/api/admin/courses/${paidCourse._id}`).set(bearer(token)).send({ status: "archived" })).status, 400, "status only changes through /status");
  });
});

describe("Admin courses: publish, unpublish, archive", () => {
  it("needs a reason to take a live course down; enrolments are kept", async () => {
    const { token } = await createAdmin("Super Admin");
    const teacher = await createUser({ userType: "teacher", providerApprovalStatus: "approved" });
    const course = await makeCourse(teacher, { status: "published", price: 800 });
    const learner = await createUser();
    await Enrollment.create({ learner: learner._id, course: course._id, paymentStatus: "paid" } as any);

    const noReason = await request(app).patch(`/api/admin/courses/${course._id}/status`).set(bearer(token)).send({ status: "archived" });
    assert.equal(noReason.status, 400);

    const res = await request(app).patch(`/api/admin/courses/${course._id}/status`).set(bearer(token)).send({ status: "archived", reason: "Outdated syllabus" });
    assert.equal(res.status, 200, res.text);
    assert.equal((await Course.findById(course._id).lean())!.status, "archived");
    assert.equal(await Enrollment.countDocuments({ course: course._id }), 1);
    await flush();
    const audit: any = await waitForAudit({ action: "admin.course_status_changed" });
    assert.equal(audit.details.reason, "Outdated syllabus");

    const again = await request(app).patch(`/api/admin/courses/${course._id}/status`).set(bearer(token)).send({ status: "archived" });
    assert.equal(again.status, 409);
    const stale = await request(app).patch(`/api/admin/courses/${course._id}/status`).set(bearer(token)).send({ status: "draft", expectedStatus: "published" });
    assert.equal(stale.status, 409, "a change made on a stale screen is refused");

    const republish = await request(app).patch(`/api/admin/courses/${course._id}/status`).set(bearer(token)).send({ status: "published" });
    assert.equal(republish.status, 200, republish.text);
  });

  it("applies the teacher's publishing rules: curriculum required, paid needs an approved owner", async () => {
    const { token } = await createAdmin("Admin");
    const teacher = await createUser({ userType: "teacher" });
    const empty = await makeCourse(teacher, { sections: [], totalLessons: 0 });
    const noCurriculum = await request(app).patch(`/api/admin/courses/${empty._id}/status`).set(bearer(token)).send({ status: "published" });
    assert.equal(noCurriculum.status, 400);
    assert.match(noCurriculum.body.message, /curriculum/i);

    const paid = await makeCourse(teacher, { price: 700 });
    const gated = await request(app).patch(`/api/admin/courses/${paid._id}/status`).set(bearer(token)).send({ status: "published" });
    assert.equal(gated.status, 409);
    assert.equal(gated.body.code, "OWNER_NOT_APPROVED_PROVIDER");
    assert.equal((await Course.findById(paid._id).lean())!.status, "draft");

    const free = await makeCourse(teacher);
    const ok = await request(app).patch(`/api/admin/courses/${free._id}/status`).set(bearer(token)).send({ status: "published" });
    assert.equal(ok.status, 200, ok.text);
  });
});

describe("Admin courses: owner reassignment", () => {
  it("needs a reason and an eligible new owner, and never hands a live paid course to an unapproved provider", async () => {
    const { token } = await createAdmin("Admin");
    const from = await createUser({ userType: "teacher", providerApprovalStatus: "approved" });
    const unapproved = await createUser({ userType: "teacher" });
    const approved = await createUser({ userType: "teacher", name: "Ann Approved", providerApprovalStatus: "approved" });
    const archivedTeacher = await createUser({ userType: "teacher", status: "Archived" });
    const student = await createUser();
    const course = await makeCourse(from, { status: "published", price: 1200 });
    const url = `/api/admin/courses/${course._id}/owner`;

    assert.equal((await request(app).patch(url).set(bearer(token)).send({ providerId: String(approved._id) })).status, 400, "reason required");
    for (const u of [student, archivedTeacher]) {
      const r = await request(app).patch(url).set(bearer(token)).send({ providerId: String(u._id), reason: "Handover" });
      assert.equal(r.status, 400, "ineligible owner refused");
    }
    const gated = await request(app).patch(url).set(bearer(token)).send({ providerId: String(unapproved._id), reason: "Handover" });
    assert.equal(gated.status, 409);
    assert.equal(gated.body.code, "OWNER_NOT_APPROVED_PROVIDER");
    assert.equal((await request(app).patch(url).set(bearer(token)).send({ providerId: String(from._id), reason: "Handover" })).status, 409, "already the owner");
    const staleOwner = await request(app).patch(url).set(bearer(token)).send({ providerId: String(approved._id), reason: "Handover", expectedOwnerId: String(unapproved._id) });
    assert.equal(staleOwner.status, 409, "stale owner refused");

    const ok = await request(app).patch(url).set(bearer(token)).send({ providerId: String(approved._id), reason: "Teacher left EduPye" });
    assert.equal(ok.status, 200, ok.text);
    const stored = await Course.findById(course._id).lean();
    assert.equal(String(stored!.provider), String(approved._id));
    assert.equal(stored!.providerName, "Ann Approved");
    await flush();
    const audit: any = await waitForAudit({ action: "admin.course_owner_changed" });
    assert.equal(audit.details.from, String(from._id));
    assert.equal(audit.details.reason, "Teacher left EduPye");

    // A draft course may go to an unapproved teacher (the gate applies when it is published).
    const draft = await makeCourse(from, { price: 500 });
    const draftMove = await request(app).patch(`/api/admin/courses/${draft._id}/owner`).set(bearer(token)).send({ providerId: String(unapproved._id), reason: "Handover" });
    assert.equal(draftMove.status, 200, draftMove.text);
  });
});

describe("Admin courses: curriculum", () => {
  it("adds, edits and removes sections and lessons, audited", async () => {
    const { token } = await createAdmin("Admin");
    const teacher = await createUser({ userType: "teacher" });
    const course = await makeCourse(teacher, { sections: [], totalLessons: 0 });
    const base = `/api/admin/courses/${course._id}`;

    const sec = await request(app).post(`${base}/sections`).set(bearer(token)).send({ title: "Intro" });
    assert.equal(sec.status, 200, sec.text);
    const sectionId = String((await Course.findById(course._id).lean())!.sections[0]._id);

    const les = await request(app)
      .post(`${base}/sections/${sectionId}/lessons`)
      .set(bearer(token))
      .send({ title: "Welcome", contentType: "article", articleContent: "Hello", isPreviewFree: true });
    assert.equal(les.status, 200, les.text);
    let stored = await Course.findById(course._id).lean();
    const lessonId = String(stored!.sections[0].lessons[0]._id);
    assert.equal(stored!.totalLessons, 1);

    const upd = await request(app).put(`${base}/sections/${sectionId}/lessons/${lessonId}`).set(bearer(token)).send({ title: "Welcome!" });
    assert.equal(upd.status, 200, upd.text);
    const updSec = await request(app).put(`${base}/sections/${sectionId}`).set(bearer(token)).send({ title: "Introduction" });
    assert.equal(updSec.status, 200, updSec.text);
    stored = await Course.findById(course._id).lean();
    assert.equal(stored!.sections[0].title, "Introduction");
    assert.equal(stored!.sections[0].lessons[0].title, "Welcome!");

    assert.equal((await request(app).delete(`${base}/sections/${sectionId}/lessons/${lessonId}`).set(bearer(token))).status, 200);
    assert.equal((await request(app).delete(`${base}/sections/${sectionId}`).set(bearer(token))).status, 200);
    assert.equal((await Course.findById(course._id).lean())!.sections.length, 0);

    await flush();
    assert.ok(await waitForAudit({ action: "admin.course_content_changed" }, 6));
    assert.equal(await AuditLog.countDocuments({ action: "admin.course_content_changed" }), 6);
    assert.equal((await request(app).post(`${base}/sections`).set(bearer(token)).send({ title: "" })).status, 400);
  });
});

// ---------------------------------------------------------------------------
describe("Admin takedown lock (owner decision)", () => {
  it("an admin takedown records a lock with its reason, and only an admin can lift it", async () => {
    const { token } = await createAdmin("Admin");
    const teacher = await createUser({ userType: "teacher", providerApprovalStatus: "approved" });
    const course = await makeCourse(teacher, { status: "published", price: 900 });

    const down = await request(app).patch(`/api/admin/courses/${course._id}/status`).set(bearer(token)).send({ status: "draft", reason: "Copyright complaint" });
    assert.equal(down.status, 200, down.text);
    const locked: any = await Course.findById(course._id).lean();
    assert.ok(locked.adminLock?.lockedAt, "lock set");
    assert.equal(locked.adminLock.reason, "Copyright complaint");

    // Teachers have no course write routes in the EduPye app (owner decision, 2026-12-14).
    const teacherAuth = bearer(generateSessionToken(teacher));
    assert.equal((await request(app).post(`/api/courses/${course._id}/publish`).set(teacherAuth).send({})).status, 404);
    assert.equal((await Course.findById(course._id).lean())!.status, "draft");

    const lift = await request(app).delete(`/api/admin/courses/${course._id}/lock`).set(bearer(token));
    assert.equal(lift.status, 200, lift.text);
    assert.ok(await waitForAudit({ action: "admin.course_lock_lifted" }));
    assert.equal((await request(app).delete(`/api/admin/courses/${course._id}/lock`).set(bearer(token))).status, 409);
  });

  it("an admin publishing a locked course releases the lock", async () => {
    const { token } = await createAdmin("Super Admin");
    const teacher = await createUser({ userType: "teacher" });
    const course = await makeCourse(teacher, { status: "published" });
    await request(app).patch(`/api/admin/courses/${course._id}/status`).set(bearer(token)).send({ status: "archived", reason: "Review" });
    assert.ok(((await Course.findById(course._id).lean()) as any).adminLock);
    const pub = await request(app).patch(`/api/admin/courses/${course._id}/status`).set(bearer(token)).send({ status: "published" });
    assert.equal(pub.status, 200, pub.text);
    const stored: any = await Course.findById(course._id).lean();
    assert.equal(stored.status, "published");
    assert.equal(stored.adminLock, null);
    const detail = await request(app).get(`/api/admin/courses/${course._id}`).set(bearer(token));
    assert.equal(detail.body.course.adminLock, null);
  });
});

// ---------------------------------------------------------------------------
describe("Programme removal archives (owner decision)", () => {
  it("archives a programme with students or history, deletes only an empty one, and can restore", async () => {
    const { user: admin, token } = await createAdmin("Tuition Operations Admin");
    const student = await createUser();
    const withStudents = await TuitionProgram.create({ title: "Physics", code: "PRG-P4A", subject: "Physics", grade: "Class 12", enrolledStudentIds: [student._id], status: "active" } as any);
    const withHistory = await TuitionProgram.create({ title: "Chemistry", code: "PRG-P4B", subject: "Chemistry", grade: "Class 11", status: "active" } as any);
    await AcademyNotice.create({ title: "Holiday", message: "No class", audience: "Specific Batch", programId: withHistory._id, priority: "Normal", postedBy: admin._id } as any);
    const empty = await TuitionProgram.create({ title: "Biology", code: "PRG-P4C", subject: "Biology", grade: "Class 10", status: "active" } as any);

    for (const p of [withStudents, withHistory]) {
      const res = await request(app).delete(`/api/admin/tuition/programs/${p._id}`).set(bearer(token));
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.archived, true);
      assert.equal((await TuitionProgram.findById(p._id).lean())!.status, "archived");
    }
    assert.ok(await waitForAudit({ action: "admin.tuition_program_archived" }, 2));
    assert.equal((await request(app).delete(`/api/admin/tuition/programs/${withStudents._id}`).set(bearer(token))).status, 409, "already archived");

    const gone = await request(app).delete(`/api/admin/tuition/programs/${empty._id}`).set(bearer(token));
    assert.equal(gone.status, 200, gone.text);
    assert.equal(gone.body.archived, false);
    assert.equal(await TuitionProgram.countDocuments({ _id: empty._id }), 0);
    assert.ok(await waitForAudit({ action: "admin.tuition_program_deleted" }));

    const active = await request(app).get("/api/admin/tuition/programs").set(bearer(token));
    assert.equal(active.body.programs.length, 0, "archived programmes are left out of the default list");
    const all = await request(app).get("/api/admin/tuition/programs?includeArchived=true").set(bearer(token));
    assert.equal(all.body.programs.length, 2);

    const restore = await request(app).put(`/api/admin/tuition/programs/${withStudents._id}`).set(bearer(token)).send({ status: "active" });
    assert.equal(restore.status, 200, restore.text);
    assert.equal((await TuitionProgram.findById(withStudents._id).lean())!.status, "active");
    assert.deepEqual((await TuitionProgram.findById(withStudents._id).lean())!.enrolledStudentIds.map(String), [String(student._id)], "roster kept");
  });
});
