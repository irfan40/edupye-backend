import { Router, Request, Response, NextFunction } from "express";
import mongoose from "mongoose";

import upload from "../config/upload";
import { authenticateStudent } from "../middlewares/auth_middleware";
import Source from "../models/source_model";

import {
  uploadSourceController,
  getStudentSourcesController,
  getSourceController,
  getSourceContentController,
  downloadSourceController,
  deleteSourceController,
  chatWithSourceController,
  generateSourceAIActionController,
  saveSourceNotesController,
} from "../controllers/source_controller";

const router = Router();

const firstParam = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
};

/**
 * The :studentId in the URL must be the authenticated student's own profile.
 * Runs BEFORE multer so an invalid or foreign id can never reach the disk path.
 */
const requireOwnStudentId = (req: Request, res: Response, next: NextFunction): void => {
  const studentId = firstParam(req.params.studentId);
  if (!studentId || !mongoose.isValidObjectId(studentId)) {
    res.status(400).json({ success: false, message: "Invalid student ID" });
    return;
  }
  if (!req.studentProfile || req.studentProfile._id.toString() !== studentId) {
    res.status(403).json({ success: false, message: "Forbidden: you can only access your own sources." });
    return;
  }
  next();
};

/**
 * The source identified by :sourceId must belong to the authenticated student.
 */
const requireOwnSource = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const sourceId = firstParam(req.params.sourceId);
    if (!sourceId || !mongoose.isValidObjectId(sourceId)) {
      res.status(400).json({ success: false, message: "Invalid source ID" });
      return;
    }
    const source = await Source.findById(sourceId).select("studentId").lean();
    if (!source) {
      res.status(404).json({ success: false, message: "Source not found" });
      return;
    }
    if (!req.studentProfile || source.studentId?.toString() !== req.studentProfile._id.toString()) {
      // 404 rather than 403 so source ids cannot be probed for existence
      res.status(404).json({ success: false, message: "Source not found" });
      return;
    }
    next();
  } catch {
    res.status(500).json({ success: false, message: "Failed to verify source access" });
  }
};

const ownSource = [authenticateStudent, requireOwnSource];
const ownStudent = [authenticateStudent, requireOwnStudentId];

router.get("/sources/:sourceId/content", ...ownSource, getSourceContentController);

router.post("/students/:studentId/sources", ...ownStudent, upload.single("file"), uploadSourceController);

router.get("/students/:studentId/sources", ...ownStudent, getStudentSourcesController);

router.get("/sources/:sourceId", ...ownSource, getSourceController);

router.get("/sources/:sourceId/file", ...ownSource, downloadSourceController);

router.delete("/sources/:sourceId", ...ownSource, deleteSourceController);

router.post("/sources/:sourceId/ai/chat", ...ownSource, chatWithSourceController);

router.post("/sources/:sourceId/ai/action", ...ownSource, generateSourceAIActionController);

router.put("/sources/:sourceId/notes", ...ownSource, saveSourceNotesController);

export default router;
