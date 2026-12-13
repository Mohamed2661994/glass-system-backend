const express = require("express");
const router = express.Router();
const multer = require("multer");
const rateLimit = require("express-rate-limit");
const controller = require("./debts.controller");
const warehouseRentsController = require("./warehouseRents.controller");
const capitalInvestorsController = require("./capitalInvestors.controller");

const rentAttachmentUploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: "تم تجاوز الحد المسموح لرفع المرفقات، يرجى الانتظار دقيقة.",
  },
});

const rentAttachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 10,
  },
});

/**
 * Middleware: Strictly restrict Debts & Personal Liabilities access to Administrators
 */
function requireAdmin(req, res, next) {
  const user = req.user;
  const isAllowed =
    user &&
    (Number(user.id) === 7 ||
      Number(user.id) === 11 ||
      user.role === "admin" ||
      user.username === "خالد");
  if (!isAllowed) {
    return res.status(403).json({ error: "غير مصرح لك بالوصول لإدارة المديونيات (خاص بالإدارة فقط)" });
  }
  next();
}

// Public / Cash Out Lookup (Accessible to all authenticated users for treasury payment selector)
router.get("/active-list", controller.getActiveList);

// All debts management routes require admin
router.use(requireAdmin);

// 0. Unified Fast Bootstrap (All page sections in 1 parallel request)
router.get("/bootstrap", controller.getBootstrap);

// 1. KPI & Dashboard Summary
router.get("/summary", controller.getSummary);

// 2. Upcoming & Overdue Installments Timeline
router.get("/upcoming", controller.getUpcoming);

// 2.5 Warehouse Rents Management (MUST be registered before /:id!)
router.get("/rents/summary", warehouseRentsController.getSummary);
router.delete("/rents/payments/:paymentId", warehouseRentsController.deleteRentPayment);
router.get("/rents", warehouseRentsController.getRents);
router.post("/rents", warehouseRentsController.createRent);
router.get("/rents/:id", warehouseRentsController.getRentById);
router.put("/rents/:id", warehouseRentsController.updateRent);
router.delete("/rents/:id", warehouseRentsController.deleteRent);
router.post("/rents/:id/pay", warehouseRentsController.payRent);
router.post("/rents/:id/apply-increase", warehouseRentsController.applyAnnualIncrease);
router.get("/rents/:id/attachments", warehouseRentsController.getRentAttachments);
router.post(
  "/rents/:id/attachments",
  rentAttachmentUploadLimiter,
  (req, res, next) => {
    rentAttachmentUpload.fields([
      { name: "files", maxCount: 10 },
      { name: "file", maxCount: 1 },
    ])(req, res, (err) => {
      if (err) {
        return res.status(400).json({
          error:
            err.code === "LIMIT_FILE_SIZE"
              ? "حجم الصورة يتجاوز الحد الأقصى المسموح (10 ميجابايت)"
              : err.message || "خطأ في استلام الملفات",
        });
      }
      next();
    });
  },
  warehouseRentsController.uploadRentAttachments,
);
router.get("/rents/:id/attachments/:attId/file", warehouseRentsController.getRentAttachmentFile);
router.delete("/rents/:id/attachments/:attId", warehouseRentsController.deleteRentAttachment);

// 2.6 Operating Capital / Investors Management (MUST be registered before /:id!)
router.get("/investors/summary", capitalInvestorsController.getSummary);
router.delete("/investors/transactions/:txId", capitalInvestorsController.deleteTransaction);
router.get("/investors", capitalInvestorsController.getInvestors);
router.post("/investors", capitalInvestorsController.createInvestor);
router.put("/investors/:id", capitalInvestorsController.updateInvestor);
router.delete("/investors/:id", capitalInvestorsController.deleteInvestor);
router.post("/investors/:id/deposit", capitalInvestorsController.depositCapital);
router.post("/investors/:id/close-cycle", capitalInvestorsController.closeProfitCycle);
router.post("/investors/:id/profit", capitalInvestorsController.recordProfit);
router.post("/investors/:id/withdraw", capitalInvestorsController.withdrawPrincipal);

// 3. Debts CRUD
router.get("/", controller.getDebts);
router.post("/", controller.createDebt);
router.get("/:id", controller.getDebtById);
router.put("/:id/installments/schedule", controller.updateDebtInstallmentsSchedule);
router.put("/:id", controller.updateDebt);
router.delete("/:id", controller.deleteDebt);

// 4. Installments Actions
router.put("/installments/:id", controller.updateInstallment);
router.delete("/installments/:id", controller.deleteInstallment);
router.post("/installments/:id/pay", controller.payInstallment);
router.post("/installments/:id/unpay", controller.unpayInstallment);

// 5. Payment Transactions Log Actions
router.get("/installments/:id/payments", controller.getInstallmentPayments);
router.put("/payments/:id", controller.updatePaymentTransaction);
router.delete("/payments/:id", controller.deletePaymentTransaction);

module.exports = router;

