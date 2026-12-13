import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import { authenticateLearner, authenticateProvider, authenticateUser } from "../middlewares/auth_middleware";
import { getProviderFinancialsController } from "../controllers/payment_controller";
import {
  createSubmissionController,
  getMyScreenshotController,
  getPaymentConfigController,
  getPaymentQrController,
  getPaymentQuoteController,
  listMySubmissionsController,
} from "../controllers/manual_payment_controller";
import { MAX_SCREENSHOT_BYTES } from "../services/manual_payment_service";

const router = Router();

/**
 * Manual bank / UPI payments. Students submit proof of payment; verification
 * (APPROVED / REJECTED) is done by the separate admin application in the database.
 * There are deliberately no approval endpoints here.
 */
const screenshotUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_SCREENSHOT_BYTES, files: 1, fields: 10 },
});

const uploadScreenshot = (req: Request, res: Response, next: NextFunction): void => {
  screenshotUpload.single("screenshot")(req, res, (err: unknown) => {
    if (err) {
      const message =
        err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE"
          ? "The screenshot must be 5 MB or smaller."
          : "Invalid upload. Attach one screenshot image.";
      res.status(400).json({ success: false, code: "PAYMENT_VALIDATION_ERROR", message });
      return;
    }
    next();
  });
};

router.get("/manual/config", authenticateUser, getPaymentConfigController);
router.get("/manual/qr", authenticateUser, getPaymentQrController);
router.get("/manual/quote", authenticateLearner, getPaymentQuoteController);
router.post("/manual/submissions", authenticateLearner, uploadScreenshot, createSubmissionController);
router.get("/manual/submissions/mine", authenticateLearner, listMySubmissionsController);
router.get("/manual/submissions/:id/screenshot", authenticateLearner, getMyScreenshotController);

// Provider Financial Analytics (revenue, 80:20 split, settlements): historical and manual payments
router.get("/provider/financials", authenticateProvider, getProviderFinancialsController);

export default router;
