/**
 * D5 re-approval migration: every existing institution / company and every course
 * provider must be re-approved by the EduPye admin application.
 *
 *   - Institutions with status "active"            -> "pending"
 *   - Users who are course providers (role/userType "provider", or own a PUBLISHED PAID
 *     course) with providerApprovalStatus none/unset -> "pending"
 *
 * DRY RUN by default: prints counts only. Pass --apply to write.
 * Take a database backup first. Do NOT run against production without explicit approval.
 *
 *   npm run migrate:reapproval            # dry run
 *   npm run migrate:reapproval -- --apply # write changes
 *
 * Published paid courses stay visible; providers simply cannot publish new paid courses
 * (or raise prices) until approved. Institutions cannot invite members or create
 * departments / programmes until approved.
 */
import "dotenv/config";
import mongoose from "mongoose";
import Institution from "../models/Institution";
import User from "../models/User";
import Course from "../models/Course";

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set.");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });

  try {
    const institutionFilter: Record<string, unknown> = { status: "active" };
    const paidProviderIds = await Course.distinct("provider", { status: "published", price: { $gt: 0 } });
    const providerFilter: Record<string, unknown> = {
      providerApprovalStatus: { $in: [null, "none"] },
      $or: [
        { userType: "provider" },
        { roles: "provider" },
        { activeRole: "provider" },
        { _id: { $in: paidProviderIds } },
      ],
    };

    const [institutionCount, providerCount] = await Promise.all([
      Institution.countDocuments(institutionFilter),
      User.countDocuments(providerFilter),
    ]);

    console.log(`Mode: ${apply ? "APPLY" : "DRY RUN (no changes)"}`);
    console.log(`Institutions to set pending: ${institutionCount}`);
    console.log(`Providers to set pending:    ${providerCount}`);

    if (!apply) {
      console.log("Re-run with --apply to write these changes (after taking a backup).");
      return;
    }

    const [inst, prov] = await Promise.all([
      Institution.updateMany(institutionFilter, { $set: { status: "pending" } }),
      User.updateMany(providerFilter, { $set: { providerApprovalStatus: "pending" } }),
    ]);
    console.log(`Updated institutions: ${inst.modifiedCount}`);
    console.log(`Updated providers:    ${prov.modifiedCount}`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
