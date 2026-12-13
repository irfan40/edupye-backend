/**
 * Checkpoint 3b: no built-in sample/fabricated content is served in production paths.
 * Production content (courses, programs, testimonials, FAQs, products, contacts) is
 * entered by the admin panel; the code ships only interface copy.
 *
 * Run: npm test
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Express } from "express";

import { startTestEnvironment, stopTestEnvironment, clearDatabase } from "./setup";
import { resetRateLimits } from "../../middlewares/rate_limit";
import { SITE_CONTENT_DEFAULTS } from "../../config/site_content_defaults";
import { DEFAULT_LANDING_CONTENT } from "../../controllers/landing_cms_controller";
import { DEFAULT_SITE_CONTENT } from "../../controllers/content_controller";
import { CrossrefSearchProvider, getAcademicSearchProvider } from "../../services/academic_search";
import WebsiteSection from "../../models/WebsiteSection";
import { findSampleCmsSections, resetSampleCmsSections } from "../../services/sample_cms_cleanup";

let app: Express;

before(async () => {
  app = await startTestEnvironment();
});

after(async () => {
  await stopTestEnvironment();
});

beforeEach(async () => {
  await clearDatabase();
  resetRateLimits();
});

// Phone numbers, names and figures that used to be hard-coded as if they were real.
const FABRICATED_MARKERS = [
  "450-EDUPYE",
  "918041207930",
  "98765 43210",
  "555-0199",
  "Cyber City",
  "EduPye Inc",
  "EduPye Global Inc",
  "Gayathri Vishal",
  "Fathima Riyas",
  "10,000+",
  "1,200+",
  "4.9★",
  "XP-Pen",
  "PRG-CHEM12",
];

function assertNoFabricatedContent(label: string, value: unknown) {
  const text = JSON.stringify(value);
  for (const marker of FABRICATED_MARKERS) {
    assert.ok(!text.includes(marker), `${label} still contains sample content: ${marker}`);
  }
}

describe("Static data: CMS and landing defaults carry no sample records", () => {
  it("site content defaults have empty admin-managed lists and no fake contacts", () => {
    assertNoFabricatedContent("SITE_CONTENT_DEFAULTS", SITE_CONTENT_DEFAULTS);
    const d = (key: string) => SITE_CONTENT_DEFAULTS[key].data;
    assert.deepEqual(d("landing_testimonials").items, []);
    assert.deepEqual(d("landing_faqs").items, []);
    assert.deepEqual(d("landing_blogs").items, []);
    assert.deepEqual(d("shop_products").products, []);
    assert.deepEqual(d("programs_catalog").programs, []);
    assert.deepEqual(d("landing_hero").stats, []);
    assert.equal(d("global_settings").primaryPhone, "");
    assert.equal(d("global_settings").whatsappNumber, "");
    assert.equal(d("global_settings").announcementText, "");
    assert.equal(d("legal_policies").privacyBody, "");
    assert.equal(d("legal_policies").termsBody, "");
  });

  it("legacy landing/content defaults have no fake contacts, programs or default announcement", () => {
    assertNoFabricatedContent("DEFAULT_LANDING_CONTENT", DEFAULT_LANDING_CONTENT);
    assertNoFabricatedContent("DEFAULT_SITE_CONTENT", DEFAULT_SITE_CONTENT);
    assert.equal(DEFAULT_LANDING_CONTENT.announcementBanner.enabled, false);
    assert.deepEqual(DEFAULT_LANDING_CONTENT.faqs, []);
    assert.equal(DEFAULT_SITE_CONTENT.announcements.active, false);
    assert.deepEqual(DEFAULT_SITE_CONTENT.featuredPrograms.programs, []);
  });

  it("public CMS endpoints serve no sample content on a fresh database", async () => {
    const cms = await request(app).get("/api/cms/public");
    assert.equal(cms.status, 200);
    assertNoFabricatedContent("/api/cms/public", cms.body);

    const landing = await request(app).get("/api/content/landing-content");
    assert.equal(landing.status, 200);
    assertNoFabricatedContent("/api/content/landing-content", landing.body);

    const content = await request(app).get("/api/content");
    assert.equal(content.status, 200);
    assertNoFabricatedContent("/api/content", content.body);
  });
});

describe("Sample CMS cleanup (migrate:clear-sample-cms)", () => {
  it("resets only never-edited seeded sections and leaves admin-edited ones untouched", async () => {
    await WebsiteSection.create([
      {
        sectionKey: "landing_testimonials",
        label: "Testimonials",
        data: { title: "t", items: [{ name: "Gayathri Vishal", quote: "q" }] },
        updatedBy: "system_seed",
      },
      {
        sectionKey: "global_settings",
        label: "Global",
        data: { primaryPhone: "+1 (800) 450-EDUPYE" },
        updatedBy: "admin@example.test",
      },
      {
        sectionKey: "landing_faqs",
        label: "FAQs",
        data: { items: [{ question: "Real admin FAQ", answer: "Yes" }] },
        updatedBy: "system_seed",
      },
    ]);

    const report = await findSampleCmsSections();
    assert.deepEqual(report.toReset, ["landing_testimonials"]);
    assert.deepEqual(report.adminEditedWithSamples, ["global_settings"]);

    const changed = await resetSampleCmsSections(report.toReset);
    assert.equal(changed, 1);

    const testimonials = await WebsiteSection.findOne({ sectionKey: "landing_testimonials" }).lean();
    assert.deepEqual(testimonials!.data.items, []);
    const global = await WebsiteSection.findOne({ sectionKey: "global_settings" }).lean();
    assert.equal(global!.data.primaryPhone, "+1 (800) 450-EDUPYE", "admin-edited section must not change");
    const faqs = await WebsiteSection.findOne({ sectionKey: "landing_faqs" }).lean();
    assert.equal(faqs!.data.items[0].question, "Real admin FAQ");
  });
});

describe("Academic search: provider failure is reported, never replaced with demo papers", () => {
  const realFetch = globalThis.fetch;
  const savedEnv = {
    provider: process.env.ACADEMIC_SEARCH_PROVIDER,
    s2: process.env.SEMANTIC_SCHOLAR_API_KEY,
  };

  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env.ACADEMIC_SEARCH_PROVIDER = savedEnv.provider;
    if (savedEnv.s2 === undefined) delete process.env.SEMANTIC_SCHOLAR_API_KEY;
    else process.env.SEMANTIC_SCHOLAR_API_KEY = savedEnv.s2;
  });

  it("Crossref provider throws when the upstream request fails", async () => {
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    await assert.rejects(
      () => new CrossrefSearchProvider().searchPapers("brain tumor segmentation"),
      /temporarily unavailable/
    );
  });

  it("Crossref provider returns an empty live result (not demo papers) when nothing matches", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: { items: [], "total-results": 0 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    const result = await new CrossrefSearchProvider().searchPapers("no such topic");
    assert.equal(result.isDemo, false);
    assert.equal(result.total, 0);
    assert.deepEqual(result.papers, []);
  });

  it("the resilient service surfaces an error when every provider fails", async () => {
    process.env.ACADEMIC_SEARCH_PROVIDER = "crossref";
    delete process.env.SEMANTIC_SCHOLAR_API_KEY;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("network down");
    }) as typeof fetch;
    await assert.rejects(
      () => getAcademicSearchProvider().searchPapers("quantum computing"),
      /temporarily unavailable/
    );
    assert.ok(calls >= 1);
  });
});
