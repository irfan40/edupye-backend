/**
 * Admin Phase 5: scheduling and live-class oversight (read-only).
 *  - GET /api/admin/tuition/timetable: programme slots with teacher / student clashes.
 *  - The 1:1 tuition sessions list is removed (step 3, 2026-12-15): programmes only.
 *  - GET /api/admin/tuition/live-classes: live rooms with stale detection; no chat content.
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
import TuitionSession from "../../models/TuitionSession";
import LiveClassSession from "../../models/LiveClassSession";
import AuditLog from "../../models/AuditLog";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";

let app: Express;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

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
  const hash = await bcrypt.hash("Phase5-test-9x", 4);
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

const dayStr = (offsetDays: number) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
const atDay = (offsetDays: number) => new Date(`${dayStr(offsetDays)}T00:00:00.000Z`);

before(async () => {
  app = await startTestEnvironment();
});
after(async () => {
  await stopTestEnvironment();
});
beforeEach(async () => {
  await clearDatabase();
});

describe("Oversight access", () => {
  it("needs an admin session and the EduPye Academy module; Tuition Ops may read it", async () => {
    for (const path of ["/api/admin/tuition/timetable", "/api/admin/tuition/live-classes"]) {
      assert.equal((await request(app).get(path)).status, 401, path);
      const { token: noModule } = await createAdmin("Admin", { allowedModules: [1] });
      assert.equal((await request(app).get(path).set(bearer(noModule))).status, 403, path);
      const { token: ops } = await createAdmin("Tuition Operations Admin");
      assert.equal((await request(app).get(path).set(bearer(ops))).status, 200, path);
    }
  });
});

describe("Programme timetable", () => {
  it("lists slots and finds teacher and student clashes, across timezones, ignoring archived programmes", async () => {
    const { token } = await createAdmin("Admin");
    const teacher = await createUser({ userType: "teacher", name: "Tom Teacher" });
    const student = await createUser({ name: "Sara Student" });
    await TuitionProgram.create({
      title: "Maths", code: "PRG-T1", subject: "Maths", status: "active", timezone: "Asia/Kolkata",
      schedule: [{ day: "Monday", startTime: "17:00", endTime: "18:00" }],
      teacherIds: [teacher._id], enrolledStudentIds: [student._id],
    } as any);
    // 12:00 in London (UTC+0/+1) is 16:30 or 17:30 in Kolkata: overlaps 17:00–18:00 either way.
    await TuitionProgram.create({
      title: "Physics", code: "PRG-T2", subject: "Physics", status: "active", timezone: "Europe/London",
      schedule: [{ day: "Monday", startTime: "12:00", endTime: "13:00" }],
      teacherIds: [teacher._id], enrolledStudentIds: [student._id],
    } as any);
    await TuitionProgram.create({
      title: "Old", code: "PRG-T3", subject: "Old", status: "archived",
      schedule: [{ day: "Monday", startTime: "17:00", endTime: "18:00" }], teacherIds: [teacher._id],
    } as any);
    await TuitionProgram.create({
      title: "Broken", code: "PRG-T4", subject: "X", status: "active",
      schedule: [{ day: "Funday", startTime: "17:00", endTime: "16:00" }],
    } as any);

    const res = await request(app).get("/api/admin/tuition/timetable").set(bearer(token));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.slots.length, 2, "archived and invalid slots are not in the grid");
    assert.equal(res.body.teacherClashes.length, 1);
    assert.equal(res.body.teacherClashes[0].teacherName, "Tom Teacher");
    assert.equal(res.body.studentClashes.length, 1);
    assert.equal(res.body.studentClashes[0].students, 1);
    assert.equal(res.body.invalidSlots.length, 1);
    assert.equal(res.body.invalidSlots[0].title, "Broken");
  });
});

describe("1:1 tuition sessions list is removed", () => {
  it("returns 404 for the sessions list and detail", async () => {
    const { token } = await createAdmin("Super Admin");
    assert.equal((await request(app).get("/api/admin/tuition/sessions").set(bearer(token))).status, 404);
    assert.equal((await request(app).get("/api/admin/tuition/sessions/64b000000000000000000000").set(bearer(token))).status, 404);
  });
});

describe("Live classes oversight", () => {
  it("lists live rooms, flags stale ones and never returns chat", async () => {
    const { token } = await createAdmin("Admin");
    const host = await createUser({ userType: "teacher", name: "Hana Host" });
    await LiveClassSession.create({
      title: "Stuck room", hostId: host._id, hostRole: "teacher", status: "live",
      startedAt: new Date(Date.now() - 8 * 3600000), chatMessages: [{ id: "m1", senderId: "x", senderName: "X", senderRole: "student", text: "secret chat", timestamp: new Date() }],
    } as any);
    await LiveClassSession.create({ title: "Fresh room", hostId: host._id, hostRole: "teacher", status: "live", startedAt: new Date() } as any);
    await LiveClassSession.create({ title: "Done room", hostId: host._id, hostRole: "teacher", status: "ended", startedAt: new Date(Date.now() - 3600000), endedAt: new Date() } as any);

    const res = await request(app).get("/api/admin/tuition/live-classes").set(bearer(token));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.total, 3);
    assert.deepEqual(res.body.counts, { live: 2, ended: 1 });
    const stale = res.body.liveClasses.filter((c: any) => c.stale).map((c: any) => c.title);
    assert.deepEqual(stale, ["Stuck room"]);
    assert.equal(res.body.liveClasses[0].host.name, "Hana Host");
    assert.ok(!JSON.stringify(res.body).includes("secret chat"), "chat content is never returned");

    const live = await request(app).get("/api/admin/tuition/live-classes?status=live").set(bearer(token));
    assert.equal(live.body.total, 2);
  });
});

describe("Force-ending rooms left open (owner decision)", () => {
  it("ends only stale live rooms, needs a reason, audits, and completes the tuition session only under the usual 15-minute rule", async () => {
    const { token } = await createAdmin("Tuition Operations Admin");
    const host = await createUser({ userType: "teacher" });
    const end = (id: unknown, body: Record<string, unknown> = { reason: "Room left open" }) =>
      request(app).post(`/api/admin/tuition/live-classes/${id}/end`).set(bearer(token)).send(body);

    const fresh = await LiveClassSession.create({ title: "Fresh", hostId: host._id, hostRole: "teacher", status: "live", startedAt: new Date() } as any);
    assert.equal((await end(fresh._id)).status, 409, "a room that is not overdue cannot be ended");

    const adHoc = await LiveClassSession.create({ title: "Ad hoc", hostId: host._id, hostRole: "teacher", status: "live", startedAt: new Date(Date.now() - 8 * 3600000) } as any);
    assert.equal((await end(adHoc._id, {})).status, 400, "reason required");
    const res = await end(adHoc._id);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.tuitionSessionCompleted, false);
    const stored: any = await LiveClassSession.findById(adHoc._id).lean();
    assert.equal(stored.status, "ended");
    assert.equal(stored.forceLogoutReason, "Ended by EduPye: Room left open");
    assert.ok(stored.totalDurationMinutes >= 479);
    assert.equal((await end(adHoc._id)).status, 409, "already ended");

    // Tuition session that ended yesterday: the existing 15-minute rule completes it.
    const pastSession = await TuitionSession.create({ providerId: host._id, title: "Past", sessionDate: atDay(-1), startTime: "08:00", endTime: "09:00", status: "live", studentIds: [] } as any);
    const pastRoom = await LiveClassSession.create({ title: "Past room", hostId: host._id, hostRole: "teacher", status: "live", tuitionSessionId: pastSession._id, startedAt: new Date(Date.now() - 30 * 3600000) } as any);
    const r2 = await end(pastRoom._id);
    assert.equal(r2.status, 200, r2.text);
    assert.equal(r2.body.tuitionSessionCompleted, true);
    assert.equal((await TuitionSession.findById(pastSession._id).lean())!.status, "completed");
    assert.equal(((await LiveClassSession.findById(pastRoom._id).lean()) as any).status, "ended");

    // Tuition session later today / tomorrow: the room closes, the session is left alone.
    const laterSession = await TuitionSession.create({ providerId: host._id, title: "Later", sessionDate: atDay(1), startTime: "20:00", endTime: "21:00", status: "scheduled", studentIds: [] } as any);
    const earlyRoom = await LiveClassSession.create({ title: "Opened early", hostId: host._id, hostRole: "teacher", status: "live", tuitionSessionId: laterSession._id, startedAt: new Date(Date.now() - 7 * 3600000) } as any);
    const r3 = await end(earlyRoom._id);
    assert.equal(r3.status, 200, r3.text);
    assert.equal(r3.body.tuitionSessionCompleted, false);
    assert.equal((await TuitionSession.findById(laterSession._id).lean())!.status, "scheduled");

    for (let i = 0; i < 60 && (await AuditLog.countDocuments({ action: "admin.live_class_force_ended" })) < 3; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(await AuditLog.countDocuments({ action: "admin.live_class_force_ended" }), 3);
  });
});
