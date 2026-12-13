/**
 * Payment helpers shared by the manual bank / UPI workflow and provider financials.
 *
 * The former simulated gateway (order creation, HMAC signatures, webhooks and
 * instalment orders) has been removed. Course and tuition payments now go through
 * manual_payment_service.ts and are verified by the separate admin application.
 */
import mongoose from "mongoose";
import CoursePaymentPlan from "../models/CoursePaymentPlan";
import FinancialLedger from "../models/FinancialLedger";

// Configurable Revenue Sharing Engine (default 80% provider, 20% platform)
const DEFAULT_PROVIDER_SHARE_PCT = 80;
const DEFAULT_PLATFORM_SHARE_PCT = 20;

export interface RevenueShareSplit {
  grossAmount: number;
  providerShare: number;
  platformShare: number;
  providerSharePercentage: number;
  platformSharePercentage: number;
}

/**
 * Calculates provider and platform revenue share in accordance with business rules.
 * Keeps fee deductions and tax policies decoupled until officially confirmed.
 */
export const calculateRevenueShare = (
  grossAmount: number,
  providerPct: number = DEFAULT_PROVIDER_SHARE_PCT
): RevenueShareSplit => {
  const safeGross = Math.max(0, Number(grossAmount) || 0);
  const safeProviderPct = Math.min(100, Math.max(0, providerPct));
  const safePlatformPct = 100 - safeProviderPct;

  const providerShare = Number(((safeGross * safeProviderPct) / 100).toFixed(2));
  const platformShare = Number((safeGross - providerShare).toFixed(2));

  return {
    grossAmount: safeGross,
    providerShare,
    platformShare,
    providerSharePercentage: safeProviderPct,
    platformSharePercentage: safePlatformPct,
  };
};


/**
 * Provider Financial Dashboard Analytics:
 * Aggregates gross revenue, provider earnings (80%), platform commission (20%),
 * pending settlements, instalment collections, and transaction history.
 */
export const getProviderFinancialSummary = async (providerId: string) => {
  const providerObjectId = new mongoose.Types.ObjectId(providerId);

  // Aggregate all successful ledger entries for this provider
  const transactions = await FinancialLedger.find({
    provider: providerObjectId,
    paymentStatus: "success",
  })
    .populate({
      path: "course",
      select: "title thumbnail slug price",
    })
    .populate({
      path: "learner",
      select: "name email",
    })
    .sort({ createdAt: -1 });

  let totalGrossRevenue = 0;
  let totalProviderEarnings = 0;
  let totalPlatformCommission = 0;
  let pendingSettlements = 0;
  let settledEarnings = 0;
  let totalInstalmentPaymentsCount = 0;
  let fullPaymentsCount = 0;

  for (const tx of transactions) {
    totalGrossRevenue += tx.grossAmount || 0;
    totalProviderEarnings += tx.providerShare || 0;
    totalPlatformCommission += tx.platformShare || 0;

    if (tx.settlementStatus === "pending") {
      pendingSettlements += tx.providerShare || 0;
    } else if (tx.settlementStatus === "settled") {
      settledEarnings += tx.providerShare || 0;
    }

    if (tx.instalmentNumber > 0) {
      totalInstalmentPaymentsCount += 1;
    } else {
      fullPaymentsCount += 1;
    }
  }

  // Active payment plans breakdown
  const activePlansCount = await CoursePaymentPlan.countDocuments({
    status: "active",
    planType: "instalment",
  });

  return {
    summary: {
      totalGrossRevenue: Number(totalGrossRevenue.toFixed(2)),
      totalProviderEarnings: Number(totalProviderEarnings.toFixed(2)),
      totalPlatformCommission: Number(totalPlatformCommission.toFixed(2)),
      pendingSettlements: Number(pendingSettlements.toFixed(2)),
      settledEarnings: Number(settledEarnings.toFixed(2)),
      totalTransactions: transactions.length,
      fullPaymentsCount,
      totalInstalmentPaymentsCount,
      activeInstalmentPlansCount: activePlansCount,
      revenueShareRule: "80% Course Provider / 20% EduPye Platform",
    },
    transactions: transactions.slice(0, 50),
  };
};
