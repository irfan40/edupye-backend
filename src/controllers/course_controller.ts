import { Request, Response } from "express";
import path from "path";
import fs from "fs";
import { verifyFileContentSignature } from "../config/assignment_upload";
import { getProviderCourses, getMarketplaceCourses, getCourseById } from "../services/course_service";

/*
 * EduPye app course handlers. Creating, editing, pricing and publishing courses is done only in the
 * EduPye admin application (owner decision, 2026-12-14); see controllers/admin_courses_controller.ts.
 */

const getParam = (param: string | string[] | undefined): string => {
  if (Array.isArray(param)) return param[0] || "";
  return param || "";
};

export const getProviderCoursesController = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ success: false, message: "Authentication required" });
      return;
    }

    const result = await getProviderCourses(user._id.toString());
    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error: any) {
    res.status(400).json({
      success: false,
      message: error instanceof Error ? error.message : "Failed to fetch provider courses",
    });
  }
};

export const getMarketplaceCoursesController = async (req: Request, res: Response): Promise<void> => {
  try {
    const { search, category, level, minPrice, maxPrice, sort, page, limit } = req.query;
    const num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
    if ([num(page), num(limit), num(minPrice), num(maxPrice)].some((v) => v !== undefined && !Number.isFinite(v))) {
      res.status(400).json({ success: false, message: "page, limit, minPrice and maxPrice must be numbers." });
      return;
    }

    const result = await getMarketplaceCourses({
      search: search as string,
      category: category as string,
      level: level as string,
      minPrice: minPrice !== undefined ? Number(minPrice) : undefined,
      maxPrice: maxPrice !== undefined ? Number(maxPrice) : undefined,
      sort: sort as any,
      page: num(page),
      limit: num(limit),
    });

    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error: any) {
    res.status(400).json({
      success: false,
      message: error instanceof Error ? error.message : "Failed to fetch marketplace courses",
    });
  }
};

export const getCourseByIdController = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = getParam(req.params.id);
    const requestingUserId = req.user?._id?.toString();

    const result = await getCourseById(id, requestingUserId);
    res.status(200).json({
      success: true,
      data: result.course,
      isOwner: result.isOwner,
    });
  } catch (error: any) {
    const status = error.message?.includes("Access denied") ? 403 : 404;
    res.status(status).json({
      success: false,
      message: error instanceof Error ? error.message : "Course not found",
    });
  }
};

// ================= FILE UPLOAD CONTROLLER =================
export const uploadCourseAssetController = async (req: Request, res: Response): Promise<void> => {
  try {
    const file = req.file;
    if (!file) {
      res.status(400).json({ success: false, message: "No file uploaded" });
      return;
    }

    // F-14: the bytes must match the extension (e.g. an .exe renamed to .png is refused).
    const signature = await verifyFileContentSignature(file.path, path.extname(file.originalname));
    if (!signature.valid) {
      await fs.promises.unlink(file.path).catch(() => undefined);
      res.status(400).json({
        success: false,
        message: `The file content does not match its type. ${signature.reason || ""}`.trim(),
      });
      return;
    }

    const relativeUrl = `/uploads/courses/${req.user?._id?.toString() || "marketplace"}/${file.filename}`;
    res.status(200).json({
      success: true,
      message: "File uploaded successfully",
      data: {
        fileUrl: relativeUrl,
        fileName: file.originalname,
        fileSize: file.size,
        mimeType: file.mimetype,
      },
    });
  } catch (error: any) {
    res.status(400).json({
      success: false,
      message: error instanceof Error ? error.message : "File upload failed",
    });
  }
};