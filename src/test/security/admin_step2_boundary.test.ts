/**
 * Repository boundary plan, step 2 (owner decisions 2026-12-14):
 *  - teachers record attendance, tests and marks in EduPye; the admin app only reads reports;
 *  - teacher pay is not tracked here (payroll, payouts and EduPye-accounts endpoints are gone);
 *  - admins can add teachers directly (teachers can still register and wait for approval);
 *  - analytics and the all-enrolments list; money for Admin and Super Admin only;
 *  - course files are uploaded by admins.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";
import bcrypt from "bcryptjs";
import fs from "fs";
import path from "path";
import { startTestEnvironment, stopTestEnvironment, clearDatabase, uniqueEmail } from "./setup";
import User, { IUser } from "../../models/User";
import TuitionProgram from "../../models/TuitionProgram";
import LiveClassSession from "../../models/LiveClassSession";
import TuitionAttendance from "../../models/TuitionAttendance";
import TuitionProgramAssessment from "../../models/TuitionProgramAssessment";
import Course from "../../models/Course";
import Enrollment from "../../models/Enrollment";
import AuditLog from "../../models/AuditLog";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";
import { monthRangeIst } from "../../controllers/academy_controller";
import { generateSessionToken } from "../../utils/token";

let app: Express;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const flush = () => new Promise((resolve) => setImmediate(resolve));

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
  const hash = await bcrypt.hash("Step2-test-9x", 4);
  const user = await createUser({
    role: adminRole,
    adminRole,
    tokenVersion: 0,
    status: "Active",
    username: `${adminRole.replace(/\s+/g, "").toLowerCase()}${Date.now()}${Math.floor(Math.random() * 1000)}`,
    password: hash,
    ...overrides,
  });
  return { user, token: generateAdminToken(user) };
}

const programme = (students: any[] = [], teachers: any[] = []) =>
  TuitionProgram.create({
    title: "Physics",
    code: `PRG-${Math.random().toString(36).slice(2, 8)}`,
    subject: "Physics",
    schedule: [],
    teacherIds: teachers,
    enrolledStudentIds: students,
    status: "active",
  } as any);

before(async () => {
  app = await startTestEnvironment();
});
after(async () => {
  await stopTestEnvironment();
});
beforeEach(async () => {
  await clearDatabase();
});

describe("Admin entry screens and teacher-pay endpoints are gone", () => {
  it("returns 404 for attendance/exam entry, payroll, payouts and EduPye accounts", async () => {
    const { token } = await createAdmin("Super Admin");
    const calls = [
      request(app).get("/api/admin/academy/attendance").set(bearer(token)),
      request(app).post("/api/admin/academy/attendance").set(bearer(token)).send({}),
      request(app).get("/api/admin/academy/exams").set(bearer(token)),
      request(app).post("/api/admin/academy/exams").set(bearer(token)).send({}),
      request(app).get("/api/admin/academy/payroll").set(bearer(token)),
      request(app).get("/api/admin/tuition/payouts").set(bearer(token)),
      request(app).get("/api/admin/edupye-accounts").set(bearer(token)),
    ];
    (await Promise.all(calls)).forEach((res, i) => assert.equal(res.status, 404, `call ${i}: ${res.status}`));
  });
});

describe("Read-only academic reports", () => {
  it("attendance: prefers the teacher's record, else the live-class log", async () => {
    const { token } = await createAdmin("Tuition Operations Admin");
    const teacher = await createUser({ userType: "teacher", name: "Tara Teacher" });
    const [a, b] = await Promise.all([createUser({ name: "Anu" }), createUser({ name: "Bala" })]);
    const outsider = await createUser({ name: "Zed" });
    const prog = await programme([a._id, b._id], [teacher._id]);
    const base = { hostId: teacher._id, hostRole: "teacher", batchId: prog._id, status: "ended" };
    const logged = await LiveClassSession.create({
      ...base,
      title: "Logged class",
      startedAt: new Date(Date.now() - 7200000),
      endedAt: new Date(Date.now() - 3600000),
      attendanceLogs: [
        { userId: a._id, name: "Anu", role: "student" },
        { userId: outsider._id, name: "Zed", role: "student" },
        { userId: teacher._id, name: "Tara", role: "host" },
      ],
    } as any);
    const marked = await LiveClassSession.create({
      ...base,
      title: "Marked class",
      startedAt: new Date(Date.now() - 1800000),
      endedAt: new Date(),
      attendanceLogs: [{ userId: a._id, name: "Anu", role: "student" }],
    } as any);
    // The teacher's manual record overrides the join log: Anu absent, Bala late (counts as attended).
    await TuitionAttendance.create({
      sessionId: marked._id,
      providerId: teacher._id,
      records: [
        { studentId: a._id, status: "absent" },
        { studentId: b._id, status: "late" },
      ],
    } as any);
    // Scheduled (not held) classes and other programmes are not counted.
    await LiveClassSession.create({ ...base, title: "Future", status: "scheduled" } as any);

    const res = await request(app)
      .get(`/api/admin/academy/reports/attendance?programId=${prog._id}`)
      .set(bearer(token));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.classesHeld, 2);
    const byTitle = Object.fromEntries(res.body.classes.map((c: any) => [c.title, c]));
    assert.equal(byTitle["Logged class"].source, "live_class_log");
    assert.equal(byTitle["Logged class"].present, 1, "outsiders and the host are not counted");
    assert.equal(byTitle["Marked class"].source, "teacher");
    assert.equal(byTitle["Marked class"].present, 1);
    assert.equal(byTitle["Marked class"].teacherName, "Tara Teacher");
    const byName = Object.fromEntries(res.body.students.map((s: any) => [s.name, s]));
    assert.equal(byName.Anu.classesAttended, 1);
    assert.equal(byName.Anu.attendancePercent, 50);
    assert.equal(byName.Bala.classesAttended, 1);
    assert.equal(byName.Zed, undefined);
    void logged;
  });

  it("attendance: shows null, not 0%, when no class has been held", async () => {
    const { token } = await createAdmin("Admin");
    const s = await createUser({ name: "New" });
    const prog = await programme([s._id]);
    const res = await request(app).get(`/api/admin/academy/reports/attendance?programId=${prog._id}`).set(bearer(token));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.students[0].attendancePercent, null);
  });

  it("results: counts MCQ percentages and only graded assignments", async () => {
    const { token } = await createAdmin("Admin");
    const teacher = await createUser({ userType: "teacher" });
    const [a, b] = await Promise.all([createUser({ name: "Anu" }), createUser({ name: "Bala" })]);
    const prog = await programme([a._id, b._id], [teacher._id]);
    const common = { programId: prog._id, assignedBy: teacher._id, totalMarks: 50 };
    await TuitionProgramAssessment.create({
      ...common,
      type: "mcq_test",
      title: "Quiz",
      submissions: [{ studentId: a._id, score: 40, totalMarks: 50, percentage: 80 }],
    } as any);
    await TuitionProgramAssessment.create({
      ...common,
      type: "assignment",
      title: "Essay",
      submissions: [
        { studentId: a._id, grade: 30 },
        { studentId: b._id }, // submitted, not graded yet
      ],
    } as any);

    const res = await request(app).get(`/api/admin/academy/reports/results?programId=${prog._id}`).set(bearer(token));
    assert.equal(res.status, 200, res.text);
    const byTitle = Object.fromEntries(res.body.assessments.map((x: any) => [x.title, x]));
    assert.equal(byTitle.Quiz.averagePercent, 80);
    assert.equal(byTitle.Essay.averagePercent, 60, "ungraded work is not averaged in as 0");
    const byName = Object.fromEntries(res.body.students.map((s: any) => [s.name, s]));
    assert.equal(byName.Anu.averagePercent, 70);
    assert.equal(byName.Anu.workSubmitted, 2);
    assert.equal(byName.Bala.averagePercent, null);
    assert.equal(byName.Bala.workSubmitted, 1);
  });

  it("reports are read-only and need a valid programme", async () => {
    const { token } = await createAdmin("Admin");
    const bad = await request(app).get("/api/admin/academy/reports/results?programId=nope").set(bearer(token));
    assert.equal(bad.status, 400);
    const missing = await request(app)
      .get("/api/admin/academy/reports/attendance?programId=64b000000000000000000000")
      .set(bearer(token));
    assert.equal(missing.status, 404);
    const write = await request(app).post("/api/admin/academy/reports/attendance").set(bearer(token)).send({});
    assert.equal(write.status, 404);
  });
});

describe("Finance month range (India time)", () => {
  it("covers exactly the calendar month in IST", () => {
    const feb = monthRangeIst("2026-02")!;
    assert.equal(feb.start.toISOString(), "2026-01-31T18:30:00.000Z");
    assert.equal(feb.end.toISOString(), "2026-02-28T18:30:00.000Z");
    // 1 March 00:10 IST is outside February; 28 Feb 23:50 IST is inside.
    const mar1 = new Date("2026-02-28T18:40:00.000Z");
    const feb28 = new Date("2026-02-28T18:20:00.000Z");
    assert.ok(!(mar1 >= feb.start && mar1 < feb.end));
    assert.ok(feb28 >= feb.start && feb28 < feb.end);
    assert.equal(monthRangeIst("2026-13"), null);
    assert.equal(monthRangeIst("Feb 2026"), null);
  });

  it("rejects a malformed month instead of guessing", async () => {
    const { token } = await createAdmin("Admin");
    const res = await request(app).get("/api/admin/academy/finance/summary?month=2026-2").set(bearer(token));
    assert.equal(res.status, 400, res.text);
  });
});

describe("Admins add teachers", () => {
  it("creates an approved teacher with a permanent code and e-mails a setup link", async () => {
    const { token } = await createAdmin("Tuition Operations Admin");
    const prog = await programme();
    const email = uniqueEmail("newteacher");
    const res = await request(app)
      .post("/api/admin/tuition/teachers")
      .set(bearer(token))
      .send({ name: "Nila Teacher", email: email.toUpperCase(), programId: String(prog._id) });
    await flush();
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.setupLinkSent, true);
    assert.equal(res.body.temporaryPassword, undefined, "no password is returned when the link is sent");
    assert.match(res.body.teacher.teacherCode, /^TCH-/);

    const saved: any = await User.findOne({ email }).lean();
    assert.ok(saved, "stored with a lower-case e-mail");
    assert.equal(saved.activeRole, "teacher");
    assert.equal(saved.isTuitionTeacher, true);
    assert.equal(saved.tuitionApprovalStatus, "approved");
    assert.equal(saved.providerApprovalStatus, "approved");
    assert.ok(String(saved.password).startsWith("$2"), "password is a random bcrypt hash");
    assert.ok(!saved.adminRole, "never an admin account");

    const updated: any = await TuitionProgram.findById(prog._id).lean();
    assert.deepEqual(updated.teacherIds.map(String), [String(saved._id)]);
    const audit = await AuditLog.findOne({ action: "admin.tuition_teacher_created" }).lean();
    assert.ok(audit, "the addition is audited");
  });

  it("refuses duplicates, missing fields and bad programmes", async () => {
    const { token } = await createAdmin("Admin");
    const existing = await createUser({ userType: "teacher" });
    const dup = await request(app).post("/api/admin/tuition/teachers").set(bearer(token)).send({ name: "X", email: existing.email });
    assert.equal(dup.status, 409, dup.text);
    const noEmail = await request(app).post("/api/admin/tuition/teachers").set(bearer(token)).send({ name: "X" });
    assert.equal(noEmail.status, 400);
    const badEmail = await request(app).post("/api/admin/tuition/teachers").set(bearer(token)).send({ name: "X", email: "nope" });
    assert.equal(badEmail.status, 400);
    const badProg = await request(app)
      .post("/api/admin/tuition/teachers")
      .set(bearer(token))
      .send({ name: "X", email: uniqueEmail("t"), programId: "64b000000000000000000000" });
    assert.equal(badProg.status, 404);
    assert.equal(await User.countDocuments({ name: "X" }), 0, "nothing is created on a refused request");
  });

  it("is admin-application only", async () => {
    const teacher = await createUser({ userType: "teacher" });
    const res = await request(app)
      .post("/api/admin/tuition/teachers")
      .set(bearer(generateSessionToken(teacher as any)))
      .send({ name: "Y", email: uniqueEmail("y") });
    assert.ok([401, 403].includes(res.status), res.text);
  });
});

describe("Analytics and the all-enrolments list", () => {
  async function seedCourse() {
    const owner = await createUser({ userType: "teacher" });
    const course = await Course.create({
      title: "Algebra",
      slug: `alg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      description: "x",
      provider: owner._id,
      level: "Beginner",
      status: "published",
      price: 0,
    } as any);
    const learner = await createUser({ name: "Learner One" });
    await Enrollment.create({ learner: learner._id, course: course._id, paymentStatus: "free", enrolledAt: new Date() } as any);
    await LiveClassSession.create({
      title: "Class",
      hostId: owner._id,
      hostRole: "teacher",
      status: "ended",
      startedAt: new Date(Date.now() - 3600000),
      endedAt: new Date(),
    } as any);
    return { course, learner, owner };
  }

  it("shows money to Admin / Super Admin and null to Tuition Ops", async () => {
    await seedCourse();
    const { token: admin } = await createAdmin("Admin");
    const { token: ops } = await createAdmin("Tuition Operations Admin");
    const a = await request(app).get("/api/admin/analytics?months=3").set(bearer(admin));
    assert.equal(a.status, 200, a.text);
    assert.equal(a.body.data.months.length, 3);
    assert.equal(a.body.data.totals.courseEnrolments, 1);
    assert.equal(a.body.data.totals.courseRevenue, 0);
    assert.equal(a.body.data.topCourses[0].title, "Algebra");
    assert.equal(a.body.data.topCourses[0].revenue, 0);
    assert.equal(a.body.data.teacherActivity[0].classesHeld, 1);
    assert.equal(a.body.data.teacherActivity[0].hoursTaught, 1);

    const o = await request(app).get("/api/admin/analytics").set(bearer(ops));
    assert.equal(o.status, 200, o.text);
    assert.equal(o.body.data.totals.courseRevenue, null);
    assert.ok(o.body.data.months.every((m: any) => m.revenue === null));
    assert.equal(o.body.data.topCourses[0].revenue, null);

    const bad = await request(app).get("/api/admin/analytics?months=99").set(bearer(admin));
    assert.equal(bad.status, 400);
  });

  it("lists course enrolments (Admin only) and programme enrolments, with search", async () => {
    const { course, learner } = await seedCourse();
    const other = await createUser({ name: "Someone Else" });
    await programme([learner._id, other._id]);
    const { token: admin } = await createAdmin("Admin");
    const { token: ops } = await createAdmin("Tuition Operations Admin");

    const courses = await request(app).get(`/api/admin/enrollments?type=course&courseId=${course._id}`).set(bearer(admin));
    assert.equal(courses.status, 200, courses.text);
    assert.equal(courses.body.total, 1);
    assert.equal(courses.body.enrollments[0].course.title, "Algebra");

    const opsCourses = await request(app).get("/api/admin/enrollments?type=course").set(bearer(ops));
    assert.equal(opsCourses.status, 403);

    const progs = await request(app).get("/api/admin/enrollments?type=programme").set(bearer(ops));
    assert.equal(progs.status, 200, progs.text);
    assert.equal(progs.body.total, 2);

    const searched = await request(app).get("/api/admin/enrollments?type=programme&q=someone").set(bearer(ops));
    assert.equal(searched.body.total, 1);
    assert.equal(searched.body.enrollments[0].learner.name, "Someone Else");

    const bad = await request(app).get("/api/admin/enrollments?type=other").set(bearer(admin));
    assert.equal(bad.status, 400);
  });
});

describe("Course files are uploaded by admins", () => {
  it("accepts an admin upload and refuses Tuition Ops", async () => {
    const PNG = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64"
    );
    const { token: admin } = await createAdmin("Admin");
    const { token: ops } = await createAdmin("Tuition Operations Admin");
    const ok = await request(app).post("/api/admin/courses/upload-asset").set(bearer(admin)).attach("file", PNG, "thumb.png");
    assert.equal(ok.status, 200, ok.text);
    assert.match(ok.body.data.fileUrl, /^\/uploads\/courses\//);
    await fs.promises.unlink(path.resolve(ok.body.data.fileUrl.replace(/^\//, ""))).catch(() => undefined);

    const refused = await request(app).post("/api/admin/courses/upload-asset").set(bearer(ops)).attach("file", PNG, "thumb.png");
    assert.equal(refused.status, 403);
  });
});
