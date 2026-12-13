/**
 * One-off command to load the bank / UPI details and QR image shown on the manual
 * payment page. Nothing is hardcoded: every value comes from the command line.
 *
 * Usage (the database comes from MONGODB_URI in .env):
 *   npm run payment-settings:set -- \
 *     --holder "Account holder name" --bank "Bank name" --account 1234567890 \
 *     --ifsc ABCD0123456 --upi name@bank --qr ./qr.png \
 *     [--instructions "Extra instructions"] [--activate | --deactivate] [--show]
 *
 * Fields left out keep their current values. Payments open to students only when the
 * settings are complete and active (--activate).
 */
import "dotenv/config";
import fs from "fs";
import path from "path";
import { parseArgs } from "util";
import mongoose from "mongoose";
import PaymentSettings from "../models/PaymentSettings";
import { MAX_QR_BYTES, detectImageType } from "../services/manual_payment_service";

const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const UPI_PATTERN = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/;
const ACCOUNT_PATTERN = /^[0-9]{6,20}$/;

const mask = (value?: string) => (value ? `${"*".repeat(Math.max(0, value.length - 4))}${value.slice(-4)}` : "(not set)");

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  if (["PAYMENT_ACCOUNT_HOLDER", "PAYMENT_BANK_NAME", "PAYMENT_ACCOUNT_NUMBER", "PAYMENT_IFSC", "PAYMENT_UPI_ID"].some((k) => (process.env[k] || "").trim())) {
    console.warn(
      "Note: PAYMENT_* environment settings are present. The app uses those (and the bundled QR file); " +
        "database settings written here apply only when the environment settings are removed."
    );
  }
  const { values } = parseArgs({
    options: {
      holder: { type: "string" },
      bank: { type: "string" },
      account: { type: "string" },
      ifsc: { type: "string" },
      upi: { type: "string" },
      instructions: { type: "string" },
      qr: { type: "string" },
      activate: { type: "boolean", default: false },
      deactivate: { type: "boolean", default: false },
      show: { type: "boolean", default: false },
    },
    strict: true,
  });

  if (values.activate && values.deactivate) fail("Use either --activate or --deactivate, not both.");

  const update: Record<string, unknown> = {};
  if (values.holder !== undefined) {
    const v = values.holder.trim();
    if (v.length < 2 || v.length > 120) fail("--holder must be 2–120 characters.");
    update.accountHolderName = v;
  }
  if (values.bank !== undefined) {
    const v = values.bank.trim();
    if (v.length < 2 || v.length > 120) fail("--bank must be 2–120 characters.");
    update.bankName = v;
  }
  if (values.account !== undefined) {
    const v = values.account.replace(/\s/g, "");
    if (!ACCOUNT_PATTERN.test(v)) fail("--account must be 6–20 digits.");
    update.accountNumber = v;
  }
  if (values.ifsc !== undefined) {
    const v = values.ifsc.trim().toUpperCase();
    if (!IFSC_PATTERN.test(v)) fail("--ifsc must look like ABCD0123456.");
    update.ifsc = v;
  }
  if (values.upi !== undefined) {
    const v = values.upi.trim();
    if (!UPI_PATTERN.test(v)) fail("--upi must look like name@bank.");
    update.upiId = v;
  }
  if (values.instructions !== undefined) {
    const v = values.instructions.trim();
    if (v.length > 2000) fail("--instructions must be at most 2000 characters.");
    update.instructions = v;
  }
  if (values.qr !== undefined) {
    const file = path.resolve(values.qr);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) fail(`QR file not found: ${file}`);
    const data = fs.readFileSync(file);
    if (data.length > MAX_QR_BYTES) fail("The QR image must be 1 MB or smaller.");
    const mimeType = detectImageType(data);
    if (!mimeType) fail("The QR image must be a PNG, JPEG or WEBP file.");
    update.qrImage = { data, mimeType, size: data.length };
  }
  if (values.activate) update.isActive = true;
  if (values.deactivate) update.isActive = false;

  const uri = process.env.MONGODB_URI;
  if (!uri) fail("MONGODB_URI is not set.");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });

  try {
    if (Object.keys(update).length > 0) {
      const current = await PaymentSettings.findOne({ key: "default" }).select("-qrImage.data").lean();
      const merged = { ...current, ...update } as Record<string, any>;
      if (merged.isActive) {
        const missing = ["accountHolderName", "bankName", "accountNumber", "ifsc", "upiId"].filter((k) => !merged[k]);
        if (missing.length) fail(`Cannot activate: missing ${missing.join(", ")}.`);
      }
      await PaymentSettings.updateOne({ key: "default" }, { $set: update, $setOnInsert: { key: "default" } }, { upsert: true });
      console.log("Payment settings updated.");
    } else if (!values.show) {
      fail("Nothing to update. Pass one or more fields, or --show.");
    }

    const s = await PaymentSettings.findOne({ key: "default" }).select("-qrImage.data").lean();
    console.log({
      isActive: s?.isActive ?? false,
      accountHolderName: s?.accountHolderName || "(not set)",
      bankName: s?.bankName || "(not set)",
      accountNumber: mask(s?.accountNumber),
      ifsc: s?.ifsc || "(not set)",
      upiId: s?.upiId || "(not set)",
      instructions: s?.instructions ? `${s.instructions.length} characters` : "(none)",
      qrImage: s?.qrImage?.size ? `${s.qrImage.mimeType}, ${s.qrImage.size} bytes` : "(not set)",
    });
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error("Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
