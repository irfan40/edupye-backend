/**
 * Finds CMS sections that still hold the sample content the platform used to seed
 * (fake testimonials, products, phone numbers, statistics…) and resets them to the
 * current defaults, which carry interface copy only.
 *
 * Only sections the admin has NEVER edited (updatedBy === "system_seed") are reset.
 * Sections an admin has saved are never changed: they are only reported when they still
 * contain sample markers, so the admin can review them in the admin panel.
 */
import WebsiteSection from "../models/WebsiteSection";
import { SITE_CONTENT_DEFAULTS } from "../config/site_content_defaults";

/** Strings that only ever appeared in the old built-in sample content. */
export const SAMPLE_CONTENT_MARKERS = [
  "450-EDUPYE",
  "918041207930",
  "Gayathri Vishal",
  "Shilpa & Rahul",
  "Fathima Riyas",
  "4.9★ verified rating",
  "10,000+",
  "1,200+",
  "XP-Pen Deco",
  "Admissions Open for 2026–27",
  "EduPye Launches Dual-Dock SmartBoard 2.0",
];

export interface SampleCmsReport {
  toReset: string[];
  adminEditedWithSamples: string[];
}

export function containsSampleContent(data: unknown): boolean {
  const text = JSON.stringify(data ?? {});
  return SAMPLE_CONTENT_MARKERS.some((marker) => text.includes(marker));
}

export async function findSampleCmsSections(): Promise<SampleCmsReport> {
  const docs = await WebsiteSection.find({ sectionKey: { $in: Object.keys(SITE_CONTENT_DEFAULTS) } })
    .select("sectionKey data updatedBy")
    .lean();
  const report: SampleCmsReport = { toReset: [], adminEditedWithSamples: [] };
  for (const doc of docs) {
    if (!containsSampleContent(doc.data)) continue;
    if (doc.updatedBy === "system_seed") report.toReset.push(doc.sectionKey);
    else report.adminEditedWithSamples.push(doc.sectionKey);
  }
  return report;
}

/** Resets the given never-edited sections to the current defaults. Returns the count changed. */
export async function resetSampleCmsSections(sectionKeys: string[]): Promise<number> {
  let changed = 0;
  for (const key of sectionKeys) {
    const def = SITE_CONTENT_DEFAULTS[key];
    if (!def) continue;
    const res = await WebsiteSection.updateOne(
      { sectionKey: key, updatedBy: "system_seed" },
      { $set: { data: def.data, updatedBy: "system_seed" } }
    );
    changed += res.modifiedCount;
  }
  return changed;
}
