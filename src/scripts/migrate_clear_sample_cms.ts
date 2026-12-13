/**
 * Removes the old built-in sample content (fake testimonials, products, phone numbers,
 * statistics…) from CMS sections that were auto-seeded and never edited by an admin.
 *
 * Sections an admin has saved are NOT changed; they are listed so the admin can review
 * them in the admin panel.
 *
 * DRY RUN by default: prints what would change. Pass --apply to write; the previous data
 * of every reset section is saved to a JSON backup file first.
 * Take a database backup first. Do NOT run against production without explicit approval.
 *
 *   npm run migrate:clear-sample-cms             # dry run
 *   npm run migrate:clear-sample-cms -- --apply  # write + backup file
 */
import "dotenv/config";
import fs from "fs";
import path from "path";
import mongoose from "mongoose";
import WebsiteSection from "../models/WebsiteSection";
import { findSampleCmsSections, resetSampleCmsSections } from "../services/sample_cms_cleanup";

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set.");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });

  try {
    const report = await findSampleCmsSections();
    console.log(`Mode: ${apply ? "APPLY" : "DRY RUN (no changes)"}`);
    console.log(`Auto-seeded sections still holding sample content: ${report.toReset.length}`);
    for (const key of report.toReset) console.log(`  reset -> ${key}`);
    if (report.adminEditedWithSamples.length > 0) {
      console.log("Admin-edited sections that still contain sample content (left unchanged, review in admin panel):");
      for (const key of report.adminEditedWithSamples) console.log(`  review -> ${key}`);
    }

    if (!apply) {
      console.log("Re-run with --apply to write these changes (after taking a backup).");
      return;
    }
    if (report.toReset.length === 0) return;

    const previous = await WebsiteSection.find({ sectionKey: { $in: report.toReset } }).lean();
    const file = path.resolve(`cms-sample-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify({ createdAt: new Date().toISOString(), sections: previous }, null, 2));
    console.log(`Backup of previous section data written: ${file}`);

    const changed = await resetSampleCmsSections(report.toReset);
    console.log(`Sections reset: ${changed}`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
