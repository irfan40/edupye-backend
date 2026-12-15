/**
 * Checkpoint 2A: security regression tests.
 * Each block maps to a finding in the Checkpoint 1 production-readiness audit (report kept outside the repository).
 *
 * Run: npm test
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";
import mongoose from "mongoose";

import {
  startTestEnvironment,
  stopTestEnvironment,
  clearDatabase,
  uniqueEmail,
  signWithSecret,
} from "./setup";
import User, { IUser } from "../../models/User";
import StudentProfile from "../../models/StudentProfile";
import ResearcherProfile from "../../models/ResearcherProfile";
import ResearchProject from "../../models/ResearchProject";
import Source from "../../models/source_model";
import Institution from "../../models/Institution";
import Course from "../../models/Course";
import Enrollment from "../../models/Enrollment";
import { generateSessionToken } from "../../utils/token";
import { generateToken as generateAdminToken } from "../../middlewares/admin_module_middleware";
import { verifyGoogleIdToken } from "../../services/auth_service";
import { collectConfigurationErrors, getRuntimeMode } from "../../config/env";

let app: Express;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function createUser(overrides: Record<string, unknown> = {}): Promise<IUser> {
  const userType = (overrides.userType as string) || "student";
  const doc: Record<string, unknown> = {
    email: uniqueEmail(userType),
    name: "Test User",
    userType,
    activeRole: userType,
    roles: [userType],
    ...overrides,
  };
  return (await User.create(doc as any)) as unknown as IUser;
}

async function createAdmin(adminRole: "Super Admin" | "Admin" | "Tuition Operations Admin") {
  return createUser({ role: adminRole, adminRole, tokenVersion: 0, status: "Active" });
}

async function createStudent() {
  const user = await createUser({ userType: "student" });
  const profile = await StudentProfile.create({ userId: user._id, name: "Student" });
  return { user, profile, token: generateSessionToken(user) };
}

async function createResearcher() {
  const user = await createUser({ userType: "researcher" });
  const profile = await ResearcherProfile.create({ userId: user._id, fullName: "Researcher" });
  return { user, profile, token: generateSessionToken(user) };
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
describe("S-01/S-02: admin authentication cannot be bypassed", () => {
  for (const headers of [
    { "x-admin-key": "admin" },
    { "x-admin-role": "Super Admin" },
    { Authorization: "admin-token" },
    { Authorization: "Bearer admin-token" },
  ]) {
    it(`rejects static credential ${JSON.stringify(headers)}`, async () => {
      const res = await request(app).get("/api/users").set(headers);
      assert.equal(res.status, 401);
    });
  }

  it("rejects an admin token signed with a different (formerly hardcoded) secret", async () => {
    const admin = await createAdmin("Super Admin");
    const forged = signWithSecret(
      { _id: admin._id.toString(), userId: admin._id.toString(), tokenVersion: 0, role: "Super Admin" },
      "some-other-secret-that-is-not-the-server-secret"
    );
    const res = await request(app).get("/api/users").set(bearer(forged));
    assert.equal(res.status, 401);
  });

  it("rejects a core user session token on admin routes", async () => {
    const admin = await createAdmin("Super Admin");
    const res = await request(app).get("/api/users").set(bearer(generateSessionToken(admin)));
    assert.equal(res.status, 401);
  });

  it("returns 403 for a valid admin-format token held by a non-admin", async () => {
    const student = await createUser();
    const res = await request(app).get("/api/users").set(bearer(generateAdminToken(student)));
    assert.equal(res.status, 403);
  });

  it("revokes admin tokens when tokenVersion changes", async () => {
    const admin = await createAdmin("Admin");
    const token = generateAdminToken(admin);
    await User.updateOne({ _id: admin._id }, { $set: { tokenVersion: 1 } });
    const res = await request(app).get("/api/users").set(bearer(token));
    assert.equal(res.status, 401);
  });

  it("allows a real Admin with a valid admin token", async () => {
    const admin = await createAdmin("Admin");
    const res = await request(app).get("/api/users").set(bearer(generateAdminToken(admin)));
    assert.equal(res.status, 200);
  });
});

// ---------------------------------------------------------------------------
describe("S-03: /api/auth/me and /api/auth/select-role cannot be used for account takeover", () => {
  it("/me rejects a raw user ObjectId in place of a token", async () => {
    const victim = await createUser();
    const res = await request(app).get("/api/auth/me").set(bearer(victim._id.toString()));
    assert.equal(res.status, 401);
    assert.equal(res.body?.data?.token, undefined);
  });

  it("/me returns the caller for a valid session token", async () => {
    const user = await createUser();
    const res = await request(app).get("/api/auth/me").set(bearer(generateSessionToken(user)));
    assert.equal(res.status, 200);
    assert.equal(res.body.user.email, user.email);
  });

  it("select-role requires authentication", async () => {
    const victim = await createUser();
    const res = await request(app)
      .post("/api/auth/select-role")
      .send({ email: victim.email, userId: victim._id.toString(), role: "researcher" });
    assert.equal(res.status, 401);
    const after = await User.findById(victim._id);
    assert.ok(!after!.roles.includes("researcher" as any));
  });

  it("select-role only ever changes the caller, never the account named in the body", async () => {
    const caller = await createUser();
    const victim = await createUser();
    const res = await request(app)
      .post("/api/auth/select-role")
      .set(bearer(generateSessionToken(caller)))
      .send({ email: victim.email, userId: victim._id.toString(), role: "researcher" });
    assert.equal(res.status, 200);
    const victimAfter = await User.findById(victim._id);
    assert.ok(!victimAfter!.roles.includes("researcher" as any));
    const callerAfter = await User.findById(caller._id);
    assert.ok(callerAfter!.roles.includes("researcher" as any));
  });

  for (const role of ["institution", "company", "tuition_provider", "provider", "teacher"]) {
    it(`select-role refuses self-assignment of privileged role '${role}'`, async () => {
      const caller = await createUser();
      const res = await request(app)
        .post("/api/auth/select-role")
        .set(bearer(generateSessionToken(caller)))
        .send({ role });
      assert.ok(res.status >= 400 && res.status < 500, `expected 4xx, got ${res.status}`);
      const after = await User.findById(caller._id);
      assert.ok(!after!.roles.includes(role as any));
    });
  }
});

// ---------------------------------------------------------------------------
describe("S-04: research module identity comes only from the verified session", () => {
  it("rejects research requests without a token, even with identity headers", async () => {
    const b = await createResearcher();
    const res = await request(app)
      .get("/api/research/projects")
      .set({ "x-user-id": b.user._id.toString(), "x-researcher-id": b.profile._id.toString() });
    assert.equal(res.status, 401);
  });

  it("ignores x-researcher-id headers that name another researcher", async () => {
    const a = await createResearcher();
    const b = await createResearcher();
    await ResearchProject.create({ ownerId: b.profile._id, title: "B private project" });
    await ResearchProject.create({ ownerId: a.profile._id, title: "A own project" });

    const res = await request(app)
      .get("/api/research/projects")
      .set(bearer(a.token))
      .set({ "x-researcher-id": b.profile._id.toString(), "x-user-id": b.user._id.toString() });

    assert.equal(res.status, 200);
    const titles = (res.body.data || []).map((p: any) => p.title);
    assert.ok(titles.includes("A own project"));
    assert.ok(!titles.includes("B private project"));
  });

  it("researcher profile endpoints never return another researcher's profile", async () => {
    const a = await createResearcher();
    const b = await createResearcher();

    const byId = await request(app).get(`/api/researchers/${b.profile._id}`).set(bearer(a.token));
    assert.equal(byId.status, 404);

    const byEmail = await request(app).get(`/api/researchers/by-email/${b.user.email}`).set(bearer(a.token));
    assert.equal(byEmail.status, 404);

    const me = await request(app)
      .get("/api/researchers/me")
      .set(bearer(a.token))
      .set({ "x-researcher-profile-id": b.profile._id.toString() });
    assert.equal(me.status, 200);
    assert.equal(String(me.body.data._id), String(a.profile._id));
  });

  it("researcher profile endpoints require authentication", async () => {
    const res = await request(app).get("/api/researchers/me");
    assert.equal(res.status, 401);
  });
});

// ---------------------------------------------------------------------------
describe("S-05: simulated gateway endpoints are removed", () => {
  for (const path of ["/api/payments/create-order", "/api/payments/verify", "/api/payments/next-instalment"]) {
    it(`${path} no longer exists`, async () => {
      const student = await createStudent();
      const res = await request(app).post(path).set(bearer(student.token)).send({});
      assert.equal(res.status, 404);
      assert.equal(await Enrollment.countDocuments({}), 0);
    });
  }

  it("webhook endpoint no longer exists", async () => {
    const res = await request(app).post("/api/payments/webhook").send({});
    assert.equal(res.status, 404);
  });

  it("self-reported tuition payment settlement no longer exists", async () => {
    const student = await createStudent();
    const res = await request(app)
      .post("/api/tuition/payments/verify")
      .set(bearer(student.token))
      .send({ requestId: new mongoose.Types.ObjectId().toString(), gatewayTransactionId: "TXN-FAKE", amountPaid: 1 });
    assert.equal(res.status, 404);
  });
});

// ---------------------------------------------------------------------------
describe("D12: direct enrolment never unlocks a paid course", () => {
  async function createCourse(price: number) {
    const provider = await createUser({ userType: "teacher" });
    return Course.create({
      title: `Course ${price}`,
      slug: `course-${price}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      description: "Test course",
      provider: provider._id,
      level: "Beginner",
      status: "published",
      price,
    });
  }

  it("rejects direct enrolment in a paid course and creates no enrolment", async () => {
    const student = await createStudent();
    const course = await createCourse(499);
    const res = await request(app).post(`/api/courses/${course._id}/enroll`).set(bearer(student.token));
    assert.equal(res.status, 400);
    assert.equal(await Enrollment.countDocuments({ course: course._id }), 0);
  });

  it("still allows direct enrolment in a free course", async () => {
    const student = await createStudent();
    const course = await createCourse(0);
    const res = await request(app).post(`/api/courses/${course._id}/enroll`).set(bearer(student.token));
    assert.equal(res.status, 201);
    const enrollment = await Enrollment.findOne({ course: course._id });
    assert.equal(enrollment?.paymentStatus, "free");
  });
});

// ---------------------------------------------------------------------------
describe("S-06: student sources require authentication and ownership", () => {
  async function createSourceFor(studentProfileId: mongoose.Types.ObjectId) {
    return Source.create({
      studentId: studentProfileId,
      originalName: "notes.pdf",
      storedName: "notes.pdf",
      type: "file",
      mimeType: "application/pdf",
      size: 10,
      storagePath: "uploads/students/none/notes.pdf",
      status: "ready",
    });
  }

  it("rejects unauthenticated access to every source endpoint", async () => {
    const a = await createStudent();
    const source = await createSourceFor(a.profile._id as mongoose.Types.ObjectId);
    const calls = [
      request(app).get(`/api/students/${a.profile._id}/sources`),
      request(app).get(`/api/sources/${source._id}`),
      request(app).get(`/api/sources/${source._id}/content`),
      request(app).get(`/api/sources/${source._id}/file`),
      request(app).delete(`/api/sources/${source._id}`),
      request(app).post(`/api/sources/${source._id}/ai/chat`).send({ query: "x" }),
      request(app).put(`/api/sources/${source._id}/notes`).send({ notes: "x" }),
    ];
    const results = await Promise.all(calls);
    results.forEach((res, i) => {
      assert.equal(res.status, 401, `call #${i} returned ${res.status}`);
    });
    assert.ok(await Source.findById(source._id), "source must not be deleted");
  });

  it("hides another student's source (404) and refuses to delete it", async () => {
    const a = await createStudent();
    const b = await createStudent();
    const source = await createSourceFor(a.profile._id as mongoose.Types.ObjectId);

    const read = await request(app).get(`/api/sources/${source._id}`).set(bearer(b.token));
    assert.equal(read.status, 404);
    const del = await request(app).delete(`/api/sources/${source._id}`).set(bearer(b.token));
    assert.equal(del.status, 404);
    assert.ok(await Source.findById(source._id));
  });

  it("lets the owner read their own source", async () => {
    const a = await createStudent();
    const source = await createSourceFor(a.profile._id as mongoose.Types.ObjectId);
    const res = await request(app).get(`/api/sources/${source._id}`).set(bearer(a.token));
    assert.equal(res.status, 200);
  });

  it("refuses to list or upload into another student's folder", async () => {
    const a = await createStudent();
    const b = await createStudent();
    const list = await request(app).get(`/api/students/${a.profile._id}/sources`).set(bearer(b.token));
    assert.equal(list.status, 403);
    const upload = await request(app)
      .post(`/api/students/${a.profile._id}/sources`)
      .set(bearer(b.token))
      .attach("file", Buffer.from("hello"), "hello.txt");
    assert.equal(upload.status, 403);
  });

  it("rejects path-traversal student IDs before any file is written", async () => {
    const a = await createStudent();
    const res = await request(app)
      .post(`/api/students/..%2F..%2Fescape/sources`)
      .set(bearer(a.token))
      .attach("file", Buffer.from("hello"), "hello.txt");
    assert.equal(res.status, 400);
  });
});

// ---------------------------------------------------------------------------
describe("S-07: platform admin rights are never inferred from user type or email", () => {
  it("rejects a self-registered 'institution' account on tuition admin routes", async () => {
    const inst = await createUser({ userType: "institution" });
    const res = await request(app)
      .get("/api/admin/tuition/teachers")
      .set(bearer(generateSessionToken(inst)));
    assert.equal(res.status, 401);
  });

  it("rejects a user whose email merely contains 'admin'", async () => {
    const user = await createUser({ email: `admin.${Date.now()}@example.test` });
    for (const token of [generateSessionToken(user), generateAdminToken(user)]) {
      const res = await request(app).get("/api/admin/tuition/teachers").set(bearer(token));
      assert.ok([401, 403].includes(res.status), `got ${res.status}`);
    }
  });

  it("rejects the legacy default x-admin-key value", async () => {
    const res = await request(app)
      .get("/api/admin/tuition/teachers")
      .set({ "x-admin-key": "edupye-admin-secret-2026" });
    assert.equal(res.status, 401);
  });

  it("has no admin endpoints under the EduPye tuition path (admin lives only under /api/admin)", async () => {
    const ops = await createAdmin("Super Admin");
    for (const path of ["/api/tuition/admin/verifications", "/api/tuition/admin/pricing", "/api/tuition/admin/payouts"]) {
      const res = await request(app).get(path).set(bearer(generateAdminToken(ops)));
      assert.equal(res.status, 404, path);
    }
  });

  it("allows a Tuition Operations Admin with a valid admin token", async () => {
    const ops = await createAdmin("Tuition Operations Admin");
    const res = await request(app)
      .get("/api/admin/tuition/teachers")
      .set(bearer(generateAdminToken(ops)));
    assert.ok(![401, 403].includes(res.status), `got ${res.status}`);
  });
});

// ---------------------------------------------------------------------------
describe("D7: public site content is editable by Super Admin and Admin only", () => {
  it("rejects Tuition Operations Admin and teachers on CMS write routes", async () => {
    const ops = await createAdmin("Tuition Operations Admin");
    const teacher = await createUser({ userType: "teacher", teacherCode: "TCH-000001" });
    const writes = [
      (t: string) => request(app).put("/api/content/landing-page").set(bearer(t)).send({}),
      (t: string) => request(app).put("/api/admin/landing-content").set(bearer(t)).send({}),
      (t: string) => request(app).put("/api/public/landing-page").set(bearer(t)).send({}),
      (t: string) => request(app).put("/api/cms/landing-content").set(bearer(t)).send({}),
      (t: string) => request(app).put("/api/admin/cms/hero").set(bearer(t)).send({}),
      (t: string) => request(app).put("/api/content/some-key").set(bearer(t)).send({}),
    ];
    for (const token of [generateAdminToken(ops), generateSessionToken(teacher)]) {
      for (const [i, write] of writes.entries()) {
        const res = await write(token);
        assert.ok([401, 403].includes(res.status), `write #${i} got ${res.status}`);
      }
    }
  });

  it("allows an Admin", async () => {
    const admin = await createAdmin("Admin");
    const res = await request(app)
      .put("/api/content/landing-page")
      .set(bearer(generateAdminToken(admin)))
      .send({});
    assert.ok(![401, 403].includes(res.status), `got ${res.status}`);
  });
});

// ---------------------------------------------------------------------------
describe("S-09: mock Google tokens are honoured only in the test environment", () => {
  it("does not accept test-mock-google-token outside NODE_ENV=test", async () => {
    const originalEnv = process.env.NODE_ENV;
    const originalFetch = globalThis.fetch;
    process.env.NODE_ENV = "production";
    process.env.GOOGLE_CLIENT_ID = "client-id.apps.googleusercontent.com";
    // Simulate Google rejecting the bogus credential; no network access in tests
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "invalid_token" }), { status: 400 })) as typeof fetch;
    try {
      await assert.rejects(verifyGoogleIdToken("test-mock-google-token:victim@example.test"));
    } finally {
      process.env.NODE_ENV = originalEnv;
      globalThis.fetch = originalFetch;
      delete process.env.GOOGLE_CLIENT_ID;
    }
  });

  it("refuses Google sign-in when GOOGLE_CLIENT_ID is not configured", async () => {
    const originalEnv = process.env.NODE_ENV;
    const originalFetch = globalThis.fetch;
    process.env.NODE_ENV = "production";
    delete process.env.GOOGLE_CLIENT_ID;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ iss: "accounts.google.com", aud: "any-other-app", email: "x@example.test", email_verified: "true" }),
        { status: 200 }
      )) as typeof fetch;
    try {
      await assert.rejects(verifyGoogleIdToken("some-real-looking-token"), /GOOGLE_CLIENT_ID/);
    } finally {
      process.env.NODE_ENV = originalEnv;
      globalThis.fetch = originalFetch;
    }
  });
});

// ---------------------------------------------------------------------------
describe("S-10/F-02: configuration fails closed", () => {
  const withEnv = (vars: Record<string, string | undefined>, fn: () => void) => {
    const saved: Record<string, string | undefined> = {};
    for (const k of Object.keys(vars)) {
      saved[k] = process.env[k];
      if (vars[k] === undefined) delete process.env[k];
      else process.env[k] = vars[k];
    }
    try {
      fn();
    } finally {
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  };

  it("treats an unset NODE_ENV as production", () => {
    withEnv({ NODE_ENV: undefined }, () => assert.equal(getRuntimeMode(), "production"));
  });

  it("reports missing and weak secrets in production", () => {
    withEnv({ NODE_ENV: "production" }, () => {
      const errors = collectConfigurationErrors({ JWT_SECRET: "short" } as NodeJS.ProcessEnv);
      assert.ok(errors.some((e) => e.includes("MONGODB_URI")));
      assert.ok(errors.some((e) => e.includes("JWT_SECRET must be at least")));
      assert.ok(errors.some((e) => e.includes("EDUPYE_SSO_SECRET")));
      assert.ok(errors.some((e) => e.includes("GOOGLE_CLIENT_ID")));
    });
  });

  it("refuses development switches in production", () => {
    withEnv({ NODE_ENV: "production" }, () => {
      const errors = collectConfigurationErrors({
        MONGODB_URI: "mongodb://db",
        JWT_SECRET: "a".repeat(40),
        EDUPYE_SSO_SECRET: "b".repeat(40),
        GOOGLE_CLIENT_ID: "id",
        FRONTEND_URL: "https://app.example.test",
        ENABLE_MOCK_GOOGLE_AUTH: "true",
        AUTO_APPROVE_TUITION_DEV: "true",
      } as NodeJS.ProcessEnv);
      assert.ok(errors.some((e) => e.includes("ENABLE_MOCK_GOOGLE_AUTH")));
      assert.ok(errors.some((e) => e.includes("AUTO_APPROVE_TUITION_DEV")));
    });
  });

  it("accepts a complete production configuration", () => {
    withEnv({ NODE_ENV: "production" }, () => {
      const errors = collectConfigurationErrors({
        MONGODB_URI: "mongodb://db",
        JWT_SECRET: "a".repeat(40),
        EDUPYE_SSO_SECRET: "b".repeat(40),
        GOOGLE_CLIENT_ID: "id",
        FRONTEND_URL: "https://app.example.test",
      } as NodeJS.ProcessEnv);
      assert.deepEqual(errors, []);
    });
  });
});

// ---------------------------------------------------------------------------
describe("S-15: CORS allows only configured origins", () => {
  it("does not grant CORS to arbitrary *.vercel.app sites", async () => {
    const res = await request(app).get("/api/health").set("Origin", "https://attacker.vercel.app");
    assert.equal(res.headers["access-control-allow-origin"], undefined);
  });

  it("grants CORS to FRONTEND_URL", async () => {
    const res = await request(app).get("/api/health").set("Origin", "https://app.example.test");
    assert.equal(res.headers["access-control-allow-origin"], "https://app.example.test");
  });
});

// ---------------------------------------------------------------------------
describe("Institutions cannot change their own approval status", () => {
  it("ignores status in an institution admin's profile update", async () => {
    const owner = await createUser({ userType: "institution" });
    const inst = await Institution.create({
      name: "Pending Academy",
      slug: `pending-academy-${Date.now()}`,
      owner: owner._id,
      status: "pending",
    });
    const res = await request(app)
      .put(`/api/institutions/${inst._id}`)
      .set(bearer(generateSessionToken(owner)))
      .send({ status: "active", name: "Renamed Academy" });
    assert.equal(res.status, 200);
    const after = await Institution.findById(inst._id);
    assert.equal(after!.status, "pending");
    assert.equal(after!.name, "Renamed Academy");
  });
});
