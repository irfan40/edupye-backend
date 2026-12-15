/**
 * D-4: fees for Academy programmes (batches).
 *
 * Enrolment is never blocked by fees: students are admitted into a batch and fees are collected afterwards.
 * A programme is "paid" when a fee structure linked to it has an amount above zero. An enrolled student is
 * listed as "fee not recorded" when no fee payment (Paid or Partial, amount above zero) exists for that
 * student and programme, and no Admin has waived the fee for them.
 */
import mongoose from "mongoose";
import TuitionProgram from "../models/TuitionProgram";
import AcademyFeeStructure from "../models/AcademyFeeStructure";
import AcademyFeePayment from "../models/AcademyFeePayment";
import User from "../models/User";
import { zonedParts, zonedTimeToUtc } from "../utils/timezone";

export interface FeeNotRecordedItem {
  programId: string;
  programTitle: string;
  programCode: string;
  studentId: string;
  studentName: string;
  studentCode: string;
  email: string;
  fee: { amount: number; billingType: string; title: string };
}

/** Paid programmes (not archived) and the fee each one charges (the largest linked fee structure). */
async function paidProgrammes() {
  const structures = await AcademyFeeStructure.find({ programId: { $ne: null }, amount: { $gt: 0 } })
    .select("programId amount billingType title")
    .lean();
  const feeByProgram = new Map<string, { amount: number; billingType: string; title: string }>();
  for (const st of structures as any[]) {
    const key = String(st.programId);
    const prev = feeByProgram.get(key);
    if (!prev || st.amount > prev.amount) feeByProgram.set(key, { amount: st.amount, billingType: st.billingType, title: st.title });
  }
  if (feeByProgram.size === 0) return { programs: [] as any[], feeByProgram };
  const programs = await TuitionProgram.find({
    _id: { $in: Array.from(feeByProgram.keys()).map((k) => new mongoose.Types.ObjectId(k)) },
    status: { $ne: "archived" },
  })
    .select("title code enrolledStudentIds feeWaivers")
    .lean();
  return { programs: programs as any[], feeByProgram };
}

/** Enrolled students of paid programmes who have no fee recorded and no waiver. */
export async function listFeesNotRecorded(): Promise<FeeNotRecordedItem[]> {
  const { programs, feeByProgram } = await paidProgrammes();
  if (programs.length === 0) return [];

  const paidPairs = await AcademyFeePayment.aggregate([
    {
      $match: {
        programId: { $in: programs.map((p) => p._id) },
        status: { $in: ["Paid", "Partial"] },
        amountPaid: { $gt: 0 },
      },
    },
    { $group: { _id: { programId: "$programId", studentId: "$studentId" } } },
  ]);
  const paid = new Set(paidPairs.map((x: any) => `${x._id.programId}|${x._id.studentId}`));

  const missing: Array<{ program: any; studentId: string }> = [];
  for (const program of programs) {
    const waived = new Set((program.feeWaivers || []).map((w: any) => String(w.studentId)));
    for (const sid of program.enrolledStudentIds || []) {
      const studentId = String(sid);
      if (!paid.has(`${program._id}|${studentId}`) && !waived.has(studentId)) missing.push({ program, studentId });
    }
  }
  if (missing.length === 0) return [];

  const users = await User.find({ _id: { $in: Array.from(new Set(missing.map((m) => m.studentId))) } })
    .select("name displayName email studentCode")
    .lean();
  const byId = new Map(users.map((u: any) => [String(u._id), u]));

  return missing
    .filter((m) => byId.has(m.studentId)) // accounts that no longer exist are not shown
    .map(({ program, studentId }) => {
      const u: any = byId.get(studentId);
      return {
        programId: String(program._id),
        programTitle: program.title,
        programCode: program.code,
        studentId,
        studentName: u.displayName || u.name || u.email,
        studentCode: u.studentCode || "",
        email: u.email || "",
        fee: feeByProgram.get(String(program._id))!,
      };
    })
    .sort((a, b) => a.programTitle.localeCompare(b.programTitle) || a.studentName.localeCompare(b.studentName));
}

export async function countFeesNotRecorded(): Promise<number> {
  return (await listFeesNotRecorded()).length;
}

// ---------------------------------------------------------------------------
// Fee defaulters, computed from real fee structures and recorded payments
// ---------------------------------------------------------------------------

const ACADEMY_TZ = "Asia/Kolkata";
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAY_MS = 86_400_000;

/** "December 2026": the current month in India time (default label for a fee receipt). */
export function currentAcademyMonthLabel(now = new Date()): string {
  const p = zonedParts(now, ACADEMY_TZ);
  return `${MONTHS[p.month - 1]} ${p.year}`;
}

export interface FeeDefaulterItem {
  studentId: string;
  studentCode: string;
  studentName: string;
  email: string;
  phone: string | null;
  /** No parent or guardian details are stored for students yet. */
  parentName: string | null;
  parentPhone: string | null;
  classGrade: string | null;
  programId: string;
  programTitle: string;
  /** What is owed: the month for monthly fees, otherwise the fee's title. */
  overdueMonth: string;
  overdueAmount: number;
  /** Days since the amount fell due; null when no due date can be worked out. */
  daysOverdue: number | null;
  status: "Partial" | "Pending";
}

/**
 * Students in paid programmes who owe money in the given academic session. Waived students and archived
 * programmes are excluded. Fee payments do not record which month they cover, so:
 *  - Monthly fee: owed = this month's fee minus what was paid this calendar month (India time), plus the
 *    unpaid balance left on earlier part-payments; due from the 1st of the month.
 *  - One-Time / Per-Session Package: owed = fee minus everything paid for the programme this session.
 */
export async function listFeeDefaulters(session: string, now = new Date()): Promise<FeeDefaulterItem[]> {
  const structures = await AcademyFeeStructure.find({ programId: { $ne: null }, amount: { $gt: 0 }, session })
    .select("programId amount billingType title className")
    .lean();
  if (structures.length === 0) return [];
  const feeByProgram = new Map<string, any>();
  for (const st of structures as any[]) {
    const key = String(st.programId);
    const prev = feeByProgram.get(key);
    if (!prev || st.amount > prev.amount) feeByProgram.set(key, st);
  }

  const programs = (await TuitionProgram.find({
    _id: { $in: Array.from(feeByProgram.keys()).map((k) => new mongoose.Types.ObjectId(k)) },
    status: { $ne: "archived" },
  })
    .select("title grade startDate enrolledStudentIds feeWaivers")
    .lean()) as any[];
  if (programs.length === 0) return [];

  const payments = (await AcademyFeePayment.find({
    programId: { $in: programs.map((p) => p._id) },
    session,
    status: { $in: ["Paid", "Partial"] },
  })
    .select("programId studentId amountPaid balance status paidAt")
    .lean()) as any[];
  const paymentsByPair = new Map<string, any[]>();
  for (const p of payments) {
    const key = `${p.programId}|${p.studentId}`;
    if (!paymentsByPair.has(key)) paymentsByPair.set(key, []);
    paymentsByPair.get(key)!.push(p);
  }

  const today = zonedParts(now, ACADEMY_TZ);
  const monthStart = zonedTimeToUtc(today.year, today.month, 1, 0, 0, ACADEMY_TZ);
  const thisMonthLabel = `${MONTHS[today.month - 1]} ${today.year}`;
  const daysSince = (d: Date) => Math.max(0, Math.floor((now.getTime() - new Date(d).getTime()) / DAY_MS));

  const owed: Array<Omit<FeeDefaulterItem, "studentCode" | "studentName" | "email" | "phone">> = [];
  for (const program of programs) {
    const fee = feeByProgram.get(String(program._id));
    const waived = new Set((program.feeWaivers || []).map((w: any) => String(w.studentId)));
    for (const sid of program.enrolledStudentIds || []) {
      const studentId = String(sid);
      if (waived.has(studentId)) continue;
      const mine = paymentsByPair.get(`${program._id}|${studentId}`) || [];
      let amount = 0;
      let label = fee.title;
      let days: number | null = null;
      let anyPaid = false;

      if (fee.billingType === "Monthly") {
        const paidThisMonth = mine.filter((p) => new Date(p.paidAt) >= monthStart).reduce((s, p) => s + (p.amountPaid || 0), 0);
        const dueNow = Math.max(0, fee.amount - paidThisMonth);
        const older = mine.filter((p) => new Date(p.paidAt) < monthStart && p.status === "Partial" && p.balance > 0);
        const olderBalance = older.reduce((s, p) => s + p.balance, 0);
        amount = dueNow + olderBalance;
        anyPaid = paidThisMonth > 0 || older.length > 0;
        if (olderBalance > 0) {
          const oldest = older.reduce((a, b) => (new Date(a.paidAt) < new Date(b.paidAt) ? a : b));
          const p = zonedParts(new Date(oldest.paidAt), ACADEMY_TZ);
          label = dueNow > 0 ? `${MONTHS[p.month - 1]} ${p.year} – ${thisMonthLabel}` : `${MONTHS[p.month - 1]} ${p.year}`;
          days = daysSince(oldest.paidAt);
        } else {
          label = thisMonthLabel;
          days = daysSince(monthStart);
        }
      } else {
        const paid = mine.reduce((s, p) => s + (p.amountPaid || 0), 0);
        amount = Math.max(0, fee.amount - paid);
        anyPaid = paid > 0;
        days = program.startDate && new Date(program.startDate) <= now ? daysSince(program.startDate) : null;
      }

      if (amount > 0) {
        owed.push({
          studentId,
          parentName: null,
          parentPhone: null,
          classGrade: program.grade || fee.className || null,
          programId: String(program._id),
          programTitle: program.title,
          overdueMonth: label,
          overdueAmount: amount,
          daysOverdue: days,
          status: anyPaid ? "Partial" : "Pending",
        });
      }
    }
  }
  if (owed.length === 0) return [];

  const users = await User.find({ _id: { $in: Array.from(new Set(owed.map((o) => o.studentId))) } })
    .select("name displayName email phone studentCode")
    .lean();
  const byId = new Map(users.map((u: any) => [String(u._id), u]));
  return owed
    .filter((o) => byId.has(o.studentId))
    .map((o) => {
      const u: any = byId.get(o.studentId);
      return {
        ...o,
        studentCode: u.studentCode || "",
        studentName: u.displayName || u.name || u.email,
        email: u.email || "",
        phone: u.phone || null,
      };
    })
    .sort((a, b) => (b.daysOverdue ?? -1) - (a.daysOverdue ?? -1) || a.studentName.localeCompare(b.studentName));
}
