import mongoose from "mongoose";
import User from "../models/User";
import { isDevOrTest } from "./env";

const connectDB = async (): Promise<void> => {
  try {
    const mongoURI = process.env.MONGODB_URI;

    if (!mongoURI) {
      throw new Error("MONGODB_URI is not defined in the environment variables");
    }

    try {
      await mongoose.connect(mongoURI, { serverSelectionTimeoutMS: 5000 });
    } catch (primaryErr) {
      // A local fallback database is a development convenience only. In production the
      // server must stop rather than silently serve from an empty or wrong database.
      const localFallback = process.env.LOCAL_MONGODB_URI;
      if (!isDevOrTest() || !localFallback) {
        throw primaryErr;
      }
      console.warn("Primary MongoDB connection failed; using LOCAL_MONGODB_URI (development only).");
      await mongoose.connect(localFallback);
    }

    // Enforce unique indexes (including email unique index) at the database layer
    try {
      await User.init();
      await User.syncIndexes();
    } catch (indexErr) {
      console.warn("User index sync warning:", indexErr);
    }

    console.log("MongoDB connected successfully");
  } catch (error) {
    // Log the failure without echoing the connection string (it may contain credentials)
    const message = error instanceof Error ? error.message : String(error);
    console.error("MongoDB connection failed:", message);
    process.exit(1);
  }
};

export default connectDB;
