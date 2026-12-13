import { Request, Response } from "express";
import mongoose from "mongoose";
import {
  createResearcherProfile,
  getResearcherById,
  getResearcherByUserId,
  updateResearcherProfile,
  updateResearcherStep,
  completeResearcherOnboarding,
} from "../services/researcher_service";

/**
 * All researcher profile endpoints are mounted behind authenticateUser.
 * Identity comes ONLY from the verified session (req.user). Client-supplied
 * user IDs, profile IDs and emails (headers, query or body) are never trusted.
 */

const getAuthUserId = (req: Request): string | null =>
  req.user?._id ? req.user._id.toString() : null;

/** Returns the caller's researcher profile, creating an empty one if needed. */
const getOrCreateOwnProfile = async (userId: string) => {
  const existing = await getResearcherByUserId(userId);
  if (existing) return existing;
  return createResearcherProfile({ userId });
};

const unauthenticated = (res: Response): void => {
  res.status(401).json({ success: false, message: "Authentication required." });
};

export const createResearcherController = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    if (!userId) return unauthenticated(res);

    const body = { ...(req.body || {}) };
    delete body.userId;
    delete body.email;

    const profile = await createResearcherProfile({ ...body, userId });
    res.status(201).json({
      success: true,
      message: "Researcher profile created successfully",
      data: profile,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to create researcher profile";
    const statusCode = message.includes("already exists") ? 409 : 400;
    res.status(statusCode).json({ success: false, message });
  }
};

/** GET /:id: only the caller's own profile. */
export const getResearcherController = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    if (!userId) return unauthenticated(res);

    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json({ success: false, message: "Invalid researcher profile ID" });
      return;
    }

    const own = await getResearcherByUserId(userId);
    if (!own || own._id.toString() !== id) {
      res.status(404).json({ success: false, message: "Researcher profile not found" });
      return;
    }

    const profile = await getResearcherById(id);
    res.status(200).json({ success: true, data: profile });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to fetch researcher profile";
    const statusCode = message === "Researcher profile not found" ? 404 : 500;
    res.status(statusCode).json({ success: false, message });
  }
};

/** GET /by-email/:email: only resolves the caller's own email (prevents enumeration). */
export const getResearcherByEmailController = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    if (!userId) return unauthenticated(res);

    const email = Array.isArray(req.params.email) ? req.params.email[0] : req.params.email;
    if (!email) {
      res.status(400).json({ success: false, message: "Email parameter is required" });
      return;
    }
    if (email.trim().toLowerCase() !== (req.user?.email || "").toLowerCase()) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    const profile = await getResearcherByUserId(userId);
    if (!profile) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }
    res.status(200).json({ success: true, data: profile });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to fetch researcher profile";
    res.status(500).json({ success: false, message });
  }
};

export const getResearcherMeController = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    if (!userId) return unauthenticated(res);

    const profile = await getOrCreateOwnProfile(userId);
    res.status(200).json({ success: true, data: profile });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to fetch researcher profile";
    res.status(500).json({ success: false, message });
  }
};

/** PUT /:id: only the caller's own profile. */
export const updateResearcherController = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    if (!userId) return unauthenticated(res);

    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json({ success: false, message: "Invalid researcher profile ID" });
      return;
    }

    const own = await getResearcherByUserId(userId);
    if (!own || own._id.toString() !== id) {
      res.status(404).json({ success: false, message: "Researcher profile not found" });
      return;
    }

    const body = { ...(req.body || {}) };
    delete body.userId;

    const updated = await updateResearcherProfile(id, body);
    res.status(200).json({
      success: true,
      message: "Researcher profile updated successfully",
      data: updated,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to update researcher profile";
    const statusCode = message === "Researcher profile not found" ? 404 : 400;
    res.status(statusCode).json({ success: false, message });
  }
};

export const updateResearcherStepController = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    if (!userId) return unauthenticated(res);

    const own = await getOrCreateOwnProfile(userId);
    const step = Number(req.body?.step) || 1;
    const stepData = req.body?.data || req.body || {};

    const updated = await updateResearcherStep({ profileId: own._id.toString() }, step, stepData);

    res.status(200).json({
      success: true,
      message: `Step ${step} progress saved successfully`,
      data: updated,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to save step progress";
    res.status(400).json({ success: false, message });
  }
};

export const completeResearcherOnboardingController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    if (!userId) return unauthenticated(res);

    const own = await getOrCreateOwnProfile(userId);
    const updated = await completeResearcherOnboarding({ profileId: own._id.toString() });

    res.status(200).json({
      success: true,
      message: "Researcher onboarding completed successfully",
      data: updated,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to complete onboarding";
    res.status(400).json({ success: false, message });
  }
};
