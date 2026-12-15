import { Request, Response } from "express";
import mongoose from "mongoose";
import Institution from "../models/Institution";
import InstitutionMembership from "../models/InstitutionMembership";
import InstitutionInvitation from "../models/InstitutionInvitation";
import Department from "../models/Department";
import TrainingProgram from "../models/TrainingProgram";
import User from "../models/User";
import ResearcherProfile from "../models/ResearcherProfile";
import ResearchProject from "../models/ResearchProject";
import ResearchPaper from "../models/ResearchPaper";
import ResearchNote from "../models/ResearchNote";
import ResearchDocument from "../models/ResearchDocument";
import { sendMail } from "../services/mail_service";
import { recordAudit } from "../services/audit_service";

/**
 * Phase 7: EduPye institutions and researchers in the admin app.
 *
 * Institutions (Admin / Super Admin with the Institutions module):
 *  - list and detail with the member overview;
 *  - approve, reject, suspend and reinstate, with a reason, a conditional status change, audit and an e-mail to the owner.
 *  Suspension stops the organisation's management actions (requireActiveInstitution); members keep the courses the
 *  organisation already gave them (owner decision).
 *
 * Researchers (Admin / Super Admin with the User Management module):
 *  - list and detail. No verification step (D-7). Researchers' work is private: only counts are shown, never titles or content.
 *  - Lock / archive use the existing user endpoints (/api/users/:id/status, DELETE /api/users/:id).
 */

const MAX_REASON = 1000;
const isId = (v: unknown): v is string => typeof v === "string" && mongoose.Types.ObjectId.isValid(v);
const personName = (u: any) => (u ? u.displayName || u.fullName || u.name || u.email || "" : "");
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const actorOf = (req: Request) => {
  const a = req.user as any;
  return { userId: a?._id, email: a?.email, kind: "admin" as const };
};
const pageParams = (req: Request, max = 100) => {
  const page = Math.max(1, Number.parseInt(String(req.query.page || "1"), 10) || 1);
  const limit = Math.min(max, Math.max(1, Number.parseInt(String(req.query.limit || "25"), 10) || 25));
  return { page, limit };
};

// ---------------------------------------------------------------------------
// Institutions
// ---------------------------------------------------------------------------
const INSTITUTION_STATUSES = ["pending", "active", "suspended", "inactive"] as const;

/** decision -> allowed current statuses, resulting status, whether a reason is required */
const DECISIONS: Record<string, { from: string[]; to: string; reasonRequired: boolean; verb: string }> = {
  approve: { from: ["pending", "inactive"], to: "active", reasonRequired: false, verb: "approved" },
  reject: { from: ["pending"], to: "inactive", reasonRequired: true, verb: "not approved" },
  suspend: { from: ["active"], to: "suspended", reasonRequired: true, verb: "suspended" },
  reinstate: { from: ["suspended"], to: "active", reasonRequired: true, verb: "reinstated" },
};

function summarizeInstitution(i: any, memberCounts: Map<string, number>) {
  return {
    _id: String(i._id),
    name: i.name,
    slug: i.slug,
    institutionType: i.institutionType,
    status: i.status,
    contactEmail: i.contactEmail || "",
    contactPhone: i.contactPhone || "",
    website: i.website || "",
    city: i.address?.city || "",
    country: i.address?.country || "",
    owner: i.owner && i.owner._id
      ? { _id: String(i.owner._id), name: personName(i.owner), email: i.owner.email || "" }
      : { _id: i.owner ? String(i.owner) : "", name: "", email: "" },
    activeMembers: memberCounts.get(String(i._id)) || 0,
    statusChangedAt: i.statusChangedAt || null,
    statusReason: i.statusReason || "",
    createdAt: i.createdAt,
  };
}

export const listInstitutions = async (req: Request, res: Response): Promise<void> => {
  try {
    const status = String(req.query.status || "all");
    const q = String(req.query.q || "").trim().slice(0, 100);
    const { page, limit } = pageParams(req);
    const filter: Record<string, any> = {};
    if (status !== "all") {
      if (!(INSTITUTION_STATUSES as readonly string[]).includes(status)) {
        res.status(400).json({ success: false, message: "Unknown status filter." });
        return;
      }
      filter.status = status;
    }
    if (req.query.type) filter.institutionType = String(req.query.type);
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      const owners = await User.find({ $or: [{ name: rx }, { displayName: rx }, { email: rx }] }).select("_id").limit(500).lean();
      filter.$or = [{ name: rx }, { contactEmail: rx }, { slug: rx }, { owner: { $in: owners.map((o) => o._id) } }];
    }

    const [items, total, counts] = await Promise.all([
      Institution.find(filter)
        // Pending first (oldest first) when showing everything, so the queue is worked in order.
        .sort(status === "pending" ? { createdAt: 1 } : { createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate("owner", "name displayName fullName email")
        .lean(),
      Institution.countDocuments(filter),
      Institution.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
    ]);
    const memberAgg = await InstitutionMembership.aggregate([
      { $match: { institutionId: { $in: items.map((i) => i._id) }, status: "active" } },
      { $group: { _id: "$institutionId", n: { $sum: 1 } } },
    ]);
    const memberCounts = new Map(memberAgg.map((m: any) => [String(m._id), m.n]));
    const byStatus: Record<string, number> = { pending: 0, active: 0, suspended: 0, inactive: 0 };
    for (const c of counts) byStatus[c._id] = c.n;

    res.json({ success: true, data: { items: items.map((i) => summarizeInstitution(i, memberCounts)), total, page, limit, counts: byStatus } });
  } catch (error: any) {
    console.error("Admin institution list failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load institutions." });
  }
};

export const getInstitution = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!isId(id)) {
      res.status(400).json({ success: false, message: "Invalid institution ID." });
      return;
    }
    const inst: any = await Institution.findById(id)
      .populate("owner", "name displayName fullName email status")
      .populate("statusChangedBy", "name displayName username")
      .lean();
    if (!inst) {
      res.status(404).json({ success: false, message: "Institution not found." });
      return;
    }
    const instId = inst._id;
    const [byRoleStatus, members, departments, programmes, pendingInvites] = await Promise.all([
      InstitutionMembership.aggregate([
        { $match: { institutionId: instId } },
        { $group: { _id: { role: "$role", status: "$status" }, n: { $sum: 1 } } },
      ]),
      InstitutionMembership.find({ institutionId: instId })
        .sort({ status: 1, joinedAt: -1 })
        .limit(200)
        .populate("userId", "name displayName fullName email status")
        .lean(),
      Department.countDocuments({ institutionId: instId }),
      TrainingProgram.find({ institutionId: instId }).select("title status courses createdAt").sort({ createdAt: -1 }).limit(100).lean(),
      InstitutionInvitation.countDocuments({ institutionId: instId, status: "pending" } as any),
    ]);

    const roles: Record<string, Record<string, number>> = {};
    let totalMembers = 0;
    for (const r of byRoleStatus as any[]) {
      roles[r._id.role] = roles[r._id.role] || {};
      roles[r._id.role][r._id.status] = r.n;
      totalMembers += r.n;
    }
    const activeMembers = Object.values(roles).reduce((a, r) => a + (r.active || 0), 0);

    res.json({
      success: true,
      data: {
        ...summarizeInstitution(inst, new Map([[String(instId), activeMembers]])),
        description: inst.description || "",
        address: inst.address || null,
        ownerStatus: inst.owner?.status || "",
        statusChangedBy: inst.statusChangedBy ? personName(inst.statusChangedBy) || inst.statusChangedBy.username || "" : "",
        membership: { total: totalMembers, byRole: roles, pendingInvites },
        departments,
        programmes: programmes.map((p: any) => ({
          _id: String(p._id),
          title: p.title,
          status: p.status,
          courses: Array.isArray(p.courses) ? p.courses.length : 0,
          createdAt: p.createdAt,
        })),
        members: members.map((m: any) => ({
          _id: String(m._id),
          userId: m.userId?._id ? String(m.userId._id) : String(m.userId || ""),
          name: personName(m.userId),
          email: m.userId?.email || "",
          accountStatus: m.userId?.status || "",
          role: m.role,
          status: m.status,
          joinedAt: m.joinedAt || null,
        })),
        membersTruncated: totalMembers > members.length,
        allowedDecisions: Object.entries(DECISIONS).filter(([, d]) => d.from.includes(inst.status)).map(([k]) => k),
      },
    });
  } catch (error: any) {
    console.error("Admin institution detail failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load the institution." });
  }
};

function institutionEmail(ownerName: string, orgName: string, decision: string, reason: string) {
  const greeting = ownerName ? `Hello ${ownerName},` : "Hello,";
  const lines: Record<string, string[]> = {
    approve: [`EduPye has approved "${orgName}".`, "You can now invite members and set up departments and training programmes."],
    reject: [`EduPye could not approve "${orgName}".`, `Reason: ${reason}`, "If you think this is a mistake, please contact EduPye support."],
    suspend: [
      `EduPye has suspended "${orgName}".`,
      `Reason: ${reason}`,
      "While it is suspended you cannot invite members or manage departments and programmes. Courses your members already have stay available.",
      "Please contact EduPye support to resolve this.",
    ],
    reinstate: [`EduPye has reinstated "${orgName}". You can manage your organisation again.`],
  };
  const body = lines[decision];
  const text = [greeting, "", ...body, "", "EduPye"].join("\n");
  const html = `<p>${escapeHtml(greeting)}</p>\n${body.map((l) => `<p>${escapeHtml(l)}</p>`).join("\n")}\n<p>EduPye</p>`;
  const subjects: Record<string, string> = {
    approve: "Your organisation is approved on EduPye",
    reject: "Your organisation was not approved on EduPye",
    suspend: "Your organisation is suspended on EduPye",
    reinstate: "Your organisation is reinstated on EduPye",
  };
  return { subject: subjects[decision], text, html };
}

export const setInstitutionStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!isId(id)) {
      res.status(400).json({ success: false, message: "Invalid institution ID." });
      return;
    }
    const decision = String(req.body?.decision || "");
    const rule = DECISIONS[decision];
    if (!rule) {
      res.status(400).json({ success: false, message: "decision must be approve, reject, suspend or reinstate." });
      return;
    }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (reason.length > MAX_REASON || (rule.reasonRequired && reason.length < 3)) {
      res.status(400).json({
        success: false,
        message: rule.reasonRequired ? "Give a reason (3–1000 characters); the owner sees it." : "The note must be 1000 characters or fewer.",
      });
      return;
    }
    const expected = req.body?.expectedStatus;
    if (expected !== undefined && !(INSTITUTION_STATUSES as readonly string[]).includes(String(expected))) {
      res.status(400).json({ success: false, message: "Invalid expectedStatus." });
      return;
    }

    const current: any = await Institution.findById(id).select("status").lean();
    if (!current) {
      res.status(404).json({ success: false, message: "Institution not found." });
      return;
    }
    if (expected !== undefined && current.status !== expected) {
      res.status(409).json({ success: false, code: "STALE", message: `This institution is now ${current.status}. Refresh to see the latest state.` });
      return;
    }
    if (!rule.from.includes(current.status)) {
      res.status(409).json({ success: false, message: `A ${current.status} institution cannot be ${rule.verb}.` });
      return;
    }

    const actor = actorOf(req);
    const updated: any = await Institution.findOneAndUpdate(
      { _id: id, status: current.status },
      { $set: { status: rule.to, statusChangedAt: new Date(), statusChangedBy: actor.userId, statusReason: reason || undefined } },
      { returnDocument: "after" }
    )
      .populate("owner", "name displayName fullName email")
      .lean();
    if (!updated) {
      res.status(409).json({ success: false, code: "STALE", message: "Someone else changed this institution meanwhile. Refresh and try again." });
      return;
    }

    void recordAudit({
      action: `admin.institution_${decision}`,
      actor,
      target: { type: "Institution", id },
      details: { from: current.status, to: rule.to, reason: reason || undefined },
    });

    let ownerNotified = false;
    if (updated.owner?.email) {
      try {
        await sendMail({ to: updated.owner.email, ...institutionEmail(updated.owner.displayName || updated.owner.name || "", updated.name, decision, reason) });
        ownerNotified = true;
      } catch (err: any) {
        console.error(`Institution ${decision} e-mail for ${id} was not sent:`, err?.name || "error");
      }
    }

    res.json({
      success: true,
      message: `${updated.name} ${rule.verb}.`,
      data: { _id: id, status: updated.status, ownerNotified },
    });
  } catch (error: any) {
    console.error("Admin institution status change failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not change the institution's status." });
  }
};

// ---------------------------------------------------------------------------
// Researchers
// ---------------------------------------------------------------------------
const RESEARCHER_FILTER = { $or: [{ userType: "researcher" }, { activeRole: "researcher" }, { roles: "researcher" }] };

export const listResearchers = async (req: Request, res: Response): Promise<void> => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 100);
    const status = String(req.query.status || "");
    const { page, limit } = pageParams(req);
    const and: any[] = [RESEARCHER_FILTER];
    if (status) {
      if (!["Active", "Inactive", "Locked", "Archived"].includes(status)) {
        res.status(400).json({ success: false, message: "Unknown status filter." });
        return;
      }
      // Accounts created before the status field existed count as Active.
      and.push(status === "Active" ? { $or: [{ status: "Active" }, { status: { $exists: false } }, { status: null }] } : { status });
    }
    if (q) {
      const rx = new RegExp(escapeRegex(q), "i");
      const profiles = await ResearcherProfile.find({ $or: [{ fullName: rx }, { "academicInfo.institution": rx }, { researchDomains: rx }] })
        .select("userId")
        .limit(500)
        .lean();
      and.push({ $or: [{ name: rx }, { displayName: rx }, { email: rx }, { _id: { $in: profiles.map((p: any) => p.userId) } }] });
    }
    const filter = { $and: and };
    const [users, total] = await Promise.all([
      User.find(filter)
        .select("name displayName fullName email status createdAt lastLogin lastLoginAt userType activeRole")
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      User.countDocuments(filter),
    ]);
    const ids = users.map((u: any) => u._id);
    const [profiles, projects] = await Promise.all([
      ResearcherProfile.find({ userId: { $in: ids } }).select("userId fullName academicInfo.institution academicInfo.currentStatus researchDomains onboardingCompleted").lean(),
      ResearchProject.aggregate([{ $match: { ownerId: { $in: ids } } }, { $group: { _id: "$ownerId", n: { $sum: 1 } } }]),
    ]);
    const profileBy = new Map(profiles.map((p: any) => [String(p.userId), p]));
    const projectsBy = new Map(projects.map((p: any) => [String(p._id), p.n]));

    res.json({
      success: true,
      data: {
        items: users.map((u: any) => {
          const p: any = profileBy.get(String(u._id));
          return {
            _id: String(u._id),
            name: p?.fullName || personName(u),
            email: u.email || "",
            accountStatus: u.status || "Active",
            institution: p?.academicInfo?.institution || "",
            academicStatus: p?.academicInfo?.currentStatus || "",
            domains: (p?.researchDomains || []).slice(0, 5),
            onboardingCompleted: Boolean(p?.onboardingCompleted),
            hasProfile: Boolean(p),
            projects: projectsBy.get(String(u._id)) || 0,
            joinedAt: u.createdAt,
            lastLoginAt: u.lastLoginAt || u.lastLogin || null,
          };
        }),
        total,
        page,
        limit,
      },
    });
  } catch (error: any) {
    console.error("Admin researcher list failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load researchers." });
  }
};

export const getResearcher = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!isId(id)) {
      res.status(400).json({ success: false, message: "Invalid researcher ID." });
      return;
    }
    const user: any = await User.findOne({ _id: id, ...RESEARCHER_FILTER } as any)
      .select("name displayName fullName email status createdAt lastLogin lastLoginAt archivedAt")
      .lean();
    if (!user) {
      res.status(404).json({ success: false, message: "Researcher not found." });
      return;
    }
    const uid = user._id;
    const [profile, ownProjects, sharedProjects, papers, notes, documents] = await Promise.all([
      ResearcherProfile.findOne({ userId: uid })
        .select("fullName location academicInfo researchDomains researchSpecializations researchInterests onboardingCompleted createdAt")
        .lean(),
      ResearchProject.countDocuments({ ownerId: uid }),
      ResearchProject.countDocuments({ "collaborators.researcherId": uid, ownerId: { $ne: uid } }),
      ResearchPaper.countDocuments({ ownerId: uid }),
      ResearchNote.countDocuments({ ownerId: uid }),
      ResearchDocument.countDocuments({ ownerId: uid }),
    ]);
    const p: any = profile;
    res.json({
      success: true,
      data: {
        _id: String(uid),
        name: p?.fullName || personName(user),
        email: user.email || "",
        accountStatus: user.status || "Active",
        archivedAt: user.archivedAt || null,
        joinedAt: user.createdAt,
        lastLoginAt: user.lastLoginAt || user.lastLogin || null,
        profile: p
          ? {
              country: p.location?.country || "",
              state: p.location?.state || "",
              academicStatus: p.academicInfo?.currentStatus || "",
              highestQualification: p.academicInfo?.highestQualification || "",
              institution: p.academicInfo?.institution || "",
              department: p.academicInfo?.department || "",
              domains: p.researchDomains || [],
              specializations: p.researchSpecializations || [],
              interests: p.researchInterests || [],
              onboardingCompleted: Boolean(p.onboardingCompleted),
            }
          : null,
        // Counts only: titles and content of a researcher's work are private.
        activity: { ownProjects, sharedProjects, papers, notes, documents },
      },
    });
  } catch (error: any) {
    console.error("Admin researcher detail failed:", error?.message);
    res.status(500).json({ success: false, message: "Could not load the researcher." });
  }
};

export default { listInstitutions, getInstitution, setInstitutionStatus, listResearchers, getResearcher };
