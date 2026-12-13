import {
  AcademicSearchProvider,
  AcademicSearchResponse,
  AcademicSearchResultItem,
  SearchFilters,
} from "./academic_search_types";

/**
 * Strips HTML / JATS XML tags commonly returned in Crossref abstracts
 */
function cleanAbstractText(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/<jats:title>[^<]*<\/jats:title>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export class CrossrefSearchProvider implements AcademicSearchProvider {
  readonly name = "crossref";

  async searchPapers(
    query: string,
    filters: SearchFilters = {}
  ): Promise<AcademicSearchResponse> {
    const cleanQuery = query?.trim();
    if (!cleanQuery) {
      return {
        query: "",
        total: 0,
        papers: [],
        provider: this.name,
        isDemo: false,
      };
    }

    const limit = Math.min(Math.max(filters.limit || 10, 1), 25);
    let crossrefUrl = `https://api.crossref.org/works?query=${encodeURIComponent(
      cleanQuery
    )}&rows=${limit}&select=DOI,title,author,published,container-title,abstract,URL,is-referenced-by-count`;

    // Filter by year if provided
    if (filters.year) {
      crossrefUrl += `&filter=from-pub-date:${filters.year}-01-01,until-pub-date:${filters.year}-12-31`;
    } else if (filters.fromYear) {
      crossrefUrl += `&filter=from-pub-date:${filters.fromYear}-01-01`;
    }

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 7000);

      const contactEmail = process.env.CROSSREF_MAILTO || "research@edupye.com";
      const res = await fetch(crossrefUrl, {
        headers: {
          "User-Agent": `EduPyeResearcher/1.0 (mailto:${contactEmail})`,
          Accept: "application/json",
        },
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!res.ok) {
        throw new Error(`Crossref API responded with status ${res.status}`);
      }

      const data = await res.json();
      const items = data?.message?.items || [];
      const totalResults = data?.message?.["total-results"] || items.length;

      const papers: AcademicSearchResultItem[] = items.map((item: any) => {
        const title = Array.isArray(item.title) && item.title.length > 0
          ? item.title[0]
          : "Untitled Research Paper";

        const authors = Array.isArray(item.author)
          ? item.author.map((a: any) => {
              const given = a.given ? `${a.given} ` : "";
              const family = a.family || "";
              return `${given}${family}`.trim();
            }).filter(Boolean)
          : [];

        const year =
          item.published?.["date-parts"]?.[0]?.[0] ||
          item.created?.["date-parts"]?.[0]?.[0];

        const venue =
          Array.isArray(item["container-title"]) && item["container-title"].length > 0
            ? item["container-title"][0]
            : "Academic Journal / Conference";

        const rawAbstract = item.abstract || "";
        const abstract = cleanAbstractText(rawAbstract) ||
          "No abstract provided by publisher indexing. Full metadata and citation record available.";

        const doi = item.DOI;
        const externalUrl = item.URL || (doi ? `https://doi.org/${doi}` : undefined);
        const citationCount = item["is-referenced-by-count"] || 0;

        return {
          title,
          authors: authors.length > 0 ? authors : ["Unknown Authors"],
          year,
          venue,
          abstract,
          doi,
          externalUrl,
          sourceProvider: "crossref",
          isDemo: false,
          citationCount,
          relevanceScore: 0.9,
          tags: ["Academic Research", venue].filter(Boolean),
        };
      });

      return {
        query: cleanQuery,
        total: papers.length > 0 ? totalResults : 0,
        papers,
        provider: "Crossref (Live Academic Index)",
        isDemo: false,
      };
    } catch (err: any) {
      console.warn("Crossref live academic search failed:", err?.message || err);
      throw new Error("Academic search is temporarily unavailable. Please try again shortly.");
    }
  }
}
