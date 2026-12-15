/**
 * Admin Phase 7: EduPye institutions and researchers.
 *  - GET   /api/admin/institutions[/:id]          list, detail, member overview
 *  - PATCH /api/admin/institutions/:id/status     approve / reject / suspend / reinstate
 *  - GET   /api/admin/researchers[/:id]           list and detail (no verification, D-7; counts only)
 * Owner decisions: Admin + Super Admin only (not Tuition Ops); a suspended institution's members keep
 * the courses it already gave them.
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
import Institution from "../../models/Institution";
import InstitutionMembership from "../../models/InstitutionMembership";
import Course from "../../models/Course";
import Enrollment from "../../models/Enrollment";
import ResearcherProfile from "../../models/ResearcherProfile";
import ResearchProject from "../../models/ResearchProject";
import AuditLog from "../../models/AuditLog";
import { generateSessionToken } from "../../utils/token";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";
import { capturedMail } from "../../services/mail_service";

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
    name: "Test User",
    userType,
    activeRole: userType,
    roles: [userType],
    ...overrides,
  } as any)) as unknown as IUser;
}

async function createAdmin(adminRole: string, overrides: Record<string, unknown> = {}) {
  const hash = await bcrypt.hash("Phase7-test-9x", 4);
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

/** Registers an institution through the real API, so it starts as the product creates it (pending). */
async function registerInstitution(name = "Bright Academy") {
  const owner = await createUser({ userType: "institution", name: "Olive Owner" });
  const token = generateSessionToken(owner);
  const res = await request(app).post("/api/institutions").set(bearer(token)).send({ name, institutionType: "training_institute" });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const institution = (await Institution.findOne({ owner: owner._id }))!;
  return { owner, token, institution };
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

describe("Access", () => {
  it("Admin and Super Admin with the module only; Tuition Ops and members are refused", async () => {
    const { institution } = await registerInstitution();
    const researcher = await createUser({ userType: "researcher" });
    const paths = ["/api/admin/institutions", `/api/admin/institutions/${institution._id}`, "/api/admin/researchers", `/api/admin/researchers/${researcher._id}`];
    const { token: ops } = await createAdmin("Tuition Operations Admin");
    const { token: admin } = await createAdmin("Admin");
    const { token: superAdmin } = await createAdmin("Super Admin");
    const { token: noInstitutions } = await createAdmin("Admin", { allowedModules: [1, 9] });
    const learner = generateSessionToken(await createUser());
    for (const path of paths) {
      assert.equal((await request(app).get(path)).status, 401, path);
      assert.ok([401, 403].includes((await request(app).get(path).set(bearer(learner))).status), path);
      assert.equal((await request(app).get(path).set(bearer(ops))).status, 403, path);
      assert.equal((await request(app).get(path).set(bearer(admin))).status, 200, path);
      assert.equal((await request(app).get(path).set(bearer(superAdmin))).status, 200, path);
    }
    assert.equal((await request(app).get("/api/admin/institutions").set(bearer(noInstitutions))).status, 403);
    assert.equal((await request(app).get("/api/admin/researchers").set(bearer(noInstitutions))).status, 200);
    const opsChange = await request(app).patch(`/api/admin/institutions/${institution._id}/status`).set(bearer(ops)).send({ decision: "approve" });
    assert.equal(opsChange.status, 403);
  });
});

describe("Institutions", () => {
  it("lists institutions with owner, status counts and active members; pending first in the pending view", async () => {
    const a = await registerInstitution("Alpha Institute");
    await registerInstitution("Beta Institute");
    const member = await createUser({ name: "Mia Member" });
    await InstitutionMembership.create({ institutionId: a.institution._id, userId: member._id, role: "trainee", status: "active", joinedAt: new Date() } as any);
    const { token } = await createAdmin("Admin");

    const res = await request(app).get("/api/admin/institutions?status=pending").set(bearer(token));
    assert.equal(res.status, 200);
    assert.equal(res.body.data.total, 2);
    assert.equal(res.body.data.counts.pending, 2);
    assert.equal(res.body.data.items[0].name, "Alpha Institute");
    assert.equal(res.body.data.items[0].owner.name, "Olive Owner");
    assert.ok(res.body.data.items[0].activeMembers >= 1);
    const search = await request(app).get("/api/admin/institutions?q=beta").set(bearer(token));
    assert.equal(search.body.data.total, 1);
    assert.equal((await request(app).get("/api/admin/institutions?status=deleted").set(bearer(token))).status, 400);
  });

  it("detail shows the member overview and the decisions allowed", async () => {
    const { institution } = await registerInstitution();
    const member = await createUser({ name: "Mia Member" });
    await InstitutionMembership.create({ institutionId: institution._id, userId: member._id, role: "trainee", status: "active", joinedAt: new Date() } as any);
    const { token } = await createAdmin("Admin");
    const res = await request(app).get(`/api/admin/institutions/${institution._id}`).set(bearer(token));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.allowedDecisions.sort(), ["approve", "reject"]);
    assert.ok(res.body.data.members.some((m: any) => m.name === "Mia Member" && m.role === "trainee"));
    assert.ok(res.body.data.membership.total >= 1);
  });

  it("approving unlocks the organisation, records who and why, audits and e-mails the owner", async () => {
    const { owner, token: ownerToken, institution } = await registerInstitution();
    const { user: admin, token } = await createAdmin("Admin");
    const blocked = await request(app).post(`/api/institutions/${institution._id}/departments`).set(bearer(ownerToken)).send({ name: "Sales" });
    assert.equal(blocked.status, 403);

    const res = await request(app).patch(`/api/admin/institutions/${institution._id}/status`).set(bearer(token)).send({ decision: "approve", expectedStatus: "pending" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, "active");
    assert.equal(res.body.data.ownerNotified, true);
    const saved = (await Institution.findById(institution._id).lean())!;
    assert.equal(String(saved.statusChangedBy), String(admin._id));
    assert.ok(saved.statusChangedAt);
    assert.ok(await waitForAudit({ action: "admin.institution_approve", "target.id": String(institution._id) }));
    assert.ok(capturedMail.some((m) => m.to === owner.email && /approved/.test(m.subject)));

    const allowed = await request(app).post(`/api/institutions/${institution._id}/departments`).set(bearer(ownerToken)).send({ name: "Sales" });
    assert.notEqual(allowed.status, 403);
  });

  it("reject and suspend need a reason; illegal transitions and stale screens get 409", async () => {
    const { institution } = await registerInstitution();
    const { token } = await createAdmin("Super Admin");
    const url = `/api/admin/institutions/${institution._id}/status`;
    assert.equal((await request(app).patch(url).set(bearer(token)).send({ decision: "reject" })).status, 400);
    assert.equal((await request(app).patch(url).set(bearer(token)).send({ decision: "suspend", reason: "Fraud reports" })).status, 409);
    assert.equal((await request(app).patch(url).set(bearer(token)).send({ decision: "approve", expectedStatus: "active" })).status, 409);
    assert.equal((await request(app).patch(url).set(bearer(token)).send({ decision: "explode" })).status, 400);

    const reject = await request(app).patch(url).set(bearer(token)).send({ decision: "reject", reason: "Could not verify the registration" });
    assert.equal(reject.status, 200);
    assert.equal(reject.body.data.status, "inactive");
    assert.equal((await Institution.findById(institution._id).lean())!.statusReason, "Could not verify the registration");
    // A rejected organisation can still be approved later
    assert.equal((await request(app).patch(url).set(bearer(token)).send({ decision: "approve" })).status, 200);
  });

  it("two admins deciding at once: exactly one wins", async () => {
    const { institution } = await registerInstitution();
    const { token: a } = await createAdmin("Admin");
    const { token: b } = await createAdmin("Super Admin");
    const url = `/api/admin/institutions/${institution._id}/status`;
    const results = await Promise.all([
      request(app).patch(url).set(bearer(a)).send({ decision: "approve", expectedStatus: "pending" }),
      request(app).patch(url).set(bearer(b)).send({ decision: "reject", reason: "Duplicate registration", expectedStatus: "pending" }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  });

  it("suspending blocks management but members keep courses already given; reinstating restores management", async () => {
    const { owner, token: ownerToken, institution } = await registerInstitution();
    const { token } = await createAdmin("Admin");
    const url = `/api/admin/institutions/${institution._id}/status`;
    await request(app).patch(url).set(bearer(token)).send({ decision: "approve" });

    const member = await createUser({ name: "Mia Member" });
    await InstitutionMembership.create({ institutionId: institution._id, userId: member._id, role: "trainee", status: "active", joinedAt: new Date() } as any);
    const course = await Course.create({
      title: "Org Course", slug: `org-${Date.now()}`, description: "x", provider: owner._id, level: "Beginner", status: "published", price: 999,
      sections: [{ title: "S1", order: 1, lessons: [{ title: "L1", type: "text", content: "x", order: 1 }] }],
    } as any);
    await Enrollment.create({ learner: member._id, course: course._id, status: "active", paymentStatus: "waived", enrolledAt: new Date(), completedLessons: [], progressPercentage: 0 } as any);

    const suspend = await request(app).patch(url).set(bearer(token)).send({ decision: "suspend", reason: "Unpaid platform invoices" });
    assert.equal(suspend.status, 200);
    assert.ok(capturedMail.some((m) => m.to === owner.email && m.text.includes("Unpaid platform invoices")));
    const blocked = await request(app).post(`/api/institutions/${institution._id}/departments`).set(bearer(ownerToken)).send({ name: "Ops" });
    assert.equal(blocked.status, 403);
    assert.equal((await Enrollment.findOne({ learner: member._id, course: course._id }).lean())!.paymentStatus, "waived");

    assert.equal((await request(app).patch(url).set(bearer(token)).send({ decision: "reinstate" })).status, 400);
    const reinstate = await request(app).patch(url).set(bearer(token)).send({ decision: "reinstate", reason: "Invoices settled" });
    assert.equal(reinstate.status, 200);
    const allowed = await request(app).post(`/api/institutions/${institution._id}/departments`).set(bearer(ownerToken)).send({ name: "Ops" });
    assert.notEqual(allowed.status, 403);
    assert.ok(await waitForAudit({ action: "admin.institution_reinstate" }));
  });
});

describe("Researchers", () => {
  it("lists researchers with profile details and counts, never the titles of their work", async () => {
    const r = await createUser({ userType: "researcher", name: "Rina Researcher" });
    await ResearcherProfile.create({
      userId: r._id, fullName: "Dr Rina Rao", researchDomains: ["Genomics"], academicInfo: { institution: "IISc", currentStatus: "PhD Scholar" }, onboardingCompleted: true,
    } as any);
    await ResearchProject.create({ title: "Secret CRISPR study", ownerId: r._id, researcherId: r._id, collaborators: [] } as any);
    await createUser({ name: "Not A Researcher" });
    const { token } = await createAdmin("Admin");

    const list = await request(app).get("/api/admin/researchers").set(bearer(token));
    assert.equal(list.status, 200);
    assert.equal(list.body.data.total, 1);
    const item = list.body.data.items[0];
    assert.equal(item.name, "Dr Rina Rao");
    assert.equal(item.institution, "IISc");
    assert.equal(item.projects, 1);
    assert.equal((await request(app).get("/api/admin/researchers?q=genomics").set(bearer(token))).body.data.total, 1);
    assert.equal((await request(app).get("/api/admin/researchers?status=Locked").set(bearer(token))).body.data.total, 0);

    const detail = await request(app).get(`/api/admin/researchers/${r._id}`).set(bearer(token));
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.activity.ownProjects, 1);
    assert.deepEqual(detail.body.data.profile.domains, ["Genomics"]);
    assert.ok(!JSON.stringify(detail.body).includes("Secret CRISPR study"));
    assert.ok(!JSON.stringify(list.body).includes("Secret CRISPR study"));

    const notResearcher = await createUser({ name: "Sam Student" });
    assert.equal((await request(app).get(`/api/admin/researchers/${notResearcher._id}`).set(bearer(token))).status, 404);
  });

  it("existing user controls: a Super Admin can lock a researcher; an Admin cannot (D-3 unchanged)", async () => {
    const r = await createUser({ userType: "researcher", username: `res${Date.now()}`, status: "Active" });
    const { token: admin } = await createAdmin("Admin");
    const denied = await request(app).patch(`/api/users/${r._id}/status`).set(bearer(admin)).send({ status: "Locked", reason: "Spam uploads" });
    assert.equal(denied.status, 403);
    const { token } = await createAdmin("Super Admin");
    const lock = await request(app).patch(`/api/users/${r._id}/status`).set(bearer(token)).send({ status: "Locked", reason: "Spam uploads" });
    assert.equal(lock.status, 200, JSON.stringify(lock.body));
    const list = await request(app).get("/api/admin/researchers?status=Locked").set(bearer(token));
    assert.equal(list.body.data.total, 1);
  });
});
