import mongoose, { Schema, Document } from "mongoose";

/**
 * Bank / UPI details shown on the manual payment page. A single document (key: "default").
 * Written by `npm run payment-settings:set` (or the admin application); never hardcoded.
 */
export interface IPaymentQrImage {
  data: Buffer;
  mimeType: string;
  size: number;
}

export interface IPaymentSettings extends Document {
  key: string;
  isActive: boolean;
  accountHolderName: string;
  bankName: string;
  accountNumber: string;
  ifsc: string;
  upiId: string;
  instructions?: string;
  qrImage?: IPaymentQrImage;
  updatedAt: Date;
  createdAt: Date;
}

const paymentSettingsSchema = new Schema<IPaymentSettings>(
  {
    key: { type: String, required: true, unique: true, default: "default" },
    isActive: { type: Boolean, default: false },
    accountHolderName: { type: String, trim: true, default: "" },
    bankName: { type: String, trim: true, default: "" },
    accountNumber: { type: String, trim: true, default: "" },
    ifsc: { type: String, trim: true, uppercase: true, default: "" },
    upiId: { type: String, trim: true, default: "" },
    instructions: { type: String, trim: true, maxlength: 2000 },
    qrImage: {
      type: new Schema<IPaymentQrImage>(
        {
          data: { type: Buffer, required: true },
          mimeType: { type: String, required: true, enum: ["image/png", "image/jpeg", "image/webp"] },
          size: { type: Number, required: true },
        },
        { _id: false }
      ),
      required: false,
    },
  },
  { timestamps: true }
);

const PaymentSettings = mongoose.model<IPaymentSettings>("PaymentSettings", paymentSettingsSchema);
export default PaymentSettings;
