import { Request, Response } from "express";
import { statusForError } from "../utils/http_errors";
import { TeacherMaterialService } from "../services/teacher_material_service";
import mongoose from "mongoose";
import path from "path";
import fs from "fs";
import { verifyFileContentSignature } from "../config/assignment_upload";
import TeacherMaterial from "../models/TeacherMaterial";

/**
 * Teacher uploads new material / document / slides
 */
export const createTeacherMaterialController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const teacherProfile = req.teacherProfile;
    if (!teacherProfile) {
      res.status(401).json({
        success: false,
        message: "Teacher profile required. Please log in as a teacher.",
      });
      return;
    }

    if (!req.file) {
      res.status(400).json({
        success: false,
        message: "No file was uploaded. Please attach a document or slides.",
      });
      return;
    }

    // F-14: the file's bytes must match its extension.
    const signature = await verifyFileContentSignature(req.file.path, path.extname(req.file.originalname));
    if (!signature.valid) {
      await fs.promises.unlink(req.file.path).catch(() => undefined);
      res.status(400).json({
        success: false,
        message: `The file content does not match its type. ${signature.reason || ""}`.trim(),
      });
      return;
    }

    const {
      title,
      description,
      category,
      subject,
      classLevel,
      classSectionId,
      targetAudience,
      status,
      allowStudentDownload,
      allowAIChat,
    } = req.body;

    if (!title || !title.trim()) {
      res.status(400).json({
        success: false,
        message: "Material title is required.",
      });
      return;
    }

    const material = await TeacherMaterialService.createMaterial(
      teacherProfile,
      req.file,
      {
        title,
        description,
        category,
        subject,
        classLevel,
        classSectionId,
        targetAudience,
        status,
        allowStudentDownload:
          allowStudentDownload === "true" || allowStudentDownload === true,
        allowAIChat: allowAIChat === "true" || allowAIChat === true,
      }
    );

    res.status(201).json({
      success: true,
      message:
        material.status === "published"
          ? "Material uploaded and published to students successfully!"
          : "Material uploaded and saved as draft.",
      data: material,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to upload material";
    res.status(statusForError(error)).json({ success: false, message });
  }
};

/**
 * Get all materials for the authenticated teacher
 */
export const getTeacherMaterialsController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const teacherProfile = req.teacherProfile;
    if (!teacherProfile) {
      res.status(401).json({
        success: false,
        message: "Teacher profile required.",
      });
      return;
    }

    const { status, subject, classLevel, category, search } = req.query;

    const materials = await TeacherMaterialService.getTeacherMaterials(
      teacherProfile._id,
      {
        status: status as string,
        subject: subject as string,
        classLevel: classLevel as string,
        category: category as string,
        search: search as string,
      }
    );

    res.status(200).json({
      success: true,
      data: materials,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to retrieve materials";
    res.status(statusForError(error)).json({ success: false, message });
  }
};

/**
 * Get single material
 */
export const getTeacherMaterialByIdController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const materialId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const material = await TeacherMaterialService.getMaterialById(materialId);

    if (!material) {
      res.status(404).json({ success: false, message: "Material not found" });
      return;
    }

    res.status(200).json({ success: true, data: material });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to fetch material";
    res.status(statusForError(error)).json({ success: false, message });
  }
};

/**
 * Update material metadata & permissions
 */
export const updateTeacherMaterialController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const teacherProfile = req.teacherProfile;
    if (!teacherProfile) {
      res.status(401).json({ success: false, message: "Teacher profile required" });
      return;
    }

    const materialId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const updated = await TeacherMaterialService.updateMaterial(
      materialId,
      teacherProfile._id,
      req.body
    );

    if (!updated) {
      res.status(404).json({ success: false, message: "Material not found" });
      return;
    }

    res.status(200).json({
      success: true,
      message: "Material updated successfully",
      data: updated,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to update material";
    res.status(statusForError(error)).json({ success: false, message });
  }
};

/**
 * Toggle or explicitly set material publish status
 */
export const publishTeacherMaterialController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const teacherProfile = req.teacherProfile;
    if (!teacherProfile) {
      res.status(401).json({ success: false, message: "Teacher profile required" });
      return;
    }

    const materialId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const { status, targetAudience, classSectionId } = req.body;

    const updated = await TeacherMaterialService.setPublishStatus(
      materialId,
      teacherProfile._id,
      status,
      targetAudience,
      classSectionId
    );

    if (!updated) {
      res.status(404).json({ success: false, message: "Material not found" });
      return;
    }

    const isPublished = updated.status === "published";
    res.status(200).json({
      success: true,
      message: isPublished
        ? `"${updated.title}" has been published to students!`
        : `"${updated.title}" is now saved as draft (hidden from students).`,
      data: updated,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to change publish status";
    res.status(statusForError(error)).json({ success: false, message });
  }
};

/**
 * Delete material
 */
export const deleteTeacherMaterialController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const teacherProfile = req.teacherProfile;
    if (!teacherProfile) {
      res.status(401).json({ success: false, message: "Teacher profile required" });
      return;
    }

    const materialId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const deleted = await TeacherMaterialService.deleteMaterial(
      materialId,
      teacherProfile._id
    );

    if (!deleted) {
      res.status(404).json({ success: false, message: "Material not found" });
      return;
    }

    res.status(200).json({
      success: true,
      message: "Material deleted successfully",
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to delete material";
    res.status(statusForError(error)).json({ success: false, message });
  }
};

/**
 * Student endpoint: get all published teacher materials
 */
export const getStudentPublishedMaterialsController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const studentProfile = req.studentProfile;
    const { subject, category, classLevel, classSectionId, search } = req.query;

    const materials = await TeacherMaterialService.getPublishedMaterialsForStudents(
      {
        subject: subject as string,
        category: category as string,
        classLevel: classLevel as string,
        classSectionId: classSectionId as string,
        search: search as string,
      },
      studentProfile
    );

    res.status(200).json({
      success: true,
      data: materials,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to retrieve student materials";
    res.status(statusForError(error)).json({ success: false, message });
  }
};

/**
 * Record download count
 */
/** F-10: the owning teacher, or a student the published material is addressed to. */
const canAccessMaterial = async (req: Request, materialId: string): Promise<boolean> => {
  if (!mongoose.Types.ObjectId.isValid(materialId)) return false;
  if (req.teacherProfile) {
    const own = await TeacherMaterial.exists({ _id: materialId, teacherId: req.teacherProfile._id });
    return Boolean(own);
  }
  if (req.studentProfile) {
    return TeacherMaterialService.isVisibleToStudent(materialId, req.studentProfile);
  }
  return false;
};

export const recordMaterialDownloadController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const materialId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    if (!(await canAccessMaterial(req, materialId))) {
      res.status(404).json({ success: false, message: "Material not found" });
      return;
    }
    const updated = await TeacherMaterialService.recordDownload(materialId);
    res.status(200).json({ success: true, data: updated });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to record download";
    res.status(statusForError(error)).json({ success: false, message });
  }
};

/**
 * Student imports a published teacher document into their personal AI Source Studio
 */
export const importToStudentSourceController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    // F-10: imports always go to the signed-in student's own studio (no header/body override).
    const studentProfile = req.studentProfile;
    const targetStudentId = studentProfile?._id?.toString();

    if (!targetStudentId) {
      res.status(401).json({
        success: false,
        message: "Student profile required to import material into AI studio",
      });
      return;
    }

    const materialId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    if (!(await canAccessMaterial(req, materialId))) {
      res.status(404).json({ success: false, message: "Published material not found" });
      return;
    }
    const source = await TeacherMaterialService.importToStudentSource(
      materialId,
      targetStudentId
    );

    res.status(201).json({
      success: true,
      message: "Material imported into your AI Study Studio successfully!",
      data: source,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to import material";
    res.status(statusForError(error)).json({ success: false, message });
  }
};
