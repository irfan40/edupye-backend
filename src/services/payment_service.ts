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

