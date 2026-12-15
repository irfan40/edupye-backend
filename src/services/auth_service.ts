import { isValidEmail } from "../utils/email";
import { isProductionMode } from "../config/env";
import mongoose from "mongoose";
import { recordAudit } from "./audit_service";
import User, { IUser, UserRole } from "../models/User";
import StudentProfile, { IStudentProfile } from "../models/StudentProfile";
import TeacherProfile, { ITeacherProfile } from "../models/TeacherProfile";
import ResearcherProfile, { IResearcherProfile } from "../models/ResearcherProfile";
import TuitionProviderProfile from "../models/TuitionProviderProfile";
import TuitionProgram from "../models/TuitionProgram";
import Course from "../models/Course";
import { hashPassword, verifyPassword, isLegacyPlaintext, assertPasswordPolicy } from "../utils/password";
import { isSessionStillValid, isBlockedAccountStatus } from "../utils/session";
import { isAdminAccount, ADMIN_ACCOUNT_REFUSED_MESSAGE } from "../utils/admin_roles";

/** Refuses an EduPye admin-application account at an EduPye app sign-in (403). */
function assertNotAdminAccount(user: { adminRole?: string | null; role?: string | null }): void {
  if (isAdminAccount(user)) {
    const err: any = new Error(ADMIN_ACCOUNT_REFUSED_MESSAGE);
    err.statusCode = 403;
    throw err;
  }
}

/** Refuses a locked / inactive / archived / suspended account at a Google sign-in (403). */
function assertAccountMaySignIn(user: { status?: string | null; isSuspended?: boolean }): void {
  if (user.isSuspended || isBlockedAccountStatus(user.status)) {
    const err: any = new Error("This account is locked or inactive. Please contact EduPye support.");
    err.statusCode = 403;
    throw err;
  }
}
import { generateSessionToken, verifySessionToken } from "../utils/token";

export interface RegisterInput {
  email: string;
  password?: string;
  name?: string;
  userType?: UserRole;
  isTuitionTeacher?: boolean;
  teachingGoal?: string;
  teacherType?: string;
  goal?: string;
}

export interface LoginInput {
  email: string;
  password?: string;
}

export interface AuthResult {
  user: {
    _id: string;
    email: string;
    name?: string;
    userType: string;
    activeRole: string;
    roles: string[];
    studentCode?: string;
    teacherCode?: string;
    tuitionApprovalStatus?: string;
    language?: string;
    [key: string]: any;
  };
  studentProfile?: any;
  teacherProfile?: any;
  researcherProfile?: any;
  token: string;
}

export function formatUserResponse(user: IUser) {
  const activeRole = user.activeRole || user.userType || "student";
  const roles =
    user.roles && Array.isArray(user.roles) && user.roles.length > 0
      ? user.roles
      : [activeRole];

  const isStudent =
    activeRole === "student" ||
    activeRole === "learner" ||
    activeRole === "personal" ||
    roles.some((r) => ["student", "learner", "personal"].includes(r));

  return {
    _id: (user._id as any).toString(),
    id: user.id || (user._id as any).toString(),
    userId: user.userId || `USR-${(user._id as any).toString().slice(-6).toUpperCase()}`,
    username: user.username,
    displayName: user.displayName || user.fullName || user.name || "User",
    fullName: user.fullName || user.name,
    email: user.email,
    name: user.name || user.displayName,
    userType: activeRole,
    activeRole,
    role: user.adminRole || user.role || activeRole,
    adminRole: user.adminRole,
    allowedModules: user.allowedModules,
    department: user.department,
    status: user.status || "Active",
    providerApprovalStatus: user.providerApprovalStatus || "none",
    avatarUrl: user.avatarUrl,
    roles,
    studentCode: user.studentCode,
    teacherCode: user.teacherCode,
    isTuitionTeacher: Boolean(
      user.isTuitionTeacher ||
      user.teachingGoal === "tuition" ||
      user.activeRole === "tuition_provider" ||
      user.userType === "tuition_provider" ||
      (user.teacherCode && user.tuitionApprovalStatus === "approved")
    ),
    teachingGoal: user.teachingGoal || (
      (user.isTuitionTeacher || user.teachingGoal === "tuition" || user.userType === "tuition_provider")
        ? "tuition"
        : "institution"
    ),
    tuitionApprovalStatus: (() => {
      const isTuition = Boolean(
        user.isTuitionTeacher ||
        user.teachingGoal === "tuition" ||
        user.activeRole === "tuition_provider" ||
        user.userType === "tuition_provider"
      );
      const isTeacherRole =
        user.activeRole === "teacher" ||
        user.userType === "teacher" ||
        (Array.isArray(user.roles) && user.roles.includes("teacher"));

      // Standard institution teachers have no tuition approval status
      if (isTeacherRole && !isTuition && !user.teacherCode) {
        return "none";
      }

      const hasCode = Boolean(user.studentCode || user.teacherCode);
      if (hasCode) {
        return user.tuitionApprovalStatus && user.tuitionApprovalStatus !== "none"
          ? user.tuitionApprovalStatus
          : "approved";
      }
      if (process.env.AUTO_APPROVE_TUITION_DEV === "true") {
        return user.tuitionApprovalStatus || "approved";
      }
      return user.tuitionApprovalStatus && user.tuitionApprovalStatus !== "approved"
        ? user.tuitionApprovalStatus
        : "none";
    })(),
    language: user.language || "English",
  };
}

export function shouldAutoEnrollInDev(user: IUser): boolean {
  if (process.env.AUTO_APPROVE_TUITION_DEV !== "true") return false;
  const isTuition = Boolean(
    user.isTuitionTeacher ||
    user.teachingGoal === "tuition" ||
    user.activeRole === "tuition_provider" ||
    user.userType === "tuition_provider"
  );
  const isStudent =
    user.activeRole === "student" ||
    user.activeRole === "learner" ||
    user.activeRole === "personal" ||
    user.userType === "student" ||
    user.userType === "learner" ||
    user.userType === "personal" ||
    (Array.isArray(user.roles) && user.roles.some((r) => ["student", "learner", "personal"].includes(r)));

  if (isStudent && !user.studentCode) return true;
  if (isTuition && !user.teacherCode) return true;
  return false;
}

export async function autoEnrollDemoTuitionProgram(user: IUser): Promise<void> {
  if (process.env.AUTO_APPROVE_TUITION_DEV !== "true") {
    return;
  }

  const isTuition = Boolean(
    user.isTuitionTeacher ||
    user.teachingGoal === "tuition" ||
    user.activeRole === "tuition_provider" ||
    user.userType === "tuition_provider"
  );
  const isTeacher =
    user.activeRole === "teacher" ||
    user.userType === "teacher" ||
    (Array.isArray(user.roles) && user.roles.includes("teacher"));

  // Never auto-issue tuition code or enroll standard institution teachers
  if (isTeacher && !isTuition) {
    return;
  }

  user.issuePermanentTuitionCode();
  await user.save();

    try {
      let demoProgram = await TuitionProgram.findOne({ code: "PRG-PHY12-DEMO" });
      if (!demoProgram) {
        demoProgram = await TuitionProgram.create({
          title: "Class 12 Physics - Mechanics & Electromagnetism",
          code: "PRG-PHY12-DEMO",
          subject: "Physics",
          grade: "Class 12",
          description: "Comprehensive Class 12 CBSE & competitive Physics tuition program covering mechanics, electrostatics, optics, and modern physics.",
          schedule: [
            { day: "Monday", startTime: "17:00", endTime: "18:30" },
            { day: "Wednesday", startTime: "17:00", endTime: "18:30" },
            { day: "Friday", startTime: "17:00", endTime: "18:30" },
          ],
          teacherIds: [],
          enrolledStudentIds: [],
          status: "active",
          maxCapacity: 50,
        });
      }

      const isTeacher =
        user.activeRole === "teacher" ||
        user.activeRole === "tuition_provider" ||
        user.userType === "teacher" ||
        user.userType === "tuition_provider" ||
        (Array.isArray(user.roles) && user.roles.some((r) => ["teacher", "tuition_provider"].includes(r)));

      const isStudent =
        user.activeRole === "student" ||
        user.activeRole === "learner" ||
        user.activeRole === "personal" ||
        user.userType === "student" ||
        user.userType === "learner" ||
        user.userType === "personal" ||
        (Array.isArray(user.roles) && user.roles.some((r) => ["student", "learner", "personal"].includes(r)));

      if (isTeacher) {
        if (!demoProgram.teacherIds.some((id: any) => id.toString() === (user._id as any).toString())) {
          demoProgram.teacherIds.push(user._id as any);
          await demoProgram.save();
        }
      }
      if (isStudent || !isTeacher) {
        if (!demoProgram.enrolledStudentIds.some((id: any) => id.toString() === (user._id as any).toString())) {
          demoProgram.enrolledStudentIds.push(user._id as any);
          await demoProgram.save();
        }
      }
    } catch (progErr) {
      console.warn("Auto-enroll demo program warning:", progErr);
    }
}

export const registerUser = async (data: RegisterInput): Promise<AuthResult> => {
  const cleanEmail = (data.email || "").trim().toLowerCase();
  if (!cleanEmail) {
    throw new Error("Email is required");
  }
  // F-17: reject malformed addresses before creating an account.
  if (!isValidEmail(cleanEmail)) {
    throw new Error("Please enter a valid email address.");
  }

  const existingUser = await User.findOne({ email: cleanEmail });
  if (existingUser) {
    throw new Error("This email ID already has an account or is already in use. Please log in instead.");
  }

  if (!data.password || typeof data.password !== "string" || data.password.trim().length === 0) {
    throw new Error("Password is required and cannot be empty.");
  }
  assertPasswordPolicy(data.password);

  const hashedPassword = await hashPassword(data.password);

  const resolvedName =
    data.name?.trim() ||
    cleanEmail.split("@")[0].replace(/[._]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  const targetRole: UserRole = data.userType || "student";
  const isTuitionReq = Boolean(
    targetRole === "tuition_provider" ||
    data.isTuitionTeacher === true ||
    data.teachingGoal === "tuition" ||
    data.teacherType === "tuition" ||
    data.goal?.toLowerCase().includes("tuition")
  );

  let user;
  try {
    user = await User.create({
      email: cleanEmail,
      password: hashedPassword,
      name: resolvedName,
      userType: targetRole,
      activeRole: targetRole,
      roles: [targetRole],
      language: "English",
      isTuitionTeacher: isTuitionReq,
      teachingGoal: data.teachingGoal || data.goal || (isTuitionReq ? "tuition" : "institution"),
      // D5: course providers wait for approval by the EduPye admin application before selling paid courses.
      ...(targetRole === "provider" ? { providerApprovalStatus: "pending" } : {}),
    });

    // Auto-approve tuition and issue permanent code ONLY when dev auto-approve is explicitly enabled AND user requested tuition
    if (isTuitionReq && process.env.AUTO_APPROVE_TUITION_DEV === "true") {
      await autoEnrollDemoTuitionProgram(user);
    } else if (isTuitionReq) {
      user.tuitionApprovalStatus = "pending";
      await user.save();
    }
  } catch (createErr: any) {
    if (createErr?.code === 11000 || (createErr?.name === "MongoServerError" && createErr?.code === 11000)) {
      throw new Error("This email ID already has an account or is already in use. Please log in instead.");
    }
    throw createErr;
  }

  const sessionToken = generateSessionToken(user);

  try {
    if (targetRole === "teacher") {
      const teacherProfile = await TeacherProfile.create({
        userId: user._id,
        name: resolvedName,
        teacherType: isTuitionReq ? "tuition" : (data.teacherType === "tuition" ? "tuition" : "institution"),
        goal: data.goal || (isTuitionReq ? "Tuition Mentoring" : "Lesson Planning"),
      });

      if (isTuitionReq) {
        let tuitionProfile = await TuitionProviderProfile.findOne({ userId: user._id });
        if (!tuitionProfile) {
          tuitionProfile = await TuitionProviderProfile.create({
            userId: user._id,
            fullName: resolvedName,
            headline: "Tuition Faculty & Subject Mentor",
            verificationStatus: process.env.AUTO_APPROVE_TUITION_DEV === "true" ? "verified" : "pending",
            platformTier: "standard",
            calculatedTier: "standard",
            isProvisionalTier: true,
            isActive: true,
            subjects: ["General Tuition"],
            classesTaught: ["All Levels"],
          });
        }
      }

      return {
        user: formatUserResponse(user),
        teacherProfile,
        token: sessionToken,
      };
    }

    if (targetRole === "researcher") {
      const researcherProfile = await ResearcherProfile.create({
        userId: user._id,
        fullName: resolvedName,
        contact: { email: user.email },
        onboardingCompleted: false,
        onboardingStep: 1,
      });

      return {
        user: formatUserResponse(user),
        researcherProfile,
        token: sessionToken,
      };
    }

    if (targetRole === "tuition_provider") {
      let tuitionProfile = await TuitionProviderProfile.findOne({ userId: user._id });
      if (!tuitionProfile) {
        tuitionProfile = await TuitionProviderProfile.create({
          userId: user._id,
          fullName: resolvedName,
          headline: "Tuition Faculty & Subject Mentor",
          verificationStatus: process.env.AUTO_APPROVE_TUITION_DEV === "true" ? "verified" : "pending",
          platformTier: "standard",
          calculatedTier: "standard",
          isProvisionalTier: true,
          isActive: true,
          subjects: ["General Tuition"],
          classesTaught: ["All Levels"],
        });
      }

      return {
        user: formatUserResponse(user),
        token: sessionToken,
      };
    }

    if (
      targetRole === "provider" ||
      targetRole === "learner" ||
      targetRole === "company" ||
      targetRole === "institution"
    ) {
      return {
        user: formatUserResponse(user),
        token: sessionToken,
      };
    }

    // Otherwise create StudentProfile
    const studentProfile = await StudentProfile.create({
      userId: user._id,
      name: resolvedName,
      goal: "School Curriculum Mastery",
      learningPath: "school",
      education: {
        level: "school",
        institution: "School",
        board: "CBSE",
        classLevel: "Class 10",
      },
      schoolDetails: {
        schoolName: "School",
        board: "CBSE",
        classLevel: "Class 10",
        studyMode: "full_syllabus",
        selectedSubject: "Mathematics",
      },
    });

    return {
      user: formatUserResponse(user),
      studentProfile,
      token: sessionToken,
    };
  } catch (err) {
    await User.findByIdAndDelete(user._id);
    throw err;
  }
};

/** S-13: lock a core account for 15 minutes after 5 consecutive failed passwords. */
const MAX_FAILED_LOGINS = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

export const loginUser = async (data: LoginInput): Promise<AuthResult> => {
  const cleanEmail = (data.email || "").trim().toLowerCase();
  if (!cleanEmail) {
    throw new Error("Email is required");
  }

  if (!data.password || typeof data.password !== "string" || data.password.trim().length === 0) {
    throw new Error("Password is required.");
  }

  const user = await User.findOne({ email: cleanEmail });
  if (!user) {
    throw new Error("Invalid email or password");
  }

  if (!user.password) {
    throw new Error("This account does not have password login enabled. Please sign in with Google or use your institutional portal.");
  }

  // S-13: temporary lockout after repeated failures
  if (user.lockoutUntil && user.lockoutUntil.getTime() > Date.now()) {
    const err: any = new Error("Too many failed login attempts. Please try again later.");
    err.statusCode = 429;
    throw err;
  }

  const isPasswordValid = await verifyPassword(data.password, user.password);
  if (!isPasswordValid) {
    const attempts = (user.failedLoginAttempts || 0) + 1;
    const locked = attempts >= MAX_FAILED_LOGINS;
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          failedLoginAttempts: locked ? 0 : attempts,
          lockoutUntil: locked ? new Date(Date.now() + LOGIN_LOCKOUT_MS) : null,
        },
      }
    );
    if (locked) {
      void recordAudit({
        action: "auth.account_locked_out",
        actor: { userId: user._id, email: user.email, kind: "user" },
        target: { type: "User", id: user._id },
        details: { reason: "too_many_failed_logins", minutes: LOGIN_LOCKOUT_MS / 60000 },
      });
    }
    throw new Error("Invalid email or password");
  }

  // S-19: locked / inactive / suspended accounts cannot sign in
  if (!isSessionStillValid(user as any, user.tokenVersion)) {
    const err: any = new Error("This account is locked or inactive. Please contact EduPye support.");
    err.statusCode = 403;
    throw err;
  }

  // Admin accounts work only in the EduPye admin application (owner decision, 2026-12-14).
  assertNotAdminAccount(user);

  if (user.failedLoginAttempts || user.lockoutUntil) {
    user.failedLoginAttempts = 0;
    user.lockoutUntil = null;
  }

  // Safe lazy upgrade: if legacy plaintext, upgrade to bcrypt hash
  if (isLegacyPlaintext(user.password)) {
    user.password = await hashPassword(data.password);
  }
  if (user.isModified()) {
    await user.save();
  }

  // Synchronize roles array and activeRole
  let userModified = false;
  if (!user.roles || !Array.isArray(user.roles) || user.roles.length === 0) {
    user.roles = [user.userType || "student"];
    userModified = true;
  }
  if (!user.activeRole) {
    user.activeRole = user.userType || user.roles[0] || "student";
    userModified = true;
  }

  // Populate implicit roles if profile exists or authored courses
  const hasAuthoredCourses = await Course.exists({ provider: user._id });
  if (hasAuthoredCourses && !user.roles.includes("provider")) {
    user.roles.push("provider");
    userModified = true;
  }
  const hasTeacherProfile = await TeacherProfile.exists({ userId: user._id });
  if (hasTeacherProfile && !user.roles.includes("teacher")) {
    user.roles.push("teacher");
    userModified = true;
  }
  const hasStudentProfile = await StudentProfile.exists({ userId: user._id });
  if (hasStudentProfile && !user.roles.includes("student")) {
    user.roles.push("student");
    userModified = true;
  }
  const hasResearcherProfile = await ResearcherProfile.exists({ userId: user._id });
  if (hasResearcherProfile && !user.roles.includes("researcher")) {
    user.roles.push("researcher");
    userModified = true;
  }
  const hasTuitionProfile = await TuitionProviderProfile.exists({ userId: user._id });
  if (hasTuitionProfile && !user.roles.includes("tuition_provider")) {
    user.roles.push("tuition_provider");
    userModified = true;
  }

  if (userModified) {
    await user.save();
  }

  // Auto-approve tuition and issue permanent code in dev if not yet issued
  if (shouldAutoEnrollInDev(user)) {
    await autoEnrollDemoTuitionProgram(user);
  }

  const sessionToken = generateSessionToken(user);

  const resolvedName =
    user.name ||
    cleanEmail.split("@")[0].replace(/[._]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  const currentActiveRole = user.activeRole || user.userType || "student";

  if (currentActiveRole === "teacher") {
    let teacherProfile = await TeacherProfile.findOne({ userId: user._id }).lean();

    if (!teacherProfile) {
      teacherProfile = (await TeacherProfile.create({
        userId: user._id,
        name: resolvedName,
        teacherType: "institution",
        goal: "Lesson Planning",
      })) as any;
    }

    return {
      user: formatUserResponse(user),
      teacherProfile,
      token: sessionToken,
    };
  }

  if (currentActiveRole === "provider") {
    return {
      user: formatUserResponse(user),
      token: sessionToken,
    };
  }

  if (currentActiveRole === "researcher") {
    let researcherProfile = await ResearcherProfile.findOne({ userId: user._id }).lean();

    if (!researcherProfile) {
      researcherProfile = (await ResearcherProfile.create({
        userId: user._id,
        fullName: resolvedName,
        contact: { email: user.email },
        onboardingCompleted: false,
        onboardingStep: 1,
      })) as any;
    }

    return {
      user: formatUserResponse(user),
      researcherProfile,
      token: sessionToken,
    };
  }

  if (
    currentActiveRole === "learner" ||
    currentActiveRole === "company" ||
    currentActiveRole === "institution" ||
    currentActiveRole === "tuition_provider"
  ) {
    return {
      user: formatUserResponse(user),
      token: sessionToken,
    };
  }

  let studentProfile = await StudentProfile.findOne({ userId: user._id }).lean();

  if (!studentProfile) {
    studentProfile = (await StudentProfile.create({
      userId: user._id,
      name: resolvedName,
      goal: "School Curriculum Mastery",
      learningPath: "school",
      education: {
        level: "school",
        institution: "School",
        board: "CBSE",
        classLevel: "Class 10",
      },
      schoolDetails: {
        schoolName: "School",
        board: "CBSE",
        classLevel: "Class 10",
        studyMode: "full_syllabus",
        selectedSubject: "Mathematics",
      },
    })) as any;
  }

  return {
    user: formatUserResponse(user),
    studentProfile,
    token: sessionToken,
  };
};

/**
 * Changes the signed-in user's password (S-20 policy). Ends the user's sessions on all
 * devices (S-19) and returns a fresh token so the current device stays signed in.
 */
export const changeOwnPassword = async (
  userId: string,
  currentPassword: unknown,
  newPassword: unknown
): Promise<{ token: string }> => {
  const user = await User.findById(userId);
  if (!user) throw new Error("User not found");
  if (typeof currentPassword !== "string" || !currentPassword) {
    throw new Error("Current password is required.");
  }
  if (!user.password || !(await verifyPassword(currentPassword, user.password))) {
    throw new Error("Current password is incorrect.");
  }
  assertPasswordPolicy(newPassword);
  if (newPassword === currentPassword) {
    throw new Error("The new password must be different from the current password.");
  }
  user.password = await hashPassword(newPassword as string);
  if ((user as any).passwordHash) (user as any).passwordHash = user.password;
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  await user.save();
  return { token: generateSessionToken(user) };
};

export const getCurrentUser = async (token: string): Promise<AuthResult> => {
  // Only a cryptographically valid session token identifies the caller.
  // Raw user IDs, usernames or emails are never accepted as credentials.
  const decoded = verifySessionToken(token);
  if (!decoded?.userId || !mongoose.Types.ObjectId.isValid(decoded.userId)) {
    throw new Error("Invalid or expired session");
  }

  const user: IUser | null = await User.findById(decoded.userId);
  if (!user) {
    throw new Error("User not found");
  }
  if (!isSessionStillValid(user as any, decoded.tv)) {
    throw new Error("Invalid or expired session");
  }

  // Synchronize roles array and activeRole
  let userModified = false;
  if (!user.roles || !Array.isArray(user.roles) || user.roles.length === 0) {
    user.roles = [user.userType || "student"];
    userModified = true;
  }
  if (!user.activeRole) {
    user.activeRole = user.userType || user.roles[0] || "student";
    userModified = true;
  }

  const hasAuthoredCourses = await Course.exists({ provider: user._id });
  if (hasAuthoredCourses && !user.roles.includes("provider")) {
    user.roles.push("provider");
    userModified = true;
  }
  const hasTeacherProfile = await TeacherProfile.exists({ userId: user._id });
  if (hasTeacherProfile && !user.roles.includes("teacher")) {
    user.roles.push("teacher");
    userModified = true;
  }
  const hasStudentProfile = await StudentProfile.exists({ userId: user._id });
  if (hasStudentProfile && !user.roles.includes("student")) {
    user.roles.push("student");
    userModified = true;
  }
  const hasResearcherProfile = await ResearcherProfile.exists({ userId: user._id });
  if (hasResearcherProfile && !user.roles.includes("researcher")) {
    user.roles.push("researcher");
    userModified = true;
  }
  const hasTuitionProfile = await TuitionProviderProfile.exists({ userId: user._id });
  if (hasTuitionProfile && !user.roles.includes("tuition_provider")) {
    user.roles.push("tuition_provider");
    userModified = true;
  }

  if (userModified) {
    await user.save();
  }

  // Auto-approve tuition and issue permanent code in dev if not yet issued
  if (shouldAutoEnrollInDev(user)) {
    await autoEnrollDemoTuitionProgram(user);
  }

  const sessionToken = generateSessionToken(user);
  const currentActiveRole = user.activeRole || user.userType || "student";

  if (currentActiveRole === "teacher") {
    const teacherProfile = await TeacherProfile.findOne({ userId: user._id }).lean();
    return {
      user: formatUserResponse(user),
      teacherProfile,
      token: sessionToken,
    };
  }

  if (currentActiveRole === "provider") {
    return {
      user: formatUserResponse(user),
      token: sessionToken,
    };
  }

  if (currentActiveRole === "researcher") {
    const researcherProfile = await ResearcherProfile.findOne({ userId: user._id }).lean();
    return {
      user: formatUserResponse(user),
      researcherProfile,
      token: sessionToken,
    };
  }

  if (
    currentActiveRole === "learner" ||
    currentActiveRole === "company" ||
    currentActiveRole === "institution" ||
    currentActiveRole === "tuition_provider"
  ) {
    return {
      user: formatUserResponse(user),
      token: sessionToken,
    };
  }

  const studentProfile = await StudentProfile.findOne({ userId: user._id }).lean();

  return {
    user: formatUserResponse(user),
    studentProfile,
    token: sessionToken,
  };
};

export interface UpdateRoleInput {
  userId?: string;
  email?: string;
  role: UserRole;
}

export const updateUserRole = async (input: UpdateRoleInput): Promise<AuthResult> => {
  const targetRole = input.role;
  if (!targetRole) {
    throw new Error("Role is required");
  }

  let user = null;
  let resolvedUserId = input.userId;
  if (resolvedUserId) {
    const decoded = verifySessionToken(resolvedUserId);
    if (decoded?.userId) {
      resolvedUserId = decoded.userId;
    }
  }

  if (resolvedUserId && mongoose.Types.ObjectId.isValid(resolvedUserId)) {
    user = await User.findById(resolvedUserId);
  } else if (input.email) {
    user = await User.findOne({ email: input.email.trim().toLowerCase() });
  }

  if (!user) {
    throw new Error("User not found");
  }

  if (!user.roles || !Array.isArray(user.roles)) {
    user.roles = [user.userType || "student"];
  }
  if (!user.roles.includes(targetRole)) {
    user.roles.push(targetRole);
  }
  user.activeRole = targetRole;
  user.userType = targetRole;
  await user.save();

  const sessionToken = generateSessionToken(user);

  const resolvedName =
    user.name ||
    user.email.split("@")[0].replace(/[._]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  if (targetRole === "teacher") {
    let teacherProfile = await TeacherProfile.findOne({ userId: user._id }).lean();
    if (!teacherProfile) {
      teacherProfile = (await TeacherProfile.create({
        userId: user._id,
        name: resolvedName,
        teacherType: "institution",
        goal: "Lesson Planning",
      })) as any;
    }
    return {
      user: formatUserResponse(user),
      teacherProfile,
      token: sessionToken,
    };
  }

  if (targetRole === "researcher") {
    let researcherProfile = await ResearcherProfile.findOne({ userId: user._id }).lean();
    if (!researcherProfile) {
      researcherProfile = (await ResearcherProfile.create({
        userId: user._id,
        fullName: resolvedName,
        contact: { email: user.email },
        onboardingCompleted: false,
        onboardingStep: 1,
      })) as any;
    }
    return {
      user: formatUserResponse(user),
      researcherProfile,
      token: sessionToken,
    };
  }

  if (targetRole === "student") {
    let studentProfile = await StudentProfile.findOne({ userId: user._id }).lean();
    if (!studentProfile) {
      studentProfile = (await StudentProfile.create({
        userId: user._id,
        name: resolvedName,
        goal: "School Curriculum Mastery",
        learningPath: "school",
        education: {
          level: "school",
          institution: "School",
          board: "CBSE",
          classLevel: "Class 10",
        },
        schoolDetails: {
          schoolName: "School",
          board: "CBSE",
          classLevel: "Class 10",
          studyMode: "full_syllabus",
          selectedSubject: "Science",
        },
      })) as any;
    }
    return {
      user: formatUserResponse(user),
      studentProfile,
      token: sessionToken,
    };
  }

  // provider, learner, company, institution, etc.
  return {
    user: formatUserResponse(user),
    token: sessionToken,
  };
};

export interface SwitchRoleInput {
  userId: string;
  role: UserRole;
}

export const switchUserRole = async (input: SwitchRoleInput): Promise<AuthResult> => {
  const { userId, role } = input;
  if (!role) {
    throw new Error("Target role is required");
  }

  const validRoles: UserRole[] = [
    "student",
    "teacher",
    "researcher",
    "institution",
    "company",
    "work",
    "personal",
    "provider",
    "learner",
    "tuition_provider",
  ];
  if (!validRoles.includes(role)) {
    throw new Error(`Invalid role '${role}'.`);
  }

  let resolvedUserId = userId;
  const decoded = verifySessionToken(userId);
  if (decoded?.userId) {
    resolvedUserId = decoded.userId;
  }

  if (!mongoose.Types.ObjectId.isValid(resolvedUserId)) {
    throw new Error("Invalid session token or user ID");
  }

  const user = await User.findById(resolvedUserId);
  if (!user) {
    throw new Error("User not found");
  }

  // Ensure user.roles has existing roles populated
  if (!user.roles || !Array.isArray(user.roles) || user.roles.length === 0) {
    user.roles = [user.userType || "student"];
  }

  // Check if user has authored courses, teacher profile, student profile, etc., and populate roles
  const hasAuthoredCourses = await Course.exists({ provider: user._id });
  if (hasAuthoredCourses && !user.roles.includes("provider")) {
    user.roles.push("provider");
  }
  const hasTeacherProfile = await TeacherProfile.exists({ userId: user._id });
  if (hasTeacherProfile && !user.roles.includes("teacher")) {
    user.roles.push("teacher");
  }
  const hasStudentProfile = await StudentProfile.exists({ userId: user._id });
  if (hasStudentProfile && !user.roles.includes("student")) {
    user.roles.push("student");
  }
  const hasResearcherProfile = await ResearcherProfile.exists({ userId: user._id });
  if (hasResearcherProfile && !user.roles.includes("researcher")) {
    user.roles.push("researcher");
  }

  // Strict check: user can only switch to a role they possess
  if (!user.roles.includes(role)) {
    throw new Error(`Unauthorized: You do not possess the '${role}' role. Please activate this role first.`);
  }

  user.activeRole = role;
  user.userType = role;
  await user.save();

  const sessionToken = generateSessionToken(user);
  const resolvedName =
    user.name ||
    user.email.split("@")[0].replace(/[._]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  let studentProfile = null;
  let teacherProfile = null;
  let researcherProfile = null;

  if (role === "teacher") {
    teacherProfile = await TeacherProfile.findOne({ userId: user._id }).lean();
    if (!teacherProfile) {
      teacherProfile = (await TeacherProfile.create({
        userId: user._id,
        name: resolvedName,
        teacherType: "institution",
        goal: "Lesson Planning",
      })) as any;
    }
  } else if (role === "researcher") {
    researcherProfile = await ResearcherProfile.findOne({ userId: user._id }).lean();
    if (!researcherProfile) {
      researcherProfile = (await ResearcherProfile.create({
        userId: user._id,
        fullName: resolvedName,
        contact: { email: user.email },
        onboardingCompleted: false,
        onboardingStep: 1,
      })) as any;
    }
  } else if (role === "student" || role === "learner") {
    studentProfile = await StudentProfile.findOne({ userId: user._id }).lean();
    if (!studentProfile && role === "student") {
      studentProfile = (await StudentProfile.create({
        userId: user._id,
        name: resolvedName,
        goal: "School Curriculum Mastery",
        learningPath: "school",
        education: {
          level: "school",
          institution: "School",
          board: "CBSE",
          classLevel: "Class 10",
        },
      })) as any;
    }
  }

  return {
    user: formatUserResponse(user),
    studentProfile,
    teacherProfile,
    researcherProfile,
    token: sessionToken,
  };
};

export interface ActivateRoleInput {
  userId: string;
  role: UserRole;
}

export const activateUserRole = async (input: ActivateRoleInput): Promise<AuthResult> => {
  const { userId, role } = input;
  if (!role) {
    throw new Error("Role to activate is required");
  }

  const validRoles: UserRole[] = [
    "student",
    "teacher",
    "researcher",
    "institution",
    "company",
    "work",
    "personal",
    "provider",
    "learner",
    "tuition_provider",
  ];
  if (!validRoles.includes(role)) {
    throw new Error(`Invalid role '${role}'.`);
  }

  // Security constraint: Prevent unauthorized self-assignment of privileged enterprise/institution/teacher roles
  if (
    role === "institution" ||
    role === "company" ||
    role === "teacher" ||
    role === "provider" ||
    (role as string) === "tuition_provider"
  ) {
    throw new Error(
      `Role '${role}' requires official verification, institutional invitation, or an onboarding application. Self-activation via direct API is disabled.`
    );
  }

  let resolvedUserId = userId;
  const decoded = verifySessionToken(userId);
  if (decoded?.userId) {
    resolvedUserId = decoded.userId;
  }

  if (!mongoose.Types.ObjectId.isValid(resolvedUserId)) {
    throw new Error("Invalid session token or user ID");
  }

  const user = await User.findById(resolvedUserId);
  if (!user) {
    throw new Error("User not found");
  }

  if (!user.roles || !Array.isArray(user.roles)) {
    user.roles = [user.userType || "student"];
  }

  if (!user.roles.includes(role)) {
    user.roles.push(role);
  }

  user.activeRole = role;
  user.userType = role;
  await user.save();

  return await switchUserRole({ userId: user._id.toString(), role });
};

export interface GoogleAuthInput {
  credential: string;
  userType?: UserRole;
}

export interface GoogleAuthResult extends AuthResult {
  isNewUser: boolean;
}

export interface GoogleTokenPayload {
  email: string;
  name?: string;
  sub: string;
  picture?: string;
}

/**
 * Validates a Google ID token.
 * In production/real calls, queries Google's official oauth2 tokeninfo endpoint.
 * In automated test suites, supports deterministic mock tokens (e.g. starting with "test-mock-google-token:").
 */
export async function verifyGoogleIdToken(token: string): Promise<GoogleTokenPayload> {
  if (!token || typeof token !== "string" || token.trim().length === 0) {
    throw new Error("Google credential (ID token) is required and cannot be empty.");
  }

  const trimmed = token.trim();

  // Test suite / mock support (only in non-production or for explicit test tokens)
  // Deterministic mock tokens are honoured ONLY inside the automated test environment.
  if (process.env.NODE_ENV === "test" && trimmed.startsWith("test-mock-google-token:")) {
    const parts = trimmed.split(":");
    const testEmail = (parts[1] || "test.user@example.com").trim().toLowerCase();
    const testName = parts[2] || "Test Google User";
    const testSub = parts[3] || "test-google-sub-12345";
    return {
      email: testEmail,
      name: testName,
      sub: testSub,
    };
  }

  const verifyUrl = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(trimmed)}`;
  let response: globalThis.Response;
  try {
    response = await fetch(verifyUrl);
  } catch (err: any) {
    throw new Error(`Failed to contact Google identity verification service: ${err?.message || err}`);
  }

  const data = (await response.json().catch(() => null)) as any;

  if (!response.ok || !data) {
    const desc = data?.error_description || data?.error || "Invalid or expired Google credential";
    throw new Error(desc);
  }

  // 1. Verify issuer
  const validIssuers = ["accounts.google.com", "https://accounts.google.com"];
  if (!validIssuers.includes(data.iss)) {
    throw new Error("Invalid Google token issuer");
  }

  // 2. Verify audience: the token must have been issued for THIS application.
  const configuredClientId = process.env.GOOGLE_CLIENT_ID?.trim();
  if (!configuredClientId) {
    throw new Error("Google sign-in is not configured on the server (GOOGLE_CLIENT_ID missing)");
  }
  if (data.aud !== configuredClientId) {
    throw new Error("Google token was not issued for this application (audience mismatch)");
  }

  // 3. Verify email & email_verified
  if (!data.email) {
    throw new Error("Google account email not provided");
  }
  if (data.email_verified !== "true" && data.email_verified !== true) {
    throw new Error("Google account email is not verified");
  }

  return {
    email: data.email.trim().toLowerCase(),
    name: data.name,
    sub: data.sub,
    picture: data.picture,
  };
}

export const authenticateWithGoogle = async (input: GoogleAuthInput): Promise<GoogleAuthResult> => {
  const payload = await verifyGoogleIdToken(input.credential);
  const cleanEmail = payload.email.trim().toLowerCase();

  const resolvedName =
    payload.name?.trim() ||
    cleanEmail.split("@")[0].replace(/[._]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  let user = await User.findOne({ email: cleanEmail });
  let isNewUser = false;

  if (user) {
    // Existing user login
    if (user.isSuspended || user.status === "suspended") {
      throw new Error("Your account has been suspended. Please contact support.");
    }

    if (!user.name && resolvedName) {
      user.name = resolvedName;
      await user.save();
    }
  } else {
    // New user creation
    isNewUser = true;
    const targetRole: UserRole = input.userType || "student";

    try {
      user = await User.create({
        email: cleanEmail,
        name: resolvedName,
        userType: targetRole,
        language: "English",
        status: "active",
      });
    } catch (createErr: any) {
      if (createErr?.code === 11000 || (createErr?.name === "MongoServerError" && createErr?.code === 11000)) {
        user = await User.findOne({ email: cleanEmail });
        if (!user) throw createErr;
        isNewUser = false;
      } else {
        throw createErr;
      }
    }
  }

  // Admin accounts work only in the EduPye admin application, and locked / inactive / archived
  // accounts cannot sign in with Google either (same rule as email and password sign-in).
  assertAccountMaySignIn(user);
  assertNotAdminAccount(user);

  // Synchronize roles array and activeRole
  let userModified = false;
  if (!user.roles || !Array.isArray(user.roles) || user.roles.length === 0) {
    user.roles = [user.userType || "student"];
    userModified = true;
  }
  if (!user.activeRole) {
    user.activeRole = user.userType || user.roles[0] || "student";
    userModified = true;
  }
  if (userModified) {
    await user.save();
  }

  // Auto-approve tuition and issue permanent code in dev if not yet issued
  if (shouldAutoEnrollInDev(user)) {
    await autoEnrollDemoTuitionProgram(user);
  } else if (
    (user.userType === "teacher" || user.userType === "tuition_provider" || user.activeRole === "teacher" || user.activeRole === "tuition_provider") &&
    // M-3: only a teacher with no decision yet goes to "pending"; an admin's reject, revoke or suspend stands.
    (!user.tuitionApprovalStatus || user.tuitionApprovalStatus === "none")
  ) {
    user.tuitionApprovalStatus = "pending";
    await user.save();
  }

  const sessionToken = generateSessionToken(user);

  try {
    const currentActiveRole = user.activeRole || user.userType || "student";

    if (currentActiveRole === "teacher") {
      let teacherProfile = await TeacherProfile.findOne({ userId: user._id }).lean();
      if (!teacherProfile) {
        teacherProfile = (await TeacherProfile.create({
          userId: user._id,
          name: resolvedName,
          teacherType: "institution",
          goal: "Lesson Planning",
        })) as any;
      }

      let tuitionProfile = await TuitionProviderProfile.findOne({ userId: user._id });
      if (!tuitionProfile) {
        await TuitionProviderProfile.create({
          userId: user._id,
          fullName: resolvedName,
          headline: "Tuition Faculty & Subject Mentor",
          verificationStatus: process.env.AUTO_APPROVE_TUITION_DEV === "true" ? "verified" : "pending",
          platformTier: "standard",
          calculatedTier: "standard",
          isProvisionalTier: true,
          isActive: true,
          subjects: ["General Tuition"],
          classesTaught: ["All Levels"],
        });
      }

      return {
        user: formatUserResponse(user),
        teacherProfile,
        token: sessionToken,
        isNewUser,
      };
    }

    if (currentActiveRole === "researcher") {
      let researcherProfile = await ResearcherProfile.findOne({ userId: user._id }).lean();
      if (!researcherProfile) {
        researcherProfile = (await ResearcherProfile.create({
          userId: user._id,
          fullName: resolvedName,
          contact: { email: user.email },
          onboardingCompleted: false,
          onboardingStep: 1,
        })) as any;
      }

      return {
        user: formatUserResponse(user),
        researcherProfile,
        token: sessionToken,
        isNewUser,
      };
    }

    if (
      currentActiveRole === "provider" ||
      currentActiveRole === "learner" ||
      currentActiveRole === "company" ||
      currentActiveRole === "institution" ||
      currentActiveRole === "tuition_provider"
    ) {
      if (currentActiveRole === "tuition_provider") {
        const hasTProfile = await TuitionProviderProfile.exists({ userId: user._id });
        if (!hasTProfile) {
          await TuitionProviderProfile.create({
            userId: user._id,
            fullName: resolvedName,
            headline: "Tuition Faculty & Subject Mentor",
            verificationStatus: "pending",
            platformTier: "standard",
            calculatedTier: "standard",
            isProvisionalTier: true,
            isActive: true,
          });
        }
      }
      return {
        user: formatUserResponse(user),
        token: sessionToken,
        isNewUser,
      };
    }

    // Default: student profile
    let studentProfile = await StudentProfile.findOne({ userId: user._id }).lean();
    if (!studentProfile) {
      studentProfile = (await StudentProfile.create({
        userId: user._id,
        name: resolvedName,
        goal: "School Curriculum Mastery",
        learningPath: "school",
        education: {
          level: "school",
          institution: "School",
          board: "CBSE",
          classLevel: "Class 10",
        },
        schoolDetails: {
          schoolName: "School",
          board: "CBSE",
          classLevel: "Class 10",
          studyMode: "full_syllabus",
          selectedSubject: "Mathematics",
        },
      })) as any;
    }

    return {
      user: formatUserResponse(user),
      studentProfile,
      token: sessionToken,
      isNewUser,
    };
  } catch (profileErr) {
    if (isNewUser && user?._id) {
      await User.findByIdAndDelete(user._id);
    }
    throw profileErr;
  }
};

export interface MockGoogleAuthInput {
  accountId?: string;
  email?: string;
  name?: string;
  userType?: UserRole;
  isNewUserTest?: boolean;
}

export const PREDEFINED_MOCK_GOOGLE_ACCOUNTS = [
  {
    id: "student",
    name: "Alex Mercer",
    email: "alex.student@edupye.test",
    defaultRole: "student" as UserRole,
    description: "Student account for Academic & Exam Prep testing",
  },
  {
    id: "teacher",
    name: "Prof. Sarah Jenkins",
    email: "sarah.teacher@edupye.test",
    defaultRole: "teacher" as UserRole,
    description: "Faculty account for Lesson Planning & Classroom testing",
  },
  {
    id: "researcher",
    name: "Dr. Elena Rostova",
    email: "elena.researcher@edupye.test",
    defaultRole: "researcher" as UserRole,
    description: "Researcher account for Literature Review & Discovery testing",
  },
  {
    id: "provider",
    name: "Marcus Vance",
    email: "marcus.provider@edupye.test",
    defaultRole: "provider" as UserRole,
    description: "Course Provider account for LMS & Course Builder testing",
  },
  {
    id: "learner",
    name: "David Kim",
    email: "david.learner@edupye.test",
    defaultRole: "learner" as UserRole,
    description: "Online Learner account for Career Courses testing",
  },
  {
    id: "new_user",
    name: "Jordan Lee (New Learner)",
    email: "jordan.newuser@edupye.test",
    defaultRole: "student" as UserRole,
    description: "New User account for simulating first-time registration and onboarding",
  },
];

export const authenticateMockGoogle = async (
  input: MockGoogleAuthInput
): Promise<GoogleAuthResult> => {
  // Production safeguard: Strictly reject mock authentication in production or when flag is not true
  const isProduction = isProductionMode();
  const isMockEnabled = process.env.ENABLE_MOCK_GOOGLE_AUTH === "true";

  if (isProduction || !isMockEnabled) {
    throw new Error("Mock Google authentication is disabled in this environment.");
  }

  let resolvedEmail = "";
  let resolvedName = "";
  let targetRole: UserRole = input.userType || "student";
  const forceNew = Boolean(input.isNewUserTest);

  if (input.accountId) {
    const preset = PREDEFINED_MOCK_GOOGLE_ACCOUNTS.find((a) => a.id === input.accountId);
    if (!preset) {
      throw new Error(`Invalid mock account ID: '${input.accountId}'`);
    }

    if (preset.id === "new_user" || forceNew) {
      const suffix = Date.now().toString().slice(-6);
      resolvedEmail = `new.tester.${suffix}@edupye.test`;
      resolvedName = input.name?.trim() || preset.name;
    } else {
      resolvedEmail = preset.email;
      resolvedName = preset.name;
    }

    targetRole = input.userType || preset.defaultRole;
  } else if (input.email) {
    const cleanEmail = input.email.trim().toLowerCase();
    // Enforce designated test domains to avoid spoofing real accounts
    const isTestDomain = cleanEmail.endsWith(".test") || cleanEmail.endsWith("@example.com");
    if (!isTestDomain) {
      throw new Error(
        "Mock test accounts must use a designated test domain (e.g., @edupye.test or @example.com)"
      );
    }
    resolvedEmail = cleanEmail;
    resolvedName =
      input.name?.trim() ||
      cleanEmail.split("@")[0].replace(/[._]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    targetRole = input.userType || "student";
  } else {
    throw new Error("Either accountId or email is required for mock authentication.");
  }

  let user = await User.findOne({ email: resolvedEmail });
  let isNewUser = false;

  if (user) {
    if (user.isSuspended || user.status === "suspended") {
      throw new Error("Your account has been suspended. Please contact support.");
    }

    if (!user.name && resolvedName) {
      user.name = resolvedName;
      await user.save();
    }
  } else {
    isNewUser = true;
    try {
      user = await User.create({
        email: resolvedEmail,
        name: resolvedName,
        userType: targetRole,
        language: "English",
        status: "active",
      });
    } catch (createErr: any) {
      if (
        createErr?.code === 11000 ||
        (createErr?.name === "MongoServerError" && createErr?.code === 11000)
      ) {
        user = await User.findOne({ email: resolvedEmail });
        if (!user) throw createErr;
        isNewUser = false;
      } else {
        throw createErr;
      }
    }
  }

  // Admin accounts work only in the EduPye admin application, and locked / inactive / archived
  // accounts cannot sign in with Google either (same rule as email and password sign-in).
  assertAccountMaySignIn(user);
  assertNotAdminAccount(user);

  // Synchronize roles array and activeRole
  let userModified = false;
  if (!user.roles || !Array.isArray(user.roles) || user.roles.length === 0) {
    user.roles = [user.userType || "student"];
    userModified = true;
  }
  if (!user.activeRole) {
    user.activeRole = user.userType || user.roles[0] || "student";
    userModified = true;
  }
  if (userModified) {
    await user.save();
  }

  // Auto-approve tuition and issue permanent code in dev if not yet issued
  if (shouldAutoEnrollInDev(user)) {
    await autoEnrollDemoTuitionProgram(user);
  } else if (
    (user.userType === "teacher" || user.userType === "tuition_provider" || user.activeRole === "teacher" || user.activeRole === "tuition_provider") &&
    // M-3: only a teacher with no decision yet goes to "pending"; an admin's reject, revoke or suspend stands.
    (!user.tuitionApprovalStatus || user.tuitionApprovalStatus === "none")
  ) {
    user.tuitionApprovalStatus = "pending";
    await user.save();
  }

  const sessionToken = generateSessionToken(user);

  try {
    const currentActiveRole = user.activeRole || user.userType || "student";

    if (currentActiveRole === "teacher") {
      let teacherProfile = await TeacherProfile.findOne({ userId: user._id }).lean();
      if (!teacherProfile) {
        teacherProfile = (await TeacherProfile.create({
          userId: user._id,
          name: resolvedName,
          teacherType: "institution",
          goal: "Lesson Planning",
        })) as any;
      }

      let tuitionProfile = await TuitionProviderProfile.findOne({ userId: user._id });
      if (!tuitionProfile) {
        await TuitionProviderProfile.create({
          userId: user._id,
          fullName: resolvedName,
          headline: "Tuition Faculty & Subject Mentor",
          verificationStatus: process.env.AUTO_APPROVE_TUITION_DEV === "true" ? "verified" : "pending",
          platformTier: "standard",
          calculatedTier: "standard",
          isProvisionalTier: true,
          isActive: true,
          subjects: ["General Tuition"],
          classesTaught: ["All Levels"],
        });
      }

      return {
        user: formatUserResponse(user),
        teacherProfile,
        token: sessionToken,
        isNewUser,
      };
    }

    if (currentActiveRole === "researcher") {
      let researcherProfile = await ResearcherProfile.findOne({ userId: user._id }).lean();
      if (!researcherProfile) {
        researcherProfile = (await ResearcherProfile.create({
          userId: user._id,
          fullName: resolvedName,
          contact: { email: user.email },
          onboardingCompleted: false,
          onboardingStep: 1,
        })) as any;
      }

      return {
        user: formatUserResponse(user),
        researcherProfile,
        token: sessionToken,
        isNewUser,
      };
    }

    if (
      currentActiveRole === "provider" ||
      currentActiveRole === "learner" ||
      currentActiveRole === "company" ||
      currentActiveRole === "institution" ||
      currentActiveRole === "tuition_provider"
    ) {
      if (currentActiveRole === "tuition_provider") {
        const hasTProfile = await TuitionProviderProfile.exists({ userId: user._id });
        if (!hasTProfile) {
          await TuitionProviderProfile.create({
            userId: user._id,
            fullName: resolvedName,
            headline: "Tuition Faculty & Subject Mentor",
            verificationStatus: "pending",
            platformTier: "standard",
            calculatedTier: "standard",
            isProvisionalTier: true,
            isActive: true,
          });
        }
      }
      return {
        user: formatUserResponse(user),
        token: sessionToken,
        isNewUser,
      };
    }

    // Default: student profile
    let studentProfile = await StudentProfile.findOne({ userId: user._id }).lean();
    if (!studentProfile) {
      studentProfile = (await StudentProfile.create({
        userId: user._id,
        name: resolvedName,
        goal: "School Curriculum Mastery",
        learningPath: "school",
        education: {
          level: "school",
          institution: "School",
          board: "CBSE",
          classLevel: "Class 10",
        },
        schoolDetails: {
          schoolName: "School",
          board: "CBSE",
          classLevel: "Class 10",
          studyMode: "full_syllabus",
          selectedSubject: "Mathematics",
        },
      })) as any;
    }

    return {
      user: formatUserResponse(user),
      studentProfile,
      token: sessionToken,
      isNewUser,
    };
  } catch (profileErr) {
    if (isNewUser && user?._id) {
      await User.findByIdAndDelete(user._id);
    }
    throw profileErr;
  }
};
