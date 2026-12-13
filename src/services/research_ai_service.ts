import mongoose from "mongoose";
import { GoogleGenAI } from "@google/genai";
import ResearchPaper from "../models/ResearchPaper";
import ResearchProject from "../models/ResearchProject";
import ResearcherProfile from "../models/ResearcherProfile";
import ResearchNote from "../models/ResearchNote";


import {
  getGeminiClient,
  getGeminiModel,
  AIUnavailableError,
  AI_NOT_CONFIGURED_MESSAGE,
  aiUnavailableFrom,
  classifyGeminiError,
} from "../config/gemini_config";

export type ResearchAIContextType =
  | "researcher"
  | "paper"
  | "project"
  | "selected_text"
  | "library";

export interface ResearchAIQueryRequest {
  query: string;
  researcherId?: string;
  projectId?: string;
  paperIds?: string[];
  documentId?: string;
  selectedText?: string;
  contextType: ResearchAIContextType;
}

export interface GroundedEvidenceItem {
  paperTitle: string;
  section?: string;
  excerpt: string;
}

export interface ResearchAIQueryResponse {
  reply: string;
  groundedEvidence: GroundedEvidenceItem[];
  sourceSupported: boolean;
  contextScope: string;
  suggestedActions?: string[];
}

export type ManuscriptAiAction =
  | "draft"
  | "improve"
  | "rewrite"
  | "expand"
  | "condense"
  | "summarize_evidence"
  | "organize_arguments"
  | "suggest_missing_evidence"
  | "check_flow"
  | "unsupported_claims";

export interface ManuscriptAiAssistRequest {
  manuscriptId: string;
  sectionId: string;
  action: ManuscriptAiAction;
  instruction?: string;
  sectionTitle?: string;
  sectionContent?: string;
  paperIds?: string[];
  noteIds?: string[];
  researcherId?: string;
}

export interface ManuscriptAiAssistResponse {
  generatedText: string;
  groundedEvidence: GroundedEvidenceItem[];
  sourceSupported: boolean;
  action: ManuscriptAiAction;
  suggestedAdditions?: string[];
}

export const researchAiService = {
  /**
   * Evidence-aware academic writing assistant for research manuscripts
   */
  assistManuscriptWriting: async (
    req: ManuscriptAiAssistRequest
  ): Promise<ManuscriptAiAssistResponse> => {
    const {
      manuscriptId,
      sectionId,
      action,
      instruction,
      sectionTitle,
      sectionContent,
      paperIds,
      noteIds,
      researcherId,
    } = req;

    // 1. Validate manuscript & load project context
    let projectContext: any = null;
    let manuscriptTitle = "Research Manuscript";
    let citationStyle = "APA";

    if (mongoose.isValidObjectId(manuscriptId)) {
      const ManuscriptModel = mongoose.model("Manuscript");
      const manuscript = await ManuscriptModel.findById(manuscriptId).populate("projectId").lean() as any;
      if (manuscript) {
        if (researcherId && mongoose.isValidObjectId(researcherId)) {
          if (manuscript.ownerId && manuscript.ownerId.toString() !== researcherId) {
            throw new Error("Unauthorized: You do not have permission to access this manuscript");
          }
        }
        manuscriptTitle = manuscript.title || manuscriptTitle;
        citationStyle = manuscript.citationStyle || citationStyle;
        if (manuscript.projectId) {
          projectContext = manuscript.projectId;
        }
      }
    }

    // 2. Gather selected evidence papers ONLY
    const relevantPapers: any[] = [];
    let evidenceText = "";
    if (paperIds && paperIds.length > 0) {
      const validPaperIds = paperIds.filter((id) => mongoose.isValidObjectId(id));
      if (validPaperIds.length > 0) {
        const papers = await ResearchPaper.find({ _id: { $in: validPaperIds } }).lean();
        papers.forEach((p) => {
          relevantPapers.push(p);
          evidenceText += `\n[PAPER EVIDENCE] "${p.title}" (${p.year || "n.d."}) by ${(p.authors || []).join(", ")}\n`;
          evidenceText += `Venue: ${p.venue || "N/A"} | DOI: ${p.doi || "N/A"}\n`;
          if (p.abstract) evidenceText += `Abstract: ${p.abstract}\n`;
          if (p.methodology) evidenceText += `Methodology: ${p.methodology}\n`;
          if (p.datasets && p.datasets.length > 0) evidenceText += `Datasets: ${p.datasets.join(", ")}\n`;
          if (p.findings) evidenceText += `Key Findings: ${p.findings}\n`;
          if (p.limitations) evidenceText += `Documented Limitations: ${p.limitations}\n`;
          if (p.extractedText) {
            evidenceText += `Extracted Source Excerpt: ${p.extractedText.slice(0, 4000)}\n`;
          }
        });
      }
    }

    // 3. Gather selected evidence notes ONLY
    const relevantNotes: any[] = [];
    if (noteIds && noteIds.length > 0) {
      const validNoteIds = noteIds.filter((id) => mongoose.isValidObjectId(id));
      if (validNoteIds.length > 0) {
        const notes = await ResearchNote.find({ _id: { $in: validNoteIds } })
          .populate("paperId", "title authors year")
          .lean();
        notes.forEach((n: any) => {
          relevantNotes.push(n);
          evidenceText += `\n[RESEARCH NOTE / HYPOTHESIS: Type=${n.noteType?.toUpperCase()}] "${n.title}"\n`;
          evidenceText += `Content: ${n.content}\n`;
          if (n.excerpt) evidenceText += `Cited Excerpt from Source: "${n.excerpt}"\n`;
          if (n.paperId?.title) evidenceText += `Referenced Literature: "${n.paperId.title}"\n`;
        });
      }
    }

    // 4. Construct grounded prompt with strict non-hallucination rules
    const titleForSection = sectionTitle || "Research Manuscript Section";
    const currentDraftText = sectionContent?.trim() || "";

    const actionDirectives: Record<ManuscriptAiAction, string> = {
      draft: "Draft a comprehensive, highly rigorous academic manuscript section based STRICTLY on the selected evidence papers, hypotheses, and project objectives. Structure the narrative with appropriate academic headings, analytical paragraphs, and evidence links.",
      improve: "Refine and improve the academic clarity, syntactic precision, scholarly tone, and cohesion of the current section text. Enhance transition phrases and elevate argumentation while keeping all core facts and citations intact.",
      rewrite: "Completely rewrite the current section text into publication-grade academic prose, organizing the narrative around the core empirical evidence provided.",
      expand: "Substantially expand on the theoretical underpinnings, methodological mechanics, and nuanced implications of the provided text using the selected evidence. Deepen the arguments without introducing ungrounded claims.",
      condense: "Condense the current section into a tight, high-impact academic statement. Eliminate rhetorical fluff and redundancy while preserving all key quantitative findings, methodological distinctions, and citations.",
      summarize_evidence: "Provide an objective, structured academic synthesis summarizing only what the selected evidence papers and notes establish, identifying points of consensus and contrast.",
      organize_arguments: "Restructure the section into a logical academic argument sequence: Claim -> Supporting Evidence from Literature -> Critical Evaluation -> Connection to Study Objectives.",
      suggest_missing_evidence: "Critically evaluate the section and identify specific gaps where additional empirical validation, baseline comparisons, dataset cohorts, or citations are necessary to support claims.",
      check_flow: "Audit the logical flow, transitions between paragraphs, conceptual progression, and argumentation strength of the current draft. Provide a revised flow with inline recommendations.",
      unsupported_claims: "Scan the current text and highlight any assertions or quantitative claims that are NOT grounded in the provided papers or notes. Differentiate verified source claims from speculative assertions.",
    };

    const actionInstruction = actionDirectives[action] || actionDirectives.draft;

    const prompt = `You are the EduPye Research AI Academic Writing Assistant, an expert scholarly co-author and peer reviewer.

MANUSCRIPT & STUDY CONTEXT:
Manuscript Title: "${manuscriptTitle}"
Section: "${titleForSection}"
Citation Style: ${citationStyle}
${projectContext ? `Central Research Question: "${projectContext.researchQuestion || "N/A"}"
Project Objectives: ${(projectContext.objectives || []).join("; ") || "N/A"}
Research Domain: ${projectContext.domain || "Academic Research"}` : ""}

SELECTED RESEARCH EVIDENCE:
${evidenceText.trim() ? evidenceText : "No specific papers or notes selected. Rely strictly on verified foundational academic principles."}

CURRENT SECTION DRAFT (IN WRITING EDITOR):
"""
${currentDraftText || "(No existing text in editor yet. Generating new draft.)"}
"""

RESEARCHER'S DIRECTIVE / INSTRUCTION:
${instruction ? `"${instruction.trim()}"` : `Execute academic action: ${action}`}

TASK GOAL:
${actionInstruction}

STRICT GROUNDING & ACADEMIC INTEGRITY INSTRUCTIONS:
1. Grounding Integrity:
   - Base all empirical claims strictly on the provided papers, notes, and study objectives.
   - DO NOT fabricate authors, paper titles, publication years, statistics, benchmark datasets, or p-values.
   - DO NOT invent ungrounded experimental numbers or claims.
   - If the selected evidence does not contain specific information (e.g. baseline comparisons or exact hyperparameters), explicitly state that additional experimental evidence is needed rather than guessing.
2. Citation & Source References:
   - When citing evidence, reference the actual paper titles and authors from the evidence (e.g. "[Author et al., Year]").
3. Output Format:
   - Return clean, publication-ready academic text formatted in Markdown.
   - Do NOT wrap your entire answer in conversational pleasantries like "Sure, here is your draft:". Begin directly with the academic text or analysis.
   - At the bottom, include a short "### Evidence Grounding" note summarizing the verified sources used.`;

    const client = getGeminiClient();
    if (!client) {
      // F-12: no generated stand-in text; the client shows that AI is unavailable.
      throw new AIUnavailableError(AI_NOT_CONFIGURED_MESSAGE);
    }

    try {
      const response = await client.models.generateContent({
        model: getGeminiModel(),
        contents: prompt,
      });

      const reply = response.text || "No response generated by AI model.";

      const groundedEvidence: GroundedEvidenceItem[] = [
        ...relevantPapers.map((p) => ({
          paperTitle: p.title,
          section: p.methodology ? "Methodology & Abstract" : "Abstract",
          excerpt: (p.abstract || p.methodology || "").slice(0, 240) + "...",
        })),
        ...relevantNotes.map((n) => ({
          paperTitle: n.paperId?.title || `Research Note: "${n.title}"`,
          section: n.noteType ? `Note [${n.noteType.toUpperCase()}]` : "Note",
          excerpt: (n.excerpt || n.content || "").slice(0, 240) + "...",
        })),
      ];

      return {
        generatedText: reply,
        groundedEvidence,
        sourceSupported: relevantPapers.length > 0 || relevantNotes.length > 0,
        action,
        suggestedAdditions: [
          relevantPapers.length === 0 ? "Attach relevant papers from your Research Library to ground empirical claims." : "",
          relevantNotes.length === 0 ? "Formulate a testable hypothesis note to anchor your study methodology." : "",
        ].filter(Boolean),
      };
    } catch (err: any) {
      console.warn("Gemini Manuscript AI call error:", classifyGeminiError(err).safeMessage);
      throw aiUnavailableFrom(err);
    }
  },

  /**
   * Single unified entry point for Research AI queries
   */
  queryResearchAI: async (
    req: ResearchAIQueryRequest
  ): Promise<ResearchAIQueryResponse> => {
    const { query, researcherId, projectId, paperIds, selectedText, contextType } = req;

    if (!query || !query.trim()) {
      throw new Error("Research query text is required");
    }

    // 1. Gather context from database
    let contextScope = "General Research Assistant";
    let contextualDocumentText = "";
    let contextMetadata: Record<string, any> = {};
    const relevantPapers: any[] = [];

    // Context from specific papers
    if (paperIds && paperIds.length > 0) {
      const validIds = paperIds.filter((id) => mongoose.isValidObjectId(id));
      if (validIds.length > 0) {
        const papers = await ResearchPaper.find({ _id: { $in: validIds } }).lean();
        papers.forEach((p) => {
          relevantPapers.push(p);
          contextualDocumentText += `\n--- PAPER: ${p.title} (${p.year || "n.d."}) by ${p.authors.join(", ")} ---\n`;
          contextualDocumentText += `Venue: ${p.venue || "N/A"} | DOI: ${p.doi || "N/A"}\n`;
          if (p.abstract) contextualDocumentText += `Abstract: ${p.abstract}\n`;
          if (p.methodology) contextualDocumentText += `Methodology: ${p.methodology}\n`;
          if (p.datasets && p.datasets.length > 0) contextualDocumentText += `Datasets: ${p.datasets.join(", ")}\n`;
          if (p.findings) contextualDocumentText += `Findings: ${p.findings}\n`;
          if (p.limitations) contextualDocumentText += `Limitations: ${p.limitations}\n`;
          if (p.extractedText) {
            // Include up to 10,000 characters of full extracted paper text
            contextualDocumentText += `Extracted Paper Content: ${p.extractedText.slice(0, 10000)}\n`;
          }
        });

        if (papers.length === 1) {
          contextScope = `Paper: "${papers[0].title}"`;
        } else {
          contextScope = `Multiple Papers (${papers.length} selected)`;
        }
      }
    }

    let loadedProject: any = null;

    // Context from project with strict ownership verification
    if (projectId && mongoose.isValidObjectId(projectId)) {
      const project = await ResearchProject.findById(projectId).populate("paperIds").lean();
      if (!project) {
        throw new Error("Research project not found");
      }

      // Security Check: Enforce researcher ownership or collaboration
      if (researcherId && mongoose.isValidObjectId(researcherId)) {
        const rId = new mongoose.Types.ObjectId(researcherId);
        const isOwner = project.ownerId && project.ownerId.equals(rId);
        const isCollab = project.collaborators?.some((c: any) =>
          c.researcherId?.equals ? c.researcherId.equals(rId) : c.researcherId?.toString() === researcherId
        );
        if (!isOwner && !isCollab) {
          throw new Error("Unauthorized: You do not have permission to query this project's research AI");
        }
      }

      loadedProject = project;
      contextScope = `Project: "${project.title}"`;
      contextMetadata.project = {
        title: project.title,
        researchQuestion: project.researchQuestion,
        objectives: project.objectives,
        stage: project.currentStage,
        status: project.status,
        domain: project.domain,
      };

      contextualDocumentText += `\n--- ACTIVE RESEARCH PROJECT CONTEXT ---\n`;
      contextualDocumentText += `Project Title: ${project.title}\n`;
      if (project.domain) contextualDocumentText += `Domain: ${project.domain}\n`;
      if (project.researchQuestion) contextualDocumentText += `Central Research Question: ${project.researchQuestion}\n`;
      if (project.objectives?.length) contextualDocumentText += `Research Objectives: ${project.objectives.join("; ")}\n`;
      if (project.currentStage) contextualDocumentText += `Current Research Stage: ${project.currentStage}\n`;

      // If papers are attached to the project, include them in the contextual literature
      if (Array.isArray(project.paperIds) && project.paperIds.length > 0) {
        project.paperIds.forEach((p: any) => {
          if (p && p.title) {
            const alreadyIncluded = relevantPapers.some((existing) =>
              existing._id ? existing._id.toString() === p._id.toString() : false
            );
            if (!alreadyIncluded) {
              relevantPapers.push(p);
              contextualDocumentText += `\n--- PROJECT LITERATURE: ${p.title} (${p.year || "n.d."}) by ${(p.authors || []).join(", ")} ---\n`;
              contextualDocumentText += `Venue: ${p.venue || "N/A"} | DOI: ${p.doi || "N/A"}\n`;
              if (p.abstract) contextualDocumentText += `Abstract: ${p.abstract}\n`;
              if (p.methodology) contextualDocumentText += `Methodology: ${p.methodology}\n`;
              if (p.datasets && p.datasets.length > 0) contextualDocumentText += `Datasets: ${p.datasets.join(", ")}\n`;
              if (p.findings) contextualDocumentText += `Findings: ${p.findings}\n`;
              if (p.limitations) contextualDocumentText += `Limitations: ${p.limitations}\n`;
            }
          }
        });
        contextScope = `Project: "${project.title}" (${project.paperIds.length} attached papers)`;
      }

      // Include researcher project notes & working hypotheses with ownership filter
      const noteQuery: any = { projectId: project._id };
      if (researcherId && mongoose.isValidObjectId(researcherId)) {
        noteQuery.ownerId = new mongoose.Types.ObjectId(researcherId);
      }
      const projectNotes = await ResearchNote.find(noteQuery).lean();
      if (Array.isArray(projectNotes) && projectNotes.length > 0) {
        contextualDocumentText += `\n--- RESEARCHER PROJECT NOTES & WORKING HYPOTHESES (${projectNotes.length} notes) ---\n`;
        projectNotes.forEach((n: any, idx: number) => {
          contextualDocumentText += `Note ${idx + 1} [Type: ${n.noteType.toUpperCase()}${n.hypothesisStatus ? ` | Status: ${n.hypothesisStatus}` : ""}]: "${n.title}"\n`;
          contextualDocumentText += `Content: ${n.content}\n`;
          if (n.excerpt) contextualDocumentText += `Cited Excerpt: "${n.excerpt}"\n`;
        });
        contextScope += ` • ${projectNotes.length} study notes`;
      }
    }

    // Context from researcher profile
    if (researcherId && mongoose.isValidObjectId(researcherId)) {
      const profile = await ResearcherProfile.findById(researcherId).lean();
      if (profile) {
        contextMetadata.researcher = {
          name: profile.fullName,
          domains: profile.researchDomains,
          interests: profile.researchInterests,
        };
      }
    }

    // Context from selected highlighted text
    if (selectedText && selectedText.trim()) {
      contextScope += ` • Selection (${selectedText.slice(0, 30)}...)`;
      contextualDocumentText += `\n--- USER SELECTED HIGHLIGHT ---\n"${selectedText.trim()}"\n`;
    }

    // 2. Prepare AI Prompt with strict grounding guidelines
    const prompt = `You are the EduPye Research AI Copilot, an expert academic peer, methodology critic, and literature intelligence assistant.

CURRENT RESEARCH CONTEXT:
Scope: ${contextScope}
Context Type: ${contextType}

DOCUMENT, LITERATURE & PROJECT KNOWLEDGE BASE:
"""
${contextualDocumentText.trim() || "No specific literature attached to this inquiry. Rely strictly on verified scientific and academic domain knowledge."}
"""

RESEARCHER INQUIRY:
"${query.trim()}"

STRICT ACADEMIC REASONING & GROUNDING RULES:
1. Clearly distinguish between:
   - "SOURCE-SUPPORTED FINDINGS": Information, metrics, benchmarks, and protocols explicitly present in the provided paper texts.
   - "AI SYNTHESIS & INFERENCE": Logical extensions, methodological critiques, architectural tradeoffs, or implications inferred by you.
   - "RESEARCHER NOTES & HYPOTHESES": Existing hypotheses and critiques previously recorded by the researcher.
   - "POTENTIAL RESEARCH GAPS & UNVERIFIED HYPOTHESES": When exploring research gaps or novel ideas, explicitly label them as "Unverified Hypotheses". NEVER declare an untested hypothesis as supported or established fact.
2. When referencing facts, methodology, or results, cite the specific paper title and author/year.
3. NEVER fabricate papers, authors, citations, datasets, or experimental metrics.
4. If the provided project context does NOT contain information to answer the question, state: "The project's literature does not explicitly address this. Drawing upon verified domain knowledge: ..."
5. If evidence is insufficient, explicitly state that additional literature or empirical experimentation is required.
6. When discussing potential research gaps:
   - State the potential gap clearly.
   - Cite the relevant papers that expose this gap.
   - Explain why addressing this gap matters.
   - State the evidence status clearly as: "Status: Unverified Hypothesis (Requires empirical testing)".
7. Format your response cleanly with markdown headings, bullet points, and source citations.`;

    // Calculate suggested contextual actions based on inquiry
    const calculateSuggestedActions = (q: string, rep: string): string[] => {
      const lowerQ = q.toLowerCase();
      const lowerR = rep.toLowerCase();
      const actions: string[] = ["save_note"];

      if (lowerQ.includes("gap") || lowerR.includes("potential gap") || lowerR.includes("research gap")) {
        actions.push("explore_gap", "create_hypothesis");
      }
      if (lowerQ.includes("hypothes") || lowerR.includes("hypothesis") || lowerR.includes("hypotheses")) {
        if (!actions.includes("create_hypothesis")) actions.push("create_hypothesis");
      }
      if (lowerQ.includes("method") || lowerR.includes("methodolog") || lowerQ.includes("architect")) {
        actions.push("save_methodology");
      }
      if (lowerQ.includes("limit") || lowerR.includes("limitation") || lowerR.includes("weakness") || lowerR.includes("critique")) {
        actions.push("save_critique");
      }
      if (lowerQ.includes("find") || lowerR.includes("finding") || lowerR.includes("result") || lowerR.includes("outperform")) {
        actions.push("save_finding");
      }
      if (relevantPapers.length > 1 || lowerQ.includes("compare") || lowerR.includes("comparison")) {
        actions.push("compare_papers", "open_comparison");
      }
      actions.push("open_notebook", "open_writing");
      return actions;
    };

    const client = getGeminiClient();
    if (!client) {
      throw new AIUnavailableError(AI_NOT_CONFIGURED_MESSAGE);
    }

    try {
      const response = await client.models.generateContent({
        model: getGeminiModel(),
        contents: prompt,
      });

      const reply = response.text || "No response generated by AI model.";

      // Extract grounded evidence excerpts from relevant papers
      const groundedEvidence: GroundedEvidenceItem[] = relevantPapers.map((p) => {
        let excerpt = p.abstract || "";
        if (p.methodology) excerpt += ` | Method: ${p.methodology}`;
        if (p.limitations) excerpt += ` | Limitations: ${p.limitations}`;
        return {
          paperTitle: p.title,
          section: p.methodology ? "Methodology & Abstract" : "Abstract",
          excerpt: excerpt.slice(0, 280) + (excerpt.length > 280 ? "..." : ""),
        };
      });

      return {
        reply,
        groundedEvidence,
        sourceSupported: relevantPapers.length > 0 || Boolean(selectedText),
        contextScope,
        suggestedActions: calculateSuggestedActions(query, reply),
      };
    } catch (err: any) {
      console.warn("Gemini Research AI call error:", classifyGeminiError(err).safeMessage);
      throw aiUnavailableFrom(err);
    }
  },
};


