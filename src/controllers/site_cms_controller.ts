import { Request, Response } from "express";
import WebsiteSection from "../models/WebsiteSection";
import { SITE_CONTENT_DEFAULTS } from "../config/site_content_defaults";

/**
 * Ensures all default section keys exist in MongoDB so Admin never sees empty forms.
 */
async function ensureDefaultsSeeded(): Promise<void> {
  const keys = Object.keys(SITE_CONTENT_DEFAULTS);
  const existing = await WebsiteSection.find({ sectionKey: { $in: keys } })
    .select("sectionKey")
    .lean();
  const existingSet = new Set(existing.map((e) => e.sectionKey));

  const missing = keys.filter((k) => !existingSet.has(k));
  if (missing.length > 0) {
    await WebsiteSection.insertMany(
      missing.map((k) => ({
        sectionKey: SITE_CONTENT_DEFAULTS[k].sectionKey,
        label: SITE_CONTENT_DEFAULTS[k].label,
        data: SITE_CONTENT_DEFAULTS[k].data,
        isPublished: true,
        updatedBy: "system_seed",
      })),
      { ordered: false }
    ).catch(() => {
      // Ignore duplicate key races on concurrent startup requests
    });
  }
}

/**
 * GET /api/cms/public
 * Returns a map of all published sections keyed by sectionKey.
 */
export async function getPublicAll(_req: Request, res: Response): Promise<void> {
  try {
    await ensureDefaultsSeeded();
    const docs = await WebsiteSection.find({ isPublished: true }).lean();
    const content: Record<string, any> = {};
    for (const doc of docs) {
      content[doc.sectionKey] = doc.data;
    }
    res.json({ success: true, content });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to load site content" });
  }
}

/**
 * GET /api/cms/public/:sectionKey
 * Returns a single published section by sectionKey.
 */
export async function getPublicByKey(req: Request, res: Response): Promise<void> {
  try {
    await ensureDefaultsSeeded();
    const sectionKey = String(req.params.sectionKey || "").trim();
    const doc = await WebsiteSection.findOne({ sectionKey, isPublished: true }).lean();
    if (!doc) {
      const def = SITE_CONTENT_DEFAULTS[sectionKey];
      if (!def) {
        res.status(404).json({ success: false, message: "Content section not found" });
        return;
      }
      res.json({ success: true, sectionKey, label: def.label, data: def.data });
      return;
    }
    res.json({
      success: true,
      sectionKey: doc.sectionKey,
      label: doc.label,
      data: doc.data,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to load section" });
  }
}

/**
 * GET /api/admin/cms
 * Lists all CMS sections for Admin editor.
 */
export async function getAdminAll(_req: Request, res: Response): Promise<void> {
  try {
    await ensureDefaultsSeeded();
    const sections = await WebsiteSection.find({}).sort({ sectionKey: 1 }).lean();
    res.json({ success: true, sections });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to load CMS sections" });
  }
}

/**
 * PUT /api/admin/cms/:sectionKey
 * Updates and publishes (or saves draft of) a CMS section.
 */
export async function updateAdminSection(req: Request, res: Response): Promise<void> {
  try {
    const sectionKey = String(req.params.sectionKey || "").trim();
    if (!sectionKey) {
      res.status(400).json({ success: false, message: "sectionKey is required" });
      return;
    }

    const { data, isPublished, label } = req.body || {};
    const adminActor =
      (req as any).adminUser?.email ||
      (req as any).adminUser?.username ||
      (req as any).user?.email ||
      "admin";

    const def = SITE_CONTENT_DEFAULTS[sectionKey];
    const updated = await WebsiteSection.findOneAndUpdate(
      { sectionKey },
      {
        $set: {
          ...(data !== undefined ? { data } : {}),
          ...(typeof isPublished === "boolean" ? { isPublished } : {}),
          ...(label ? { label } : def ? { label: def.label } : {}),
          updatedBy: adminActor,
        },
        $setOnInsert: {
          sectionKey,
          ...(!label && !def ? { label: sectionKey } : {}),
        },
      },
      { upsert: true, returnDocument: "after" }
    ).lean();

    res.json({ success: true, section: updated });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to save section" });
  }
}

/**
 * POST /api/admin/cms/:sectionKey/reset
 * Resets a section back to baseline defaults.
 */
export async function resetAdminSection(req: Request, res: Response): Promise<void> {
  try {
    const sectionKey = String(req.params.sectionKey || "").trim();
    const def = SITE_CONTENT_DEFAULTS[sectionKey];
    if (!def) {
      res.status(404).json({ success: false, message: "No default template found for sectionKey" });
      return;
    }

    const adminActor =
      (req as any).adminUser?.email ||
      (req as any).adminUser?.username ||
      (req as any).user?.email ||
      "admin";

    const updated = await WebsiteSection.findOneAndUpdate(
      { sectionKey },
      {
        $set: {
          label: def.label,
          data: def.data,
          isPublished: true,
          updatedBy: adminActor,
        },
      },
      { upsert: true, returnDocument: "after" }
    ).lean();

    res.json({ success: true, section: updated });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Failed to reset section" });
  }
}
