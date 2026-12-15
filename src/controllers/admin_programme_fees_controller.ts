/**
 * D-4: "fee not recorded" list and fee waivers for Academy programmes. Admin and Super Admin only (routes).
 * Enrolment itself is never blocked by fees; see services/programme_fee_service.ts.
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import TuitionProgram from "../models/TuitionProgram";
import AcademyFeeStructure from "../models/AcademyFeeStructure";
import { listFeesNotRecorded } from "../services/programme_fee_service";
import { recordAudit } from "../services/audit_service";

const MAX_REASON = 1000;

const actorOf = (req: Request) => {
  const u = req.user as any;
  return { userId: u?._id, email: u?.email, kind: "admin" as const };
};

// GET /api/admin/academy/fees/not-recorded
export const getFeesNotRecorded = async (_req: Request, res: Response): Promise<void> => {
  try {
    const items = await listFeesNotRecorded();
    res.status(200).json({ success: true, count: items.length, items });
  } catch (err: any) {
    console.error("Fee-not-recorded list failed:", err?.message);
    res.status(500).json({ success: false, message: "Could not load students without a recorded fee." });
  }
};

// POST /api/admin/tuition/programs/:id/fee-waivers   { studentId, reason }
export const waiveProgrammeFee = async (req: Request, res: Response): Promise<void> => {
  try {
    const programId = String(req.params.id);
    const studentId = String(req.body?.studentId || "");
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!mongoose.Types.ObjectId.isValid(programId) || !mongoose.Types.ObjectId.isValid(studentId)) {
      res.status(400).json({ success: false, message: "A valid programme and student are required." });
      return;
    }
    if (reason.length < 3 || reason.length > MAX_REASON) {
      res.status(400).json({ success: false, message: "Give a reason for waiving the fee (3–1000 characters)." });
      return;
    }
    const program = await TuitionProgram.findById(programId).select("title enrolledStudentIds feeWaivers").lean();
    if (!program) {
      res.status(404).json({ success: false, message: "Programme not found." });
      return;
    }
    if (!(program as any).enrolledStudentIds.some((s: any) => String(s) === studentId)) {
      res.status(400).json({ success: false, message: "This student is not enrolled in the programme." });
      return;
    }
    if (!(await AcademyFeeStructure.exists({ programId: program._id, amount: { $gt: 0 } }))) {
      res.status(400).json({ success: false, message: "This programme has no fee, so there is nothing to waive." });
      return;
    }

    const actor = actorOf(req);
    // Conditional push: two admins waiving at once leave one waiver, never two.
    const updated = await TuitionProgram.updateOne(
      { _id: program._id, "feeWaivers.studentId": { $ne: new mongoose.Types.ObjectId(studentId) } },
      {
        $push: {
          feeWaivers: {
            studentId: new mongoose.Types.ObjectId(studentId),
            reason,
            waivedBy: actor.userId,
            waivedByEmail: actor.email,
            waivedAt: new Date(),
          },
        },
      }
    );
    if (updated.modifiedCount === 0) {
      res.status(409).json({ success: false, code: "ALREADY_WAIVED", message: "The fee is already waived for this student." });
      return;
    }
    void recordAudit({
      action: "admin.tuition_fee_waived",
      actor,
      target: { type: "TuitionProgram", id: programId },
      details: { title: (program as any).title, studentId, reason },
    });
    res.status(200).json({ success: true, message: "Fee waived. The reason was recorded in the audit log." });
  } catch (err: any) {
    console.error("Fee waiver failed:", err?.message);
    res.status(500).json({ success: false, message: "Could not waive the fee." });
  }
};

// DELETE /api/admin/tuition/programs/:id/fee-waivers/:studentId
export const removeProgrammeFeeWaiver = async (req: Request, res: Response): Promise<void> => {
  try {
    const programId = String(req.params.id);
    const studentId = String(req.params.studentId);
    if (!mongoose.Types.ObjectId.isValid(programId) || !mongoose.Types.ObjectId.isValid(studentId)) {
      res.status(400).json({ success: false, message: "A valid programme and student are required." });
      return;
    }
    const updated = await TuitionProgram.updateOne(
      { _id: programId },
      { $pull: { feeWaivers: { studentId: new mongoose.Types.ObjectId(studentId) } } }
    );
    if (updated.matchedCount === 0) {
      res.status(404).json({ success: false, message: "Programme not found." });
      return;
    }
    if (updated.modifiedCount === 0) {
      res.status(404).json({ success: false, message: "No fee waiver exists for this student." });
      return;
    }
    void recordAudit({
      action: "admin.tuition_fee_waiver_removed",
      actor: actorOf(req),
      target: { type: "TuitionProgram", id: programId },
      details: { studentId },
    });
    res.status(200).json({ success: true, message: "Waiver removed. The student is listed under Fee not recorded again until a fee is collected." });
  } catch (err: any) {
    console.error("Removing fee waiver failed:", err?.message);
    res.status(500).json({ success: false, message: "Could not remove the waiver." });
  }
};

export default { getFeesNotRecorded, waiveProgrammeFee, removeProgrammeFeeWaiver };
