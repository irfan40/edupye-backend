/**
 * D-4 / S-10: programme enrolment and fees.
 *  - Only active student accounts can be placed in a programme (enrol, create, update, roster).
 *  - Enrolment is never blocked by fees; students in a paid programme with no fee recorded are listed
 *    under "fee not recorded" until a fee is collected or an Admin / Super Admin waives it with a reason.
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
import AcademyFeeStructure from "../../models/AcademyFeeStructure";
import AcademyFeePayment from "../../models/AcademyFeePayment";
import AuditLog from "../../models/AuditLog";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";

let app: Express;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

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
    name: `${userType} user`,
    userType,
    activeRole: userType,
    roles: [userType],
    ...overrides,
  } as any)) as unknown as IUser;
}

async function createAdmin(adminRole: string) {
  const hash = await bcrypt.hash("D4-test-pass-9x", 4); // credential-scan: allow (in-memory test DB only)
  const user = await createUser({
    role: adminRole,
    adminRole,
    tokenVersion: 0,
    status: "Active",
    username: `${adminRole.replace(/\s+/g, "").toLowerCase()}${Date.now()}${Math.floor(Math.random() * 1000)}`,
    password: hash,
    passwordHash: hash,
  });
  return { user, token: generateAdminToken(user) };
}

async function programme(title = "Physics 12") {
  return TuitionProgram.create({ title, code: `PRG-${Math.random().toString(36).slice(2, 8)}`, subject: "Physics", schedule: [], teacherIds: [], enrolledStudentIds: [] } as any);
}

async function feeFor(programId: unknown, amount = 2500) {
  return AcademyFeeStructure.create({ programId, className: "Class 12", title: "Monthly", amount, billingType: "Monthly", session: "2026-27" } as any);
}

async function feePaid(programId: unknown, student: IUser, amountPaid = 2500) {
  return AcademyFeePayment.create({
    receiptNo: `R-${Math.random().toString(36).slice(2, 10)}`, studentId: student._id, studentCode: "STU-1", studentName: "S",
    programId, monthOrTerm: "December 2026", amountDue: 2500, amountPaid, balance: 2500 - amountPaid, paymentMode: "Cash",
    status: amountPaid >= 2500 ? "Paid" : "Partial", paidAt: new Date(), session: "2026-27",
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

describe("S-10: only students can be placed in a programme", () => {
  it("refuses admins, teachers, locked and archived accounts on every path, and enrols nobody", async () => {
    const { token: ops, user: opsUser } = await createAdmin("Tuition Operations Admin");
    const prog = await programme();
    const student = await createUser();
    const teacher = await createUser({ userType: "teacher" });
    const locked = await createUser({ status: "Locked" });
    const archived = await createUser({ archivedAt: new Date() });

    for (const bad of [teacher, locked, archived, opsUser]) {
      const res = await request(app)
        .post(`/api/admin/tuition/programs/${prog._id}/students`)
        .set(bearer(ops))
        .send({ studentIds: [String(student._id), String(bad._id)] });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.code, "NOT_STUDENTS");
      assert.deepEqual(res.body.refusedIds, [String(bad._id)]);
    }
    assert.equal((await TuitionProgram.findById(prog._id))!.enrolledStudentIds.length, 0, "nobody enrolled");

    const update = await request(app).put(`/api/admin/tuition/programs/${prog._id}`).set(bearer(ops)).send({ enrolledStudentIds: [String(teacher._id)] });
    assert.equal(update.status, 400);
    const roster = await request(app).put(`/api/admin/tuition/programs/${prog._id}/roster`).set(bearer(ops)).send({ studentIds: [String(teacher._id)] });
    assert.equal(roster.status, 400);
    const create = await request(app).post("/api/admin/tuition/programs").set(bearer(ops)).send({ title: "New", subject: "Maths", enrolledStudentIds: [String(teacher._id)] });
    assert.equal(create.status, 400);
    assert.equal(await TuitionProgram.countDocuments({ title: "New" }), 0);

    const ok = await request(app).post(`/api/admin/tuition/programs/${prog._id}/students`).set(bearer(ops)).send({ studentIds: [String(student._id)] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });
});

describe("D-4: enrolment is not blocked by fees, missing fees are flagged", () => {
  it("lets Tuition Ops enrol into a paid programme and lists the student until a fee is recorded", async () => {
    const { token: ops } = await createAdmin("Tuition Operations Admin");
    const { token: admin } = await createAdmin("Admin");
    const prog = await programme();
    await feeFor(prog._id);
    const s1 = await createUser({ name: "Asha" });
    const s2 = await createUser({ name: "Bilal" });

    const res = await request(app).post(`/api/admin/tuition/programs/${prog._id}/students`).set(bearer(ops)).send({ studentIds: [String(s1._id), String(s2._id)] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.message, /2 students have no fee recorded/);
    const audit = await waitForAudit({ action: "admin.tuition_program_students_enrolled", "target.id": String(prog._id) });
    assert.ok(audit);
    assert.equal(audit.details.paidProgramme, true);
    assert.equal(audit.details.withoutFee.length, 2);

    let list = await request(app).get("/api/admin/academy/fees/not-recorded").set(bearer(admin));
    assert.equal(list.status, 200);
    assert.equal(list.body.count, 2);
    assert.equal(list.body.items[0].fee.amount, 2500);

    await feePaid(prog._id, s1, 1000); // a partial payment counts as recorded
    list = await request(app).get("/api/admin/academy/fees/not-recorded").set(bearer(admin));
    assert.deepEqual(list.body.items.map((i: any) => i.studentId), [String(s2._id)]);

    const dash = await request(app).get("/api/admin/dashboard/overview").set(bearer(admin));
    assert.equal(dash.body.data.queues.feesNotRecorded, 1);
    const opsDash = await request(app).get("/api/admin/dashboard/overview").set(bearer(ops));
    assert.equal(opsDash.body.data.queues.feesNotRecorded, undefined, "fees are Admin work");
  });

  it("does not flag free programmes or archived ones", async () => {
    const { token: ops } = await createAdmin("Tuition Operations Admin");
    const { token: admin } = await createAdmin("Admin");
    const free = await programme("Free club");
    const old = await programme("Old batch");
    await feeFor(old._id);
    const s = await createUser();
    await request(app).post(`/api/admin/tuition/programs/${free._id}/students`).set(bearer(ops)).send({ studentIds: [String(s._id)] });
    await TuitionProgram.updateOne({ _id: old._id }, { $set: { status: "archived", enrolledStudentIds: [s._id] } });
    const list = await request(app).get("/api/admin/academy/fees/not-recorded").set(bearer(admin));
    assert.equal(list.body.count, 0);
  });
});

describe("D-4: fee waivers", () => {
  it("Admin waives with a reason (audited, once); Tuition Ops and Staff cannot; removing a waiver flags again", async () => {
    const { token: admin } = await createAdmin("Admin");
    const { token: ops } = await createAdmin("Tuition Operations Admin");
    const { token: staff } = await createAdmin("Staff");
    const prog = await programme();
    await feeFor(prog._id);
    const s = await createUser();
    await TuitionProgram.updateOne({ _id: prog._id }, { $set: { enrolledStudentIds: [s._id] } });
    const url = `/api/admin/tuition/programs/${prog._id}/fee-waivers`;

    assert.equal((await request(app).post(url).set(bearer(ops)).send({ studentId: String(s._id), reason: "Scholarship" })).status, 403);
    assert.equal((await request(app).post(url).set(bearer(staff)).send({ studentId: String(s._id), reason: "Scholarship" })).status, 403);
    assert.equal((await request(app).post(url).set(bearer(admin)).send({ studentId: String(s._id), reason: "" })).status, 400);
    const outsider = await createUser();
    assert.equal((await request(app).post(url).set(bearer(admin)).send({ studentId: String(outsider._id), reason: "Scholarship" })).status, 400);

    const ok = await request(app).post(url).set(bearer(admin)).send({ studentId: String(s._id), reason: "Merit scholarship 2026" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const again = await request(app).post(url).set(bearer(admin)).send({ studentId: String(s._id), reason: "Merit scholarship 2026" });
    assert.equal(again.status, 409);
    const saved = await TuitionProgram.findById(prog._id).lean();
    assert.equal((saved as any).feeWaivers.length, 1);
    assert.equal((saved as any).feeWaivers[0].reason, "Merit scholarship 2026");
    const audit = await waitForAudit({ action: "admin.tuition_fee_waived", "target.id": String(prog._id) });
    assert.equal(audit.details.reason, "Merit scholarship 2026");

    let list = await request(app).get("/api/admin/academy/fees/not-recorded").set(bearer(admin));
    assert.equal(list.body.count, 0, "a waived student is not flagged");
    assert.equal((await request(app).get("/api/admin/academy/fees/not-recorded").set(bearer(ops))).status, 403);

    const removed = await request(app).delete(`${url}/${s._id}`).set(bearer(admin));
    assert.equal(removed.status, 200);
    assert.ok(await waitForAudit({ action: "admin.tuition_fee_waiver_removed", "target.id": String(prog._id) }));
    list = await request(app).get("/api/admin/academy/fees/not-recorded").set(bearer(admin));
    assert.equal(list.body.count, 1);
  });

  it("refuses to waive a fee on a free programme", async () => {
    const { token: admin } = await createAdmin("Admin");
    const prog = await programme();
    const s = await createUser();
    await TuitionProgram.updateOne({ _id: prog._id }, { $set: { enrolledStudentIds: [s._id] } });
    const res = await request(app).post(`/api/admin/tuition/programs/${prog._id}/fee-waivers`).set(bearer(admin)).send({ studentId: String(s._id), reason: "Scholarship" });
    assert.equal(res.status, 400);
  });
});

describe("Fee defaulters are computed from real fees and payments", () => {
  it("monthly: this month's fee minus this month's payments plus older balances; one-time: fee minus paid; waived excluded", async () => {
    const { token: admin } = await createAdmin("Admin");
    const { token: ops } = await createAdmin("Tuition Operations Admin");
    const monthly = await TuitionProgram.create({ title: "Monthly batch", code: "PRG-M1", subject: "Maths", grade: "Class 10", schedule: [], teacherIds: [], enrolledStudentIds: [] } as any);
    const once = await TuitionProgram.create({ title: "Crash course", code: "PRG-O1", subject: "Physics", schedule: [], teacherIds: [], enrolledStudentIds: [], startDate: new Date(Date.now() - 10 * 86400000) } as any);
    await feeFor(monthly._id, 3000);
    await AcademyFeeStructure.create({ programId: once._id, className: "Class 12", title: "Crash course fee", amount: 6000, billingType: "One-Time", session: "2026-27" } as any);

    const paidUp = await createUser({ name: "Paid Up" });
    const partial = await createUser({ name: "Part Payer", phone: "+91 98765 43210" });
    const none = await createUser({ name: "No Payment" });
    const waived = await createUser({ name: "Scholar" });
    const crash = await createUser({ name: "Crash Student" });
    await TuitionProgram.updateOne({ _id: monthly._id }, { $set: { enrolledStudentIds: [paidUp._id, partial._id, none._id, waived._id], feeWaivers: [{ studentId: waived._id, reason: "Scholarship", waivedAt: new Date() }] } });
    await TuitionProgram.updateOne({ _id: once._id }, { $set: { enrolledStudentIds: [crash._id] } });

    const pay = (programId: unknown, s: IUser, due: number, paid: number, paidAt = new Date()) =>
      AcademyFeePayment.create({
        receiptNo: `R-${Math.random().toString(36).slice(2, 10)}`, studentId: s._id, studentCode: "S", studentName: "S", programId,
        monthOrTerm: "Monthly Tuition", amountDue: due, amountPaid: paid, balance: Math.max(0, due - paid), paymentMode: "Cash",
        status: paid >= due ? "Paid" : "Partial", paidAt, session: "2026-27",
      } as any);
    await pay(monthly._id, paidUp, 3000, 3000);
    await pay(monthly._id, partial, 3000, 1000); // 2000 still owed this month
    await pay(once._id, crash, 6000, 2500);

    const res = await request(app).get("/api/admin/academy/fees/defaulters?session=2026-27").set(bearer(admin));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const byName = new Map(res.body.defaulters.map((d: any) => [d.studentName, d]));
    assert.equal(byName.has("Paid Up"), false);
    assert.equal(byName.has("Scholar"), false, "waived students are not defaulters");
    assert.equal((byName.get("Part Payer") as any).overdueAmount, 2000);
    assert.equal((byName.get("Part Payer") as any).status, "Partial");
    assert.equal((byName.get("Part Payer") as any).phone, "+91 98765 43210");
    assert.equal((byName.get("Part Payer") as any).parentPhone, null, "no invented guardian details");
    assert.equal((byName.get("Part Payer") as any).classGrade, "Class 10");
    assert.equal((byName.get("No Payment") as any).overdueAmount, 3000);
    assert.equal((byName.get("No Payment") as any).status, "Pending");
    assert.equal((byName.get("Crash Student") as any).overdueAmount, 3500);
    assert.equal((byName.get("Crash Student") as any).daysOverdue, 10);
    assert.equal(res.body.totalOverdueAmount, 2000 + 3000 + 3500);

    const kpis = await request(app).get("/api/admin/academy/dashboard-kpis?session=2026-27").set(bearer(admin));
    assert.equal(kpis.body.pendingDues, 8500);
    assert.equal(kpis.body.todayAttendanceRate, null, "no attendance today means no rate");
    const opsKpis = await request(app).get("/api/admin/academy/dashboard-kpis?session=2026-27").set(bearer(ops));
    assert.equal(opsKpis.status, 200);
    assert.equal(opsKpis.body.pendingDues, null, "money is for Admin and Super Admin");
    assert.equal(opsKpis.body.totalPaidAmount, null);
  });

  it("returns an empty list when no programme has a fee (never sample data)", async () => {
    const { token: admin } = await createAdmin("Admin");
    await createUser();
    const res = await request(app).get("/api/admin/academy/fees/defaulters").set(bearer(admin));
    assert.equal(res.status, 200);
    assert.equal(res.body.count, 0);
    assert.equal(res.body.totalOverdueAmount, 0);
  });
});

describe("Fee structures are never invented", () => {
  it("listing an empty session returns nothing and creates nothing", async () => {
    const { token: admin } = await createAdmin("Admin");
    const res = await request(app).get("/api/admin/academy/fees/structures?session=2026-27").set(bearer(admin));
    assert.equal(res.status, 200);
    assert.equal(res.body.count, 0);
    assert.equal(await AcademyFeeStructure.countDocuments({}), 0);
  });
});
