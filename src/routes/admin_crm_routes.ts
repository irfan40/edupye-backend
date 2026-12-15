import { Router } from "express";
import adminCrmController from "../controllers/admin_crm_controller";
import { requireAdminOrSuperAdmin, requireModule, ADMIN_MODULES } from "../middlewares/admin_module_middleware";

const router = Router();
// S-04: module permission enforced on the server.
router.use(requireModule(ADMIN_MODULES.ACMASO, ADMIN_MODULES.CUREMASO));

// Parties (Customers, Suppliers, CRM Leads)
router.get("/parties", requireAdminOrSuperAdmin, adminCrmController.getParties);
router.post("/parties", requireAdminOrSuperAdmin, adminCrmController.createParty);
router.put("/parties/:id", requireAdminOrSuperAdmin, adminCrmController.updateParty);
router.delete("/parties/:id", requireAdminOrSuperAdmin, adminCrmController.deleteParty);

// Sales Quotes
router.get("/sales-quotes", requireAdminOrSuperAdmin, adminCrmController.getSalesQuotes);
router.post("/sales-quotes", requireAdminOrSuperAdmin, adminCrmController.createSalesQuote);
router.put("/sales-quotes/:id", requireAdminOrSuperAdmin, adminCrmController.updateSalesQuote);
router.post("/sales-quotes/:id/convert", requireAdminOrSuperAdmin, adminCrmController.convertQuoteToInvoice);
router.delete("/sales-quotes/:id", requireAdminOrSuperAdmin, adminCrmController.deleteSalesQuote);

// Chart of Accounts
router.get("/accounts", requireAdminOrSuperAdmin, adminCrmController.getAccounts);
router.post("/accounts", requireAdminOrSuperAdmin, adminCrmController.createAccount);
router.put("/accounts/:id", requireAdminOrSuperAdmin, adminCrmController.updateAccount);
router.delete("/accounts/:id", requireAdminOrSuperAdmin, adminCrmController.deleteAccount);

export default router;

