import { Request, Response } from "express";
import { changeOwnPassword } from "../services/auth_service";
import { recordAudit } from "../services/audit_service";
import mongoose from "mongoose";
import {
  createTeacherProfile,
  getTeacherById,
  getTeacherByEmail,
  getTeacherByUserId,
  updateTeacherProfile,
  UpdateTeacherData,
  updateTeacherPassword,
} from "../services/teacher_service";

export const createTeacherController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const profile = await createTeacherProfile(req.body);
    res.status(201).json({
      success: true,
      message: "Teacher profile created successfully",
      data: profile,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to create teacher profile";

    const statusCode = message.includes("already exists") ? 409 : 400;
    res.status(statusCode).json({
      success: false,
      message,
    });
  }
};

export const getTeacherController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;

    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json({
        success: false,
        message: "Invalid teacher profile ID",
      });
      return;
    }

    const profile = await getTeacherById(id);
    const callerRole = (req.user?.activeRole || req.user?.userType || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super_admin";
    const ownsProfile =
      (req.teacherProfile && req.teacherProfile._id.toString() === id) ||
      (req.user && (profile as any)?.userId?.toString() === req.user._id.toString());

    if (!isAdmin && !ownsProfile) {
      res.status(403).json({
        success: false,
        message: "Forbidden: You cannot access another teacher's profile.",
      });
      return;
    }

    res.status(200).json({
      success: true,
      data: profile,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to fetch teacher profile";

    const statusCode = message === "Teacher profile not found" ? 404 : 500;
    res.status(statusCode).json({
      success: false,
      message,
    });
  }
};

export const getTeacherByEmailController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const email = Array.isArray(req.params.email)
      ? req.params.email[0]
      : req.params.email;

    if (!email) {
      res.status(400).json({
        success: false,
        message: "Email parameter is required",
      });
      return;
    }


    // S-23: lookups by email return only the caller's own record (no enumeration of other users)
    if (String(email).trim().toLowerCase() !== String(req.user?.email || "").trim().toLowerCase()) {
      res.status(403).json({
        success: false,
        message: "Forbidden: You can only look up your own profile.",
      });
      return;
    }
    const profile = await getTeacherByEmail(email);
    res.status(200).json({
      success: true,
      data: profile,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to fetch teacher profile";

    const statusCode = message === "Teacher profile not found" || message === "User not found" ? 404 : 500;
    res.status(statusCode).json({
      success: false,
      message,
    });
  }
};

export const updateTeacherController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;

    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json({
        success: false,
        message: "Invalid teacher profile ID",
      });
      return;
    }

    const callerRole = (req.user?.activeRole || req.user?.userType || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super_admin";
    if (!isAdmin && req.teacherProfile?._id.toString() !== id) {
      res.status(403).json({
        success: false,
        message: "Forbidden: You cannot update another teacher's profile.",
      });
      return;
    }

    const profile = await updateTeacherProfile(id, req.body as UpdateTeacherData);
    res.status(200).json({
      success: true,
      message: "Teacher profile updated successfully",
      data: profile,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to update teacher profile";

    const statusCode = message === "Teacher profile not found" ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      message,
    });
  }
};

export const getTeacherMeController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userId = req.user?._id?.toString();

    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      res.status(401).json({
        success: false,
        message: "Valid authentication token required",
      });
      return;
    }

    const profile = await getTeacherByUserId(userId);
    res.status(200).json({
      success: true,
      data: profile,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to fetch teacher profile";

    res.status(404).json({
      success: false,
      message,
    });
  }
};

export const updateTeacherPasswordController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;

    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json({
        success: false,
        message: "Invalid teacher profile ID",
      });
      return;
    }

    const callerRole = (req.user?.activeRole || req.user?.userType || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super_admin";
    if (!isAdmin && req.teacherProfile?._id.toString() !== id) {
      res.status(403).json({
        success: false,
        message: "Forbidden: You cannot change another teacher's password.",
      });
      return;
    }

    const { password } = req.body;
    if (!password || typeof password !== "string" || !password.trim()) {
      res.status(400).json({
        success: false,
        message: "Password is required",
      });
      return;
    }

    // A teacher changing their own password must confirm the current one (same rule as
    // POST /api/auth/change-password). Admins resetting someone else's password do not.
    const isOwnProfile = req.teacherProfile?._id.toString() === id;
    const { token } = isOwnProfile
      ? await changeOwnPassword(String(req.user!._id), req.body?.currentPassword, password)
      : await updateTeacherPassword(id, password);
    void recordAudit({
      action: isOwnProfile ? "auth.password_changed" : "admin.teacher_password_reset",
      target: { type: "TeacherProfile", id },
      details: { via: "teacher_profile" },
      req,
    });
    res.status(200).json({
      success: true,
      message: "Password updated. You have been signed out on other devices.",
      token,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to update password";

    res.status(400).json({
      success: false,
      message,
    });
  }
};

