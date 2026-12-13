/**
 * Drops the invalid compound index { verificationStatus, isActive, subjects, classesTaught } on
 * tuitionproviderprofiles and creates its two replacements. MongoDB cannot index two array fields
 * in one compound index, so while the old index exists every tuition-provider sign-up and every
 * profile save with both subjects and classes fails with "cannot index parallel arrays".
 *
 * Only that one index is dropped; no documents are read, changed or deleted.
 * DRY RUN by default. Take a database backup first. Do NOT run against production without
 * explicit approval.
 *
 *   npm run migrate:fix-tuition-index             # dry run
 *   npm run migrate:fix-tuition-index -- --apply  # drop old index + create the new ones
 */
import "dotenv/config";
import mongoose from "mongoose";
import TuitionProviderProfile, { LEGACY_PARALLEL_ARRAY_INDEX } from "../models/TuitionProviderProfile";

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set.");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000, autoIndex: false });

  try {
    const collection = TuitionProviderProfile.collection;
    const indexes = await collection.indexes().catch(() => [] as any[]);
    const hasLegacy = indexes.some((i: any) => i.name === LEGACY_PARALLEL_ARRAY_INDEX);
    console.log(`Mode: ${apply ? "APPLY" : "DRY RUN (no changes)"}`);
    console.log(`Legacy index ${LEGACY_PARALLEL_ARRAY_INDEX}: ${hasLegacy ? "present -> will be dropped" : "not present"}`);
    if (!apply) {
      console.log("Re-run with --apply to drop it and create the replacement indexes.");
      return;
    }
    if (hasLegacy) {
      await collection.dropIndex(LEGACY_PARALLEL_ARRAY_INDEX);
      console.log("Dropped legacy index.");
    }
    await TuitionProviderProfile.createIndexes();
    console.log("Schema indexes ensured.");
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
