import { Request, Response } from "express";
import TuitionProviderProfile from "../models/TuitionProviderProfile";
import AcademyEnquiry from "../models/AcademyEnquiry";
import User from "../models/User";
import { hashPassword, getPasswordPolicyError } from "../utils/password";

/**
 * What is left of the tuition provider controller after the marketplace was removed (owner decision,
 * 2026-12-14: programmes only). Tutor applications from the public "Become a tutor" page and the
 * teacher's demo sessions stay.
 */

/**
 * Public endpoint for prospective tuition tutors to submit an application.
 * Creates/links a unified User account (teacher role, pending approval) and TuitionProviderProfile.
 */
export const applyForTutor = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      fullName,
      email,
      phone,
      password,
      qualification,
      subjects,
      grades,
      experienceYears,
      bio,
      demoLink,
    } = req.body;

    const trimmedName = (fullName || "").trim();
    const cleanEmail = (email || "").trim().toLowerCase();
    const cleanPhone = (phone || "").trim();
    const cleanPassword = (password || "").trim();

    if (!trimmedName) {
      res.status(400).json({ success: false, message: "Full Name is required." });
      return;
    }

    if (!cleanEmail || !cleanEmail.includes("@") || !cleanEmail.includes(".")) {
      res.status(400).json({ success: false, message: "A valid email address is required." });
      return;
    }

    if (!cleanPhone || cleanPhone.length < 8) {
      res.status(400).json({ success: false, message: "A valid phone number with country code is required." });
      return;
    }

    const passwordPolicyError = getPasswordPolicyError(cleanPassword);
    if (passwordPolicyError) {
      res.status(400).json({ success: false, message: passwordPolicyError });
      return;
    }

    // Check if user already exists
    let user = await User.findOne({ email: cleanEmail });
    if (user) {
      // If user already exists and has an approved or pending tutor application
      if (user.role === "teacher" || user.userType === "teacher" || user.tuitionApprovalStatus) {
        res.status(400).json({
          success: false,
          message: "An account with this email is already registered. Please log in or check your application status.",
        });
        return;
      }
      // Upgrade existing non-teacher user
      user.role = "teacher";
      user.userType = "teacher";
      if (!user.roles.includes("teacher")) {
        user.roles.push("teacher");
      }
      user.activeRole = "teacher";
      user.phone = cleanPhone;
      user.tuitionApprovalStatus = "pending";
      await user.save();
    } else {
      const hashedPassword = await hashPassword(cleanPassword);
      user = await User.create({
        email: cleanEmail,
        password: hashedPassword,
        passwordHash: hashedPassword,
        name: trimmedName,
        displayName: trimmedName,
        fullName: trimmedName,
        phone: cleanPhone,
        role: "teacher",
        userType: "teacher",
        roles: ["teacher"],
        activeRole: "teacher",
        tuitionApprovalStatus: "pending",
      });
    }

    // Parse subjects & grades into arrays
    const parsedSubjects = Array.isArray(subjects)
      ? subjects
      : typeof subjects === "string" && subjects.trim()
      ? subjects.split(",").map((s: string) => s.trim()).filter(Boolean)
      : ["General Tuition"];

    const parsedGrades = Array.isArray(grades)
      ? grades
      : typeof grades === "string" && grades.trim()
      ? grades.split(",").map((g: string) => g.trim()).filter(Boolean)
      : ["Class 11-12"];

    const qualificationsArray = Array.isArray(qualification)
      ? qualification
      : qualification && typeof qualification === "string"
      ? [qualification.trim()]
      : [];

    // Create or update TuitionProviderProfile
    const profile = await TuitionProviderProfile.findOneAndUpdate(
      { userId: user._id },
      {
        userId: user._id,
        fullName: trimmedName,
        contactPhone: cleanPhone,
        qualifications: qualificationsArray,
        subjects: parsedSubjects,
        classesTaught: parsedGrades,
        experienceYears: Number(experienceYears) || 0,
        bio: (bio || "").trim(),
        demoLink: (demoLink || "").trim(),
        verificationStatus: "pending",
        interviewStatus: "pending_interview",
        platformTier: "standard",
        calculatedTier: "standard",
        isActive: true,
      },
      { returnDocument: "after", upsert: true }
    );

    res.status(201).json({
      success: true,
      message: "Tuition tutor application submitted successfully! Our team will review your application and schedule an interview.",
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
      },
      profile: {
        id: profile._id,
        interviewStatus: profile.interviewStatus,
        subjects: profile.subjects,
        classesTaught: profile.classesTaught,
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message || "Failed to submit tutor application." });
  }
};

/**
 * GET /api/tuition/demo-sessions
 * Protected endpoint for tuition teachers to view their assigned trial demo sessions
 */
export const getMyDemoSessions = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }

    const query: any = {
      $or: [
        { assignedTutorId: user._id },
        ...(user.teacherCode ? [{ assignedTutorCode: user.teacherCode }] : []),
      ],
      demoRoomId: { $exists: true, $ne: null },
    };

    const demoSessions = await AcademyEnquiry.find(query).sort({ demoScheduledAt: 1, createdAt: -1 });
    const defaultFrontend = "https://pegpo-frontend-production.vercel.app";
    const frontendBase = (process.env.FRONTEND_URL || defaultFrontend).replace(/\/$/, "");

    const formattedDemos = demoSessions.map((d: any) => ({
      _id: d._id,
      studentName: d.studentName,
      parentName: d.parentName,
      phone: d.phone,
      grade: d.grade,
      subject: d.demoSubject || d.subjects?.[0] || "General",
      demoRoomId: d.demoRoomId,
      demoScheduledAt: d.demoScheduledAt,
      demoStatus: d.demoStatus || "scheduled",
      teacherToken: d.teacherToken,
      studentToken: d.studentToken,
      teacherJoinUrl: `${frontendBase}/demo-room/${d.teacherToken}`,
      studentJoinUrl: `${frontendBase}/demo-room/${d.studentToken}`,
      notes: d.notes,
    }));

    res.status(200).json({ success: true, count: formattedDemos.length, demoSessions: formattedDemos });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message || "Failed to load demo sessions" });
  }
};
