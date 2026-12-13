/**
 * Revokes unpaid "waived" enrolments in PAID courses (owner decision, 2026-12-11).
 *
 * Before the D12 fix, POST /api/courses/:id/enroll gave paid courses away by recording the
 * enrolment as paymentStatus "waived". This script sets those enrolments to "pending", so
 * the learner keeps their progress but must pay (manual bank / UPI) to open paid lessons.
 *
 * An enrolment is LEFT ALONE when any of these hold:
 *   - the course is free (price 0)
 *   - it comes from a corporate training programme that assigns the course to the learner
 *     (those are legitimately "waived")
 *   - there is evidence of payment: an APPROVED manual payment, a successful ledger entry,
 *     or a completed payment plan for the same learner and course
 *
 * DRY RUN by default: prints counts only. Pass --apply to write; the IDs changed are saved
 * to a JSON file so the change can be reversed with --rollback <file>.
 * Take a database backup first. Do NOT run against production without explicit approval.
 *
 *   npm run migrate:revoke-waived                      # dry run
 *   npm run migrate:revoke-waived -- --apply           # write + rollback file
 *   npm run migrate:revoke-waived -- --rollback <file> # restore "waived"
 */
import "dotenv/config";
import fs from "fs";
import path from "path";
import mongoose from "mongoose";
import Enrollment from "../models/Enrollment";
import Course from "../models/Course";
import TrainingProgram from "../models/TrainingProgram";
import PaymentSubmission from "../models/PaymentSubmission";
import FinancialLedger from "../models/FinancialLedger";
import CoursePaymentPlan from "../models/CoursePaymentPlan";

const key = (learner: unknown, course: unknown) => `${String(learner)}:${String(course)}`;

async function findRevocable() {
  const paidCourseIds = await Course.distinct("_id", { price: { $gt: 0 } });
  const waived = await Enrollment.find({ paymentStatus: "waived", course: { $in: paidCourseIds } })
    .select("_id learner course")
    .lean();

  // Corporate programme assignments (legitimate waivers)
  const programmes = await TrainingProgram.find({}).select("courses assignedEmployees").lean();
  const corporate = new Set<string>();
  for (const p of programmes as any[]) {
    for (const emp of p.assignedEmployees || []) {
      for (const c of p.courses || []) corporate.add(key(emp, c.courseId));
    }
  }

  // Evidence of payment
  const paid = new Set<string>();
  const [approved, ledger, plans] = await Promise.all([
    PaymentSubmission.find({ purpose: "course", status: "APPROVED" }).select("learner course").lean(),
    FinancialLedger.find({ paymentStatus: "success" }).select("learner course").lean(),
    CoursePaymentPlan.find({ status: "completed" }).select("learner course").lean(),
  ]);
  for (const r of [...approved, ...ledger, ...plans] as any[]) paid.add(key(r.learner, r.course));

  const revocable = waived.filter((e) => !corporate.has(key(e.learner, e.course)) && !paid.has(key(e.learner, e.course)));
  return {
    totalWaivedInPaidCourses: waived.length,
    corporate: waived.filter((e) => corporate.has(key(e.learner, e.course))).length,
    withPaymentEvidence: waived.filter((e) => !corporate.has(key(e.learner, e.course)) && paid.has(key(e.learner, e.course))).length,
    revocable,
  };
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const rollbackIdx = process.argv.indexOf("--rollback");
  const rollbackFile = rollbackIdx > -1 ? process.argv[rollbackIdx + 1] : undefined;
  if (apply && rollbackFile) throw new Error("Use either --apply or --rollback, not both.");

  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set.");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });

  try {
    if (rollbackFile) {
      const ids: string[] = JSON.parse(fs.readFileSync(path.resolve(rollbackFile), "utf8")).enrollmentIds;
      if (!Array.isArray(ids)) throw new Error("Rollback file has no enrollmentIds.");
      const res = await Enrollment.updateMany(
        { _id: { $in: ids }, paymentStatus: "pending" },
        { $set: { paymentStatus: "waived" } }
      );
      console.log(`Restored to "waived": ${res.modifiedCount} of ${ids.length}`);
      return;
    }

    const result = await findRevocable();
    console.log(`Mode: ${apply ? "APPLY" : "DRY RUN (no changes)"}`);
    console.log(`"waived" enrolments in paid courses: ${result.totalWaivedInPaidCourses}`);
    console.log(`  kept (corporate programme):        ${result.corporate}`);
    console.log(`  kept (evidence of payment):        ${result.withPaymentEvidence}`);
    console.log(`  to revoke (-> "pending"):          ${result.revocable.length}`);

    if (!apply) {
      console.log("Re-run with --apply to write these changes (after taking a backup).");
      return;
    }
    if (result.revocable.length === 0) return;

    const ids = result.revocable.map((e) => String(e._id));
    const file = path.resolve(`revoked-waived-enrolments-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify({ createdAt: new Date().toISOString(), enrollmentIds: ids }, null, 2));
    console.log(`Rollback file written: ${file}`);

    const res = await Enrollment.updateMany(
      { _id: { $in: ids }, paymentStatus: "waived" },
      { $set: { paymentStatus: "pending" } }
    );
    console.log(`Revoked: ${res.modifiedCount}`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
