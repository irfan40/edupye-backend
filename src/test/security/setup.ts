/**
 * Shared harness for security regression tests.
 * Runs the real Express app against an isolated in-memory MongoDB.
 * Never connects to MONGODB_URI from .env, and never touches real data.
 */
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { MongoMemoryServer } from "mongodb-memory-server";
import type { Express } from "express";

export const TEST_JWT_SECRET = "test-only-jwt-secret-0123456789abcdefghijklmnop"; // credential-scan: allow (test placeholder)

let mongo: MongoMemoryServer | null = null;

export async function startTestEnvironment(): Promise<Express> {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  process.env.EDUPYE_SSO_SECRET = "test-only-sso-secret-abcdefghijklmnopqrstuvwxyz0123"; // credential-scan: allow (test placeholder)
  process.env.FRONTEND_URL = "https://app.example.test";
  delete process.env.ALLOWED_CORS_ORIGINS;
  // Isolate tests from the real payment details in .env (dotenv never overrides keys that exist).
  for (const key of ["PAYMENT_ACCOUNT_HOLDER", "PAYMENT_BANK_NAME", "PAYMENT_ACCOUNT_NUMBER", "PAYMENT_IFSC", "PAYMENT_UPI_ID", "PAYMENT_INSTRUCTIONS", "PAYMENT_QR_IMAGE_PATH"]) {
    process.env[key] = "";
  }

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await mongoose.connect(mongo.getUri());

  const { app } = await import("../../server.js");
  return app;
}

export async function stopTestEnvironment(): Promise<void> {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
  mongo = null;
}

export async function clearDatabase(): Promise<void> {
  const collections = await mongoose.connection.db!.collections();
  await Promise.all(collections.map((c) => c.deleteMany({})));
}

let counter = 0;
export const uniqueEmail = (prefix: string): string => `${prefix}.${Date.now()}.${++counter}@example.test`;

/** Signs a token with an arbitrary secret, to prove foreign-secret tokens are rejected. */
export const signWithSecret = (payload: object, secret: string): string =>
  jwt.sign(payload, secret, { algorithm: "HS256", expiresIn: "1h" });
