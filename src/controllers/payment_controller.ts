import { Request, Response } from "express";
import { getProviderFinancialSummary } from "../services/payment_service";

export const getProviderFinancialsController = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const providerId = req.user?._id?.toString();
    if (!providerId) {
      res.status(401).json({ success: false, message: "Authentication required" });
      return;
    }

    const financials = await getProviderFinancialSummary(providerId);
    res.status(200).json({
      success: true,
      data: financials,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: err.message || "Failed to retrieve provider financials",
    });
  }
};
