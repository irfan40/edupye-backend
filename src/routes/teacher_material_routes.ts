import { Router } from "express";
import teacherMaterialUpload from "../config/teacher_material_upload";
import {
  authenticateTeacher,
  authenticateStudentOrTeacher,
  optionalAuthenticateStudent,
} from "../middlewares/auth_middleware";
import {
  createTeacherMaterialController,
  getTeacherMaterialsController,
  getTeacherMaterialByIdController,
  updateTeacherMaterialController,
  publishTeacherMaterialController,
  deleteTeacherMaterialController,
  getStudentPublishedMaterialsController,
  recordMaterialDownloadController,
  importToStudentSourceController,
} from "../controllers/teacher_material_controller";

const router = Router();

// Public / Student access to published materials
router.get("/published", optionalAuthenticateStudent, getStudentPublishedMaterialsController);
// F-10: downloads and imports need a signed-in student (in the audience) or the owning teacher.
router.post("/:id/download", authenticateStudentOrTeacher, recordMaterialDownloadController);
router.post("/:id/import-to-sources", authenticateStudentOrTeacher, importToStudentSourceController);

// Teacher-managed materials
router.post(
  "/",
  authenticateTeacher,
  teacherMaterialUpload.single("file"),
  createTeacherMaterialController
);

router.get("/", authenticateTeacher, getTeacherMaterialsController);
router.get("/:id", authenticateTeacher, getTeacherMaterialByIdController);
router.put("/:id", authenticateTeacher, updateTeacherMaterialController);
router.patch("/:id/publish", authenticateTeacher, publishTeacherMaterialController);
router.delete("/:id", authenticateTeacher, deleteTeacherMaterialController);

export default router;
