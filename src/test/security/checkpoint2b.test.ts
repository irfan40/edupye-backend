/**
 * Checkpoint 2B: security regression tests.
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
import StudentProfile from "../../models/StudentProfile";
import ResearcherProfile from "../../models/ResearcherProfile";
import TeacherProfile from "../../models/TeacherProfile";
import { generateSessionToken } from "../../utils/token";
import { hashPassword, getPasswordPolicyError } from "../../utils/password";
import { escapeRegex } from "../../utils/regex";
import { resetRateLimits } from "../../middlewares/rate_limit";
import {
  signUploadUrl,
  signUploadUrlsInBody,
  stripSignedUploadLinksFromBody,
  verifyUploadSignature,
} from "../../utils/signed_upload";
import { contentMatchesKind } from "../../config/research_upload";

let app: Express;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const GOOD_PASSWORD = "Secure123";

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

async function createStudentWithPassword(password = GOOD_PASSWORD, storePlain = false) {
  const user = await createUser({
    userType: "student",
    password: storePlain ? password : await hashPassword(password),
  });
  await StudentProfile.create({ userId: user._id, name: "Student" });
  return user;
}

const login = (email: string, password: string) =>
  request(app).post("/api/auth/login").send({ email, password });

before(async () => {
  app = await startTestEnvironment();
});

after(async () => {
  await stopTestEnvironment();
});

beforeEach(async () => {
  await clearDatabase();
  resetRateLimits();
});

// ---------------------------------------------------------------------------
describe("S-18: user input is never used as a raw regular expression", () => {
  it("escapes regex metacharacters", () => {
    assert.equal(escapeRegex("a.b*c(d)"), "a\\.b\\*c\\(d\\)");
    assert.equal(new RegExp(`^${escapeRegex(".*")}$`).test("anything"), false);
  });

  it("an identifier of '.*' does not match some other account", async () => {
    await createStudentWithPassword();
    const res = await request(app).post("/api/auth/login").send({ identifier: ".*", password: GOOD_PASSWORD });
    assert.notEqual(res.status, 200);
    assert.equal(res.body.token, undefined);
  });
});

// ---------------------------------------------------------------------------
describe("S-20: password policy, lockout and legacy plain-text passwords", () => {
  it("policy requires 8+ characters with a letter and a digit", () => {
    assert.ok(getPasswordPolicyError("short1"));
    assert.ok(getPasswordPolicyError("onlyletters"));
    assert.ok(getPasswordPolicyError("12345678"));
    assert.equal(getPasswordPolicyError(GOOD_PASSWORD), null);
  });

  it("registration rejects a weak password and accepts a strong one", async () => {
    const weak = await request(app)
      .post("/api/auth/register")
      .send({ email: uniqueEmail("reg"), password: "abc123", userType: "student" });
    assert.equal(weak.status, 400);

    const strong = await request(app)
      .post("/api/auth/register")
      .send({ email: uniqueEmail("reg"), password: GOOD_PASSWORD, userType: "student" });
    assert.ok([200, 201].includes(strong.status), `unexpected ${strong.status}: ${strong.body.message}`);
  });

  it("locks sign-in for 15 minutes after 5 wrong passwords, with a generic message", async () => {
    const user = await createStudentWithPassword();
    for (let i = 0; i < 5; i++) {
      const res = await login(user.email, "Wrong1234");
      assert.equal(res.status, 401);
    }
    const stored = await User.findById(user._id).lean();
    assert.ok(stored?.lockoutUntil && new Date(stored.lockoutUntil).getTime() > Date.now());

    const blocked = await login(user.email, GOOD_PASSWORD);
    assert.notEqual(blocked.status, 200, "correct password must not work while locked out");
    assert.equal(blocked.body.token, undefined);
  });

  it("a successful sign-in resets the failure counter", async () => {
    const user = await createStudentWithPassword();
    await login(user.email, "Wrong1234");
    await login(user.email, "Wrong1234");
    const ok = await login(user.email, GOOD_PASSWORD);
    assert.equal(ok.status, 200);
    const stored = await User.findById(user._id).lean();
    assert.equal(stored?.failedLoginAttempts ?? 0, 0);
  });

  it("re-hashes a legacy plain-text password at the next sign-in", async () => {
    const user = await createStudentWithPassword("Legacy123", true);
    const ok = await login(user.email, "Legacy123");
    assert.equal(ok.status, 200);
    const stored = await User.findById(user._id).lean();
    assert.match(String(stored?.password), /^\$2[aby]\$/);
    assert.equal((await login(user.email, "Legacy123")).status, 200);
  });
});

// ---------------------------------------------------------------------------
describe("S-19: sessions end on lock, logout and password change", () => {
  it("a locked or inactive account is rejected immediately with an existing token", async () => {
    const user = await createStudentWithPassword();
    const token = generateSessionToken(user);
    assert.equal((await request(app).get("/api/auth/me").set(bearer(token))).status, 200);

    for (const status of ["Locked", "Inactive"]) {
      await User.updateOne({ _id: user._id }, { status });
      const res = await request(app).get("/api/auth/me").set(bearer(token));
      assert.equal(res.status, 401, `status ${status} should end the session`);
      const protectedRes = await request(app).get("/api/payments/manual/submissions/mine").set(bearer(token));
      assert.equal(protectedRes.status, 401);
    }
  });

  it("logout ends the session on every device", async () => {
    const user = await createStudentWithPassword();
    const deviceA = generateSessionToken(user);
    const deviceB = generateSessionToken(user);
    const out = await request(app).post("/api/auth/logout").set(bearer(deviceA));
    assert.equal(out.status, 200);
    assert.equal((await request(app).get("/api/auth/me").set(bearer(deviceA))).status, 401);
    assert.equal((await request(app).get("/api/auth/me").set(bearer(deviceB))).status, 401);
    // Signing in again works and yields a fresh valid session.
    const again = await login(user.email, GOOD_PASSWORD);
    assert.equal(again.status, 200);
    assert.equal((await request(app).get("/api/auth/me").set(bearer(again.body.token))).status, 200);
  });

  it("change-password needs the current password, applies the policy and revokes other sessions", async () => {
    const user = await createStudentWithPassword();
    const other = generateSessionToken(user);
    const token = generateSessionToken(user);

    const wrong = await request(app)
      .post("/api/auth/change-password")
      .set(bearer(token))
      .send({ currentPassword: "Nope12345", newPassword: "Another123" });
    assert.ok([400, 401].includes(wrong.status));

    const weak = await request(app)
      .post("/api/auth/change-password")
      .set(bearer(token))
      .send({ currentPassword: GOOD_PASSWORD, newPassword: "weak" });
    assert.equal(weak.status, 400);

    const ok = await request(app)
      .post("/api/auth/change-password")
      .set(bearer(token))
      .send({ currentPassword: GOOD_PASSWORD, newPassword: "Another123" });
    assert.equal(ok.status, 200, ok.body.message);
    assert.ok(ok.body.token || ok.body.data?.token);
    const newToken = ok.body.token || ok.body.data?.token;

    assert.equal((await request(app).get("/api/auth/me").set(bearer(other))).status, 401);
    assert.equal((await request(app).get("/api/auth/me").set(bearer(newToken))).status, 200);
    assert.equal((await login(user.email, GOOD_PASSWORD)).status, 401);
    assert.equal((await login(user.email, "Another123")).status, 200);
  });
});

// ---------------------------------------------------------------------------
describe("S-20: teachers must confirm their current password", () => {
  it("own change needs the current password; result is hashed and other sessions end", async () => {
    const user = await createUser({ userType: "teacher", password: await hashPassword(GOOD_PASSWORD) });
    const profile = await TeacherProfile.create({ userId: user._id, name: "Teacher" });
    const token = generateSessionToken(user);
    const url = `/api/teachers/${profile._id}/password`;

    const missing = await request(app).put(url).set(bearer(token)).send({ password: "Another123" });
    assert.equal(missing.status, 400);
    const wrong = await request(app)
      .put(url)
      .set(bearer(token))
      .send({ currentPassword: "Wrong1234", password: "Another123" });
    assert.equal(wrong.status, 400);

    const ok = await request(app)
      .put(url)
      .set(bearer(token))
      .send({ currentPassword: GOOD_PASSWORD, password: "Another123" });
    assert.equal(ok.status, 200, ok.body.message);
    const stored = await User.findById(user._id).lean();
    assert.match(String(stored?.password), /^\$2[aby]\$/);
    assert.equal((await request(app).get("/api/auth/me").set(bearer(token))).status, 401);
    assert.equal((await request(app).get("/api/auth/me").set(bearer(ok.body.token))).status, 200);
  });

  it("S-26: an auto-created student profile holds no invented board or class", async () => {
    const user = await createUser({ userType: "student" });
    const res = await request(app).get("/api/students/dashboard/analytics").set(bearer(generateSessionToken(user)));
    assert.ok(res.status < 500);
    const profile = await StudentProfile.findOne({ userId: user._id }).lean();
    assert.ok(profile, "middleware should have created the profile");
    {
      assert.equal(profile.schoolDetails?.board, undefined);
      assert.equal(profile.education?.classLevel, undefined);
    }
  });
});

// ---------------------------------------------------------------------------
describe("S-17 / S-13: AI requires sign-in; sign-in and AI are rate limited", () => {
  it("guest AI chat is refused", async () => {
    const res = await request(app).post("/api/ai/chat").send({ message: "hello" });
    assert.equal(res.status, 401);
  });

  it("repeated sign-in attempts for one account are throttled with 429", async () => {
    process.env.RATE_LIMIT_IN_TESTS = "true";
    try {
      const email = uniqueEmail("rl");
      let last = 0;
      for (let i = 0; i < 11; i++) last = (await login(email, "Wrong1234")).status;
      assert.equal(last, 429);
    } finally {
      delete process.env.RATE_LIMIT_IN_TESTS;
      resetRateLimits();
    }
  });
});

// ---------------------------------------------------------------------------
describe("S-25 / S-22: security headers and error masking", () => {
  it("sends hardening headers and hides the framework", async () => {
    const res = await request(app).get("/");
    assert.equal(res.headers["x-powered-by"], undefined);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.ok(res.headers["referrer-policy"]);
  });

  it("does not leak internal error text on 5xx in production", async () => {
    const user = await createStudentWithPassword();
    const token = generateSessionToken(user);
    const originalFindOne = User.findOne.bind(User);
    // Make only the e-mail lookup fail with an "internal" message; session lookups keep working.
    (User as any).findOne = (filter: any, ...rest: any[]) => {
      if (filter && typeof filter === "object" && "email" in filter) {
        throw new Error("internal detail: mongo host db-7.internal:27017");
      }
      return (originalFindOne as any)(filter, ...rest);
    };
    process.env.NODE_ENV = "production";
    try {
      const url = `/api/students/by-email/${encodeURIComponent(user.email)}`;
      const res = await request(app).get(url).set(bearer(token));
      assert.equal(res.status, 500);
      assert.equal(res.body.message, "Something went wrong. Please try again later.");
      assert.doesNotMatch(JSON.stringify(res.body), /db-7\.internal/);

      process.env.NODE_ENV = "test";
      const devRes = await request(app).get(url).set(bearer(token));
      assert.match(devRes.body.message, /internal detail/, "dev/test keeps the message for debugging");
    } finally {
      process.env.NODE_ENV = "test";
      (User as any).findOne = originalFindOne;
    }
  });
});

// ---------------------------------------------------------------------------
describe("S-23: profile lookups by e-mail are limited", () => {
  it("a student can read only their own profile by e-mail", async () => {
    const me = await createStudentWithPassword();
    const someone = await createStudentWithPassword();
    const token = generateSessionToken(me);
    const own = await request(app).get(`/api/students/by-email/${encodeURIComponent(me.email)}`).set(bearer(token));
    assert.notEqual(own.status, 403);
    const other = await request(app)
      .get(`/api/students/by-email/${encodeURIComponent(someone.email)}`)
      .set(bearer(token));
    assert.equal(other.status, 403);
  });

  it("students cannot search other students", async () => {
    const me = await createStudentWithPassword();
    const res = await request(app).get("/api/students/search?q=a").set(bearer(generateSessionToken(me)));
    assert.ok([401, 403].includes(res.status), `expected rejection, got ${res.status}`);
    assert.equal(res.body.data, undefined);
  });
});

// ---------------------------------------------------------------------------
describe("S-24: research uploads must contain what their extension says", () => {
  it("recognises real file signatures", () => {
    assert.equal(contentMatchesKind(Buffer.from("%PDF-1.7"), "pdf"), true);
    assert.equal(contentMatchesKind(Buffer.from("MZ\x90\x00"), "pdf"), false);
    assert.equal(contentMatchesKind(Buffer.from("a,b\n1,2"), "text"), true);
    assert.equal(contentMatchesKind(Buffer.from([0x4d, 0x5a, 0x00, 0x01]), "text"), false);
  });

  const createdFiles: string[] = [];
  after(() => {
    for (const file of createdFiles) fs.rmSync(file, { force: true });
  });

  it("rejects a disguised executable and deletes it; accepts a real PDF", async () => {
    const user = await createUser({ userType: "researcher" });
    await ResearcherProfile.create({ userId: user._id, fullName: "Researcher" });
    const token = generateSessionToken(user);
    const dir = path.resolve("uploads", "research", "documents");
    const before = new Set(fs.existsSync(dir) ? fs.readdirSync(dir) : []);

    const bad = await request(app)
      .post("/api/research/documents/upload")
      .set(bearer(token))
      .attach("file", Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]), "cp2b_fake.pdf");
    assert.equal(bad.status, 400);
    const afterBad = fs.readdirSync(dir).filter((f) => !before.has(f));
    assert.deepEqual(afterBad, [], "rejected file must be removed from disk");

    const exe = await request(app)
      .post("/api/research/documents/upload")
      .set(bearer(token))
      .attach("file", Buffer.from("echo hi"), "cp2b_script.exe");
    assert.equal(exe.status, 400);

    const good = await request(app)
      .post("/api/research/documents/upload")
      .set(bearer(token))
      .attach("file", Buffer.from("%PDF-1.4\n%test\n"), "cp2b_real.pdf");
    for (const f of fs.readdirSync(dir).filter((name) => !before.has(name))) createdFiles.push(path.join(dir, f));
    assert.ok([200, 201].includes(good.status), `unexpected ${good.status}: ${good.body.message}`);
  });
});

// ---------------------------------------------------------------------------
describe("S-12: uploaded files need a signed, expiring link", () => {
  const relDir = path.join("tuition_media", "cp2b-test");
  const absDir = path.resolve("uploads", relDir);
  const fileName = "secret.txt";

  before(() => {
    fs.mkdirSync(absDir, { recursive: true });
    fs.writeFileSync(path.join(absDir, fileName), "private content");
  });
  after(() => {
    fs.rmSync(absDir, { recursive: true, force: true });
  });

  const plainUrl = `/uploads/tuition_media/cp2b-test/${fileName}`;

  it("refuses a plain /uploads path", async () => {
    const res = await request(app).get(plainUrl);
    assert.equal(res.status, 403);
  });

  it("serves the file with a valid link and refuses tampered or expired links", async () => {
    const signed = signUploadUrl(plainUrl);
    assert.match(signed, /\?exp=\d+&sig=[a-f0-9]{64}$/);
    const ok = await request(app).get(signed);
    assert.equal(ok.status, 200);
    assert.equal(ok.text, "private content");

    const otherPath = signed.replace(fileName, "other.txt");
    assert.equal((await request(app).get(otherPath)).status, 403);

    const expired = signUploadUrl(plainUrl, Date.now() - 2 * 60 * 60 * 1000);
    assert.equal((await request(app).get(expired)).status, 403);
    assert.equal(verifyUploadSignature("../../.env", "9999999999", "0".repeat(64)), false);
  });

  it("CMS images stay public", () => {
    assert.equal(signUploadUrl("/uploads/cms/banner.png"), "/uploads/cms/banner.png");
  });

  it("signs paths inside API response bodies, including embedded HTML", () => {
    const body = signUploadUrlsInBody({
      a: plainUrl,
      html: `<img src="${plainUrl}">`,
      list: [{ fileUrl: "/uploads/courses/u1/video.mp4" }],
      external: "https://cdn.example.test/uploads/x.png",
    });
    assert.match(body.a, /\?exp=\d+&sig=/);
    assert.match(body.html, /secret\.txt\?exp=\d+&sig=[a-f0-9]+"/);
    assert.match(body.list[0].fileUrl, /\?exp=\d+&sig=/);
    assert.equal(body.external, "https://cdn.example.test/uploads/x.png");
  });

  it("signed links sent back by the client are stored as plain paths", () => {
    const signed = signUploadUrl(plainUrl);
    const req: any = { body: { fileUrl: signed, nested: { html: `<a href="${signed}">x</a>` }, list: [signed] } };
    let called = false;
    stripSignedUploadLinksFromBody(req, {} as any, () => {
      called = true;
    });
    assert.ok(called);
    assert.equal(req.body.fileUrl, plainUrl);
    assert.equal(req.body.nested.html, `<a href="${plainUrl}">x</a>`);
    assert.deepEqual(req.body.list, [plainUrl]);
  });
});
