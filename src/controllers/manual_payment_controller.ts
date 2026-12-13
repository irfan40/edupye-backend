import { Request, Response } from "express";
import {
  ManualPaymentError,
  createPaymentSubmission,
  getOwnScreenshot,
  getPaymentQrImage,
  getPaymentQuote,
  getPublicPaymentConfig,
  listLearnerSubmissions,
} from "../services/manual_payment_service";

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function sendError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof ManualPaymentError) {
    res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
    return;
  }
  console.error(fallback, err instanceof Error ? err.message : err);
  res.status(500).json({ success: false, message: fallback });
}

const learnerId = (req: Request): string => String(req.user!._id);

/** GET /api/payments/manual/config */
export async function getPaymentConfigController(_req: Request, res: Response): Promise<void> {
  try {
    res.json({ success: true, data: await getPublicPaymentConfig() });
  } catch (err) {
    sendError(res, err, "Failed to load payment details");
  }
}

/** GET /api/payments/manual/qr */
export async function getPaymentQrController(_req: Request, res: Response): Promise<void> {
  try {
    const image = await getPaymentQrImage();
    if (!image) {
      res.status(404).json({ success: false, message: "QR code not configured" });
      return;
    }
    res.setHeader("Content-Type", image.mimeType);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(image.data);
  } catch (err) {
    sendError(res, err, "Failed to load QR code");
  }
}

/** GET /api/payments/manual/quote?courseId=… | ?tuitionRequestId=… */
export async function getPaymentQuoteController(req: Request, res: Response): Promise<void> {
  try {
    const quote = await getPaymentQuote(learnerId(req), {
      courseId: str(req.query.courseId),
      tuitionRequestId: str(req.query.tuitionRequestId),
    });
    res.json({ success: true, data: quote });
  } catch (err) {
    sendError(res, err, "Failed to prepare payment");
  }
}

/** POST /api/payments/manual/submissions (multipart: screenshot, utr, paymentDate, courseId | tuitionRequestId) */
export async function createSubmissionController(req: Request, res: Response): Promise<void> {
  try {
    const body = req.body || {};
    const submission = await createPaymentSubmission({
      learnerId: learnerId(req),
      courseId: str(body.courseId),
      tuitionRequestId: str(body.tuitionRequestId),
      utr: body.utr,
      paymentDate: body.paymentDate,
      file: req.file ? { buffer: req.file.buffer, size: req.file.size, originalname: req.file.originalname } : undefined,
    });
    res.status(201).json({
      success: true,
      message:
        "Your payment details have been submitted successfully. Your access will be activated once your payment is verified.",
      data: submission,
    });
  } catch (err) {
    sendError(res, err, "Failed to submit payment details");
  }
}

/** GET /api/payments/manual/submissions/mine?courseId=… | ?tuitionRequestId=… */
export async function listMySubmissionsController(req: Request, res: Response): Promise<void> {
  try {
    const data = await listLearnerSubmissions(learnerId(req), {
      courseId: str(req.query.courseId),
      tuitionRequestId: str(req.query.tuitionRequestId),
    });
    res.json({ success: true, data });
  } catch (err) {
    sendError(res, err, "Failed to load payment status");
  }
}

/** GET /api/payments/manual/submissions/:id/screenshot (owner only) */
export async function getMyScreenshotController(req: Request, res: Response): Promise<void> {
  try {
    const id = typeof req.params.id === "string" ? req.params.id : "";
    const image = await getOwnScreenshot(learnerId(req), id);
    if (!image) {
      res.status(404).json({ success: false, message: "Screenshot not found" });
      return;
    }
    res.setHeader("Content-Type", image.mimeType);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(image.data);
  } catch (err) {
    sendError(res, err, "Failed to load screenshot");
  }
}
