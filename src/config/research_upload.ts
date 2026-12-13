import multer from "multer";
import path from "path";
import fs from "fs";
import type { NextFunction, Request, Response } from "express";

const uploadRoot = path.resolve("uploads", "research", "documents");

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(uploadRoot, { recursive: true });
    cb(null, uploadRoot);
  },
  filename: (_req, file, cb) => {
    const extension = path.extname(file.originalname).toLowerCase();
    const cleanBase = path.basename(file.originalname, extension).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
    const uniqueName = `${Date.now()}-${cleanBase}${extension}`;
    cb(null, uniqueName);
  },
});

type ContentKind = "pdf" | "zip" | "ole" | "png" | "jpeg" | "text";

// Supported formats are unchanged; each extension is now tied to the content it must contain.
const EXTENSION_KIND: Record<string, ContentKind> = {
  ".pdf": "pdf",
  ".docx": "zip",
  ".xlsx": "zip",
  ".pptx": "zip",
  ".zip": "zip",
  ".doc": "ole",
  ".xls": "ole",
  ".ppt": "ole",
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".txt": "text",
  ".csv": "text",
  ".tsv": "text",
  ".json": "text",
  ".md": "text",
};

const UNSUPPORTED_MESSAGE =
  "Unsupported research file type. Supported formats: PDF, DOC/DOCX, XLS/XLSX, PPT/PPTX, TXT, CSV, TSV, JSON, MD, PNG, JPG, ZIP.";

const fileFilter: multer.Options["fileFilter"] = (_req, file, cb) => {
  const extension = path.extname(file.originalname).toLowerCase();
  if (EXTENSION_KIND[extension]) {
    cb(null, true);
  } else {
    const error = new Error(UNSUPPORTED_MESSAGE) as Error & { statusCode?: number };
    error.statusCode = 400;
    cb(error);
  }
};

const startsWith = (buffer: Buffer, signature: number[]) =>
  buffer.length >= signature.length && signature.every((byte, index) => buffer[index] === byte);

export const contentMatchesKind = (head: Buffer, kind: ContentKind): boolean => {
  switch (kind) {
    case "pdf":
      return startsWith(head, [0x25, 0x50, 0x44, 0x46]); // %PDF
    case "zip":
      return startsWith(head, [0x50, 0x4b, 0x03, 0x04]); // PK\x03\x04
    case "ole":
      return startsWith(head, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    case "png":
      return startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "jpeg":
      return startsWith(head, [0xff, 0xd8, 0xff]);
    case "text":
      // Plain-text formats must not contain NUL bytes (binary content renamed to .txt/.csv etc.).
      return !head.includes(0x00);
    default:
      return false;
  }
};

const readHead = async (filePath: string, length: number): Promise<Buffer> => {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
};

/**
 * Runs after multer: checks the stored file's leading bytes match its extension.
 * Mismatching files are deleted and the request is rejected with 400.
 */
export const verifyResearchUploadContent = async (req: Request, res: Response, next: NextFunction) => {
  const file = req.file;
  if (!file?.path) return next();

  const kind = EXTENSION_KIND[path.extname(file.originalname).toLowerCase()];
  try {
    const head = await readHead(file.path, kind === "text" ? 8192 : 16);
    if (head.length > 0 && kind && contentMatchesKind(head, kind)) return next();
  } catch (error) {
    console.error("Research upload content check failed:", error);
  }

  await fs.promises.unlink(file.path).catch(() => undefined);
  return res.status(400).json({
    success: false,
    message: "The uploaded file's content does not match its file type. Please upload a valid document.",
  });
};

export const researchUpload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 100 * 1024 * 1024, // 100MB for large academic datasets, dissertations, and slide decks
  },
});

export default researchUpload;
