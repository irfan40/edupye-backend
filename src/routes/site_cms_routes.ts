import { Router, Request, Response } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { requireAdminOrSuperAdmin, requireModule, ADMIN_MODULES } from "../middlewares/admin_module_middleware";
import * as siteCmsCtrl from "../controllers/site_cms_controller";

const cmsUploadDir = path.resolve("uploads", "cms");
fs.mkdirSync(cmsUploadDir, { recursive: true });

const cmsStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, cmsUploadDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".png";
    cb(null, `site-cms-${Date.now()}-${Math.round(Math.random() * 1_000_000)}${ext}`);
  },
});

const cmsUpload = multer({
  storage: cmsStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
});

export const siteCmsPublicRouter = Router();
siteCmsPublicRouter.get("/", siteCmsCtrl.getPublicAll);
siteCmsPublicRouter.get("/:sectionKey", siteCmsCtrl.getPublicByKey);

export const siteCmsAdminRouter = Router();
// S-04: CMS module permission enforced on the server.
siteCmsAdminRouter.use(requireModule(ADMIN_MODULES.CMS));
siteCmsAdminRouter.get("/", requireAdminOrSuperAdmin, siteCmsCtrl.getAdminAll);
siteCmsAdminRouter.put("/:sectionKey", requireAdminOrSuperAdmin, siteCmsCtrl.updateAdminSection);
siteCmsAdminRouter.post("/:sectionKey/reset", requireAdminOrSuperAdmin, siteCmsCtrl.resetAdminSection);
siteCmsAdminRouter.post(
  "/upload-image",
  requireAdminOrSuperAdmin,
  cmsUpload.single("file"),
  (req: Request, res: Response): void => {
    if (!req.file) {
      res.status(400).json({ success: false, message: "No image file uploaded" });
      return;
    }
    const url = `/uploads/cms/${req.file.filename}`;
    res.status(200).json({ success: true, url, filename: req.file.filename });
  }
);
