/**
 * Repository boundary plan, step 3 (owner decision D-12, 2026-12-14):
 *  - the 1:1 tuition marketplace is gone; tuition runs through Programmes only;
 *  - a programme's teachers cancel, reschedule or restore one class, with a reason, in EduPye;
 *  - they record attendance for a held class; the admin report shows it as the teacher's record.
 *  - M-3: Google sign-in no longer undoes an admin's reject or revoke; M-5: no sample enquiries are written.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";
import bcrypt from "bcryptjs";
import { startTestEnvironment, stopTestEnvironment, clearDatabase, uniqueEmail } from "./setup";
import User, { IUser } from "../../models/User";
import TuitionProgram from "../../models/TuitionProgram";
import LiveClassSession from "../../models/LiveClassSession";
import TuitionAttendance from "../../models/TuitionAttendance";
import AuditLog from "../../models/AuditLog";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";
import { generateSessionToken } from "../../utils/token";
import { authenticateWithGoogle } from "../../services/auth_service";
import AcademyEnquiry from "../../models/AcademyEnquiry";

let app: Express;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const tokenFor = (user: IUser) => bearer(generateSessionToken(user as any));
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

/** A date N days from today (UTC), as YYYY-MM-DD. */
const dayAhead = (n: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** A programme in UTC with a 10:00-11:00 class every day. */
const programme = (students: any[], teachers: any[]) =>
  TuitionProgram.create({
    title: "Physics",
    code: `PRG-${Math.random().toString(36).slice(2, 8)}`,
    subject: "Physics",
    timezone: "UTC",
    schedule: DAYS.map((day) => ({ day, startTime: "10:00", endTime: "11:00" })),
    teacherIds: teachers,
    enrolledStudentIds: students,
    status: "active",
  } as any);

async function setup() {
  const teacher = await createUser({ userType: "teacher", name: "Tara Teacher" });
  const student = await createUser({ name: "Anu" });
  const other = await createUser({ name: "Bala" });
  const outsider = await createUser({ name: "Zed" });
  const prog = await programme([student._id, other._id], [teacher._id]);
  return { teacher, student, other, outsider, prog, base: `/api/tuition/programs/${prog._id}/classes` };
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

describe("1:1 tuition marketplace is gone", () => {
  it("returns 404 for the marketplace, student portal and provider studio", async () => {
    const user = await createUser();
    const calls = [
      request(app).get("/api/tuition/marketplace/providers").set(tokenFor(user)),
      request(app).get("/api/tuition/student/overview").set(tokenFor(user)),
      request(app).get("/api/tuition/provider/dashboard").set(tokenFor(user)),
      request(app).post("/api/tuition/requests").set(tokenFor(user)).send({}),
      request(app).post("/api/tuition/reviews").set(tokenFor(user)).send({}),
    ];
    (await Promise.all(calls)).forEach((res, i) => assert.equal(res.status, 404, `call ${i}: ${res.status}`));
  });
});

describe("Programme classes: who can see and change them", () => {
  it("members list classes; outsiders cannot; only teachers can change them", async () => {
    const { teacher, student, outsider, base } = await setup();
    const asStudent = await request(app).get(base).set(tokenFor(student));
    assert.equal(asStudent.status, 200, asStudent.text);
    assert.equal(asStudent.body.canManage, false);
    assert.equal(asStudent.body.heldClasses, undefined, "students do not see attendance details");
    assert.ok(asStudent.body.classes.some((c: any) => c.date === dayAhead(3)));

    const asTeacher = await request(app).get(base).set(tokenFor(teacher));
    assert.equal(asTeacher.status, 200);
    assert.equal(asTeacher.body.canManage, true);
    assert.deepEqual(asTeacher.body.heldClasses, []);

    assert.equal((await request(app).get(base).set(tokenFor(outsider))).status, 403);
    const studentCancel = await request(app)
      .post(`${base}/cancel`)
      .set(tokenFor(student))
      .send({ date: dayAhead(3), startTime: "10:00", reason: "Exam" });
    assert.equal(studentCancel.status, 403);
    assert.equal((await request(app).get(base)).status, 401);
    assert.equal((await request(app).get("/api/tuition/programs/not-an-id/classes").set(tokenFor(teacher))).status, 400);
  });
});

describe("Cancel, reschedule and restore a class", () => {
  it("cancels with a reason, shows it in the schedule, and restores it", async () => {
    const { teacher, student, prog, base } = await setup();
    const date = dayAhead(3);
    const noReason = await request(app).post(`${base}/cancel`).set(tokenFor(teacher)).send({ date, startTime: "10:00" });
    assert.equal(noReason.status, 400);
    const notInTimetable = await request(app)
      .post(`${base}/cancel`)
      .set(tokenFor(teacher))
      .send({ date, startTime: "09:00", reason: "Ill" });
    assert.equal(notInTimetable.status, 404);

    const cancel = await request(app)
      .post(`${base}/cancel`)
      .set(tokenFor(teacher))
      .send({ date, startTime: "10:00", reason: "Teacher unwell" });
    assert.equal(cancel.status, 200, cancel.text);

    const schedule = await request(app).get("/api/tuition/my-schedule").set(tokenFor(student));
    assert.equal(schedule.status, 200);
    const cls = schedule.body.sessions.find((s: any) => s.originalDate === date);
    assert.equal(cls.status, "cancelled");
    assert.equal(cls.canJoinNow, false);
    assert.equal(cls.change.reason, "Teacher unwell");

    await flush();
    const audit = await AuditLog.findOne({ action: "tuition.programme_class_cancelled" }).lean();
    assert.ok(audit, "the cancellation is audited");

    const restore = await request(app).post(`${base}/restore`).set(tokenFor(teacher)).send({ date, startTime: "10:00" });
    assert.equal(restore.status, 200, restore.text);
    const again = await request(app).post(`${base}/restore`).set(tokenFor(teacher)).send({ date, startTime: "10:00" });
    assert.equal(again.status, 404, "nothing left to restore");
    const fresh = await TuitionProgram.findById(prog._id).lean();
    assert.equal((fresh as any).classChanges.length, 0);
  });

  it("reschedules to a free future time and refuses past or clashing times", async () => {
    const { teacher, student, base } = await setup();
    const date = dayAhead(3);
    const send = (body: Record<string, unknown>) =>
      request(app)
        .post(`${base}/reschedule`)
        .set(tokenFor(teacher))
        .send({ date, startTime: "10:00", reason: "Clash with exams", ...body });

    assert.equal((await send({ newDate: dayAhead(-2), newStartTime: "14:00", newEndTime: "15:00" })).status, 400, "past");
    assert.equal((await send({ newDate: dayAhead(4), newStartTime: "15:00", newEndTime: "14:00" })).status, 400, "ends first");
    assert.equal((await send({ newDate: dayAhead(70), newStartTime: "14:00", newEndTime: "15:00" })).status, 400, "too far");
    assert.equal((await send({ newDate: dayAhead(4), newStartTime: "10:30", newEndTime: "11:30" })).status, 409, "overlap");

    const ok = await send({ newDate: dayAhead(4), newStartTime: "14:00", newEndTime: "15:00" });
    assert.equal(ok.status, 200, ok.text);

    const schedule = await request(app).get("/api/tuition/my-schedule").set(tokenFor(student));
    const moved = schedule.body.sessions.find((s: any) => s.originalDate === date);
    assert.equal(moved.date, dayAhead(4));
    assert.equal(moved.startTime, "14:00");
    assert.equal(moved.status, "scheduled");
    assert.equal(moved.change.action, "rescheduled");
    assert.equal(moved.change.originalStartDateTime, `${date}T10:00:00.000Z`);
    // The day's own 10:00 class is still there.
    assert.ok(schedule.body.sessions.some((s: any) => s.originalDate === dayAhead(4) && s.startTime === "10:00"));
  });

  it("refuses to change a class that has already happened", async () => {
    const { teacher, base } = await setup();
    const res = await request(app)
      .post(`${base}/cancel`)
      .set(tokenFor(teacher))
      .send({ date: dayAhead(-1), startTime: "10:00", reason: "Too late" });
    assert.equal(res.status, 409);
  });
});

describe("Teachers record attendance for held classes", () => {
  it("saves attendance and the admin report shows the teacher's record", async () => {
    const { teacher, student, other, outsider, prog, base } = await setup();
    const held = await LiveClassSession.create({
      hostId: teacher._id,
      hostRole: "teacher",
      batchId: prog._id,
      status: "ended",
      title: "Held class",
      startedAt: new Date(Date.now() - 7200000),
      endedAt: new Date(Date.now() - 3600000),
      attendanceLogs: [{ userId: student._id, name: "Anu", role: "student" }],
    } as any);
    const live = await LiveClassSession.create({
      hostId: teacher._id,
      hostRole: "teacher",
      batchId: prog._id,
      status: "live",
      title: "Live now",
    } as any);
    const otherProg = await programme([], [teacher._id]);
    const elsewhere = await LiveClassSession.create({
      hostId: teacher._id,
      hostRole: "teacher",
      batchId: otherProg._id,
      status: "ended",
      title: "Other programme",
    } as any);

    const url = `${base}/${held._id}/attendance`;
    const view = await request(app).get(url).set(tokenFor(teacher));
    assert.equal(view.status, 200, view.text);
    assert.equal(view.body.marked, false);
    const anu = view.body.students.find((s: any) => s.name === "Anu");
    assert.equal(anu.joinedLiveClass, true);

    assert.equal((await request(app).get(`${base}/${live._id}/attendance`).set(tokenFor(teacher))).status, 409);
    assert.equal((await request(app).get(`${base}/${elsewhere._id}/attendance`).set(tokenFor(teacher))).status, 404);
    assert.equal((await request(app).get(url).set(tokenFor(student))).status, 403);

    const bad = await request(app)
      .put(url)
      .set(tokenFor(teacher))
      .send({ records: [{ studentId: String(outsider._id), status: "present" }] });
    assert.equal(bad.status, 400, "only enrolled students");
    const badStatus = await request(app)
      .put(url)
      .set(tokenFor(teacher))
      .send({ records: [{ studentId: String(student._id), status: "maybe" }] });
    assert.equal(badStatus.status, 400);

    const save = await request(app)
      .put(url)
      .set(tokenFor(teacher))
      .send({
        records: [
          { studentId: String(student._id), status: "absent", remarks: "Left at once" },
          { studentId: String(other._id), status: "late" },
        ],
      });
    assert.equal(save.status, 200, save.text);
    // Saving again replaces the record rather than adding one.
    const resave = await request(app)
      .put(url)
      .set(tokenFor(teacher))
      .send({
        records: [
          { studentId: String(student._id), status: "absent" },
          { studentId: String(other._id), status: "present" },
        ],
      });
    assert.equal(resave.status, 200);
    assert.equal(await TuitionAttendance.countDocuments({ sessionId: held._id }), 1);

    const list = await request(app).get(base).set(tokenFor(teacher));
    assert.equal(list.body.heldClasses[0].attendanceMarked, true);
    assert.equal(list.body.heldClasses[0].markedPresent, 1);

    const hash = await bcrypt.hash("Step3-test-9x", 4);
    const admin = await createUser({
      role: "Admin",
      adminRole: "Admin",
      tokenVersion: 0,
      status: "Active",
      username: `admin${Date.now()}`,
      password: hash,
    });
    const report = await request(app)
      .get(`/api/admin/academy/reports/attendance?programId=${prog._id}`)
      .set(bearer(generateAdminToken(admin)));
    assert.equal(report.status, 200, report.text);
    const row = report.body.classes.find((c: any) => c.title === "Held class");
    assert.equal(row.source, "teacher");
    assert.equal(row.present, 1, "Anu joined but was marked absent; Bala was present");
  });
});

describe("Admin decisions hold and no sample data is written", () => {
  it("M-3: Google sign-in keeps a rejected, revoked or suspended status; a new teacher waits for approval", async () => {
    for (const status of ["rejected", "revoked", "suspended"]) {
      const teacher = await createUser({ userType: "teacher", tuitionApprovalStatus: status });
      try {
        await authenticateWithGoogle({ credential: `test-mock-google-token:${teacher.email}:Tara` });
      } catch {
        // Being refused sign-in is fine; the status must not change either way.
      }
      const after = await User.findById(teacher._id).lean();
      assert.equal((after as any).tuitionApprovalStatus, status, `${status} must stand`);
    }
    const fresh = await createUser({ userType: "teacher", tuitionApprovalStatus: "none" });
    await authenticateWithGoogle({ credential: `test-mock-google-token:${fresh.email}:New` });
    assert.equal(((await User.findById(fresh._id).lean()) as any).tuitionApprovalStatus, "pending");
  });

  it("M-5: an empty enquiry list stays empty", async () => {
    const hash = await bcrypt.hash("Step3-test-9x", 4);
    const admin = await createUser({
      role: "Super Admin",
      adminRole: "Super Admin",
      tokenVersion: 0,
      status: "Active",
      username: `sa${Date.now()}`,
      password: hash,
    });
    const res = await request(app).get("/api/admin/academy/enquiries").set(bearer(generateAdminToken(admin)));
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.enquiries, []);
    assert.equal(await AcademyEnquiry.countDocuments({}), 0);
  });
});
