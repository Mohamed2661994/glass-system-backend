const express = require("express");
const pool = require("../db");
const clearanceService = require("./clearance.service");

function createClearanceRouter({ authMiddleware }) {
  const router = express.Router();

  const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "غير مصرح — يتطلب صلاحيات الإدارة (Admin)" });
    }
    next();
  };

  // POS active offers map (any authenticated user: cashiers + admins)
  router.get("/active-map", authMiddleware, async (req, res) => {
    try {
      const branchId = Number(req.query.branch_id || req.user?.branch_id || 1);
      const map = await clearanceService.getActiveOffersMap(pool, branchId);
      res.json({ branch_id: branchId, offers: map });
    } catch (err) {
      console.error("CLEARANCE ACTIVE-MAP ERROR:", err);
      res.status(500).json({ error: "فشل تحميل عروض التصفية النشطة" });
    }
  });

  // Dead / Slow Stock Radar (admin only)
  router.get("/radar", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const data = await clearanceService.getDeadStockRadar(pool, {
        branchId: Number(req.query.branch_id || 1),
        minDays: req.query.min_days || 90,
        search: req.query.search || "",
        manufacturer: req.query.manufacturer || "all",
        limit: Number(req.query.limit || 120),
      });
      res.json(data);
    } catch (err) {
      console.error("CLEARANCE RADAR ERROR:", err);
      res.status(500).json({ error: "فشل تحميل رادار الرواكد" });
    }
  });

  // List active & historical offers (admin only)
  router.get("/offers", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const offers = await clearanceService.listClearanceOffers(pool, {
        branchId: req.query.branch_id ? Number(req.query.branch_id) : null,
        activeOnly: String(req.query.active_only || "").toLowerCase() === "true",
      });
      res.json({ offers });
    } catch (err) {
      console.error("CLEARANCE LIST OFFERS ERROR:", err);
      res.status(500).json({ error: "فشل تحميل عروض التصفية" });
    }
  });

  // Create or replace active clearance offer for (product_id, branch_id) (admin only)
  router.post("/offers", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const offer = await clearanceService.createOrReplaceOffer(
        pool,
        req.body || {},
        req.user,
        req.app.get("io"),
      );
      res.status(201).json({ success: true, offer });
    } catch (err) {
      console.error("CLEARANCE CREATE OFFER ERROR:", err);
      res.status(err.statusCode || 500).json({
        error: err.message || "فشل حفظ عرض التصفية",
        code: err.code,
        unit_cost: err.unit_cost,
        min_offer_price: err.min_offer_price,
      });
    }
  });

  // Toggle offer active/inactive (admin only)
  router.patch("/offers/:id/toggle", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const offerId = Number(req.params.id);
      const nextActive = req.body?.is_active !== false;
      const offer = await clearanceService.toggleClearanceOffer(
        pool,
        offerId,
        nextActive,
        req.app.get("io"),
      );
      res.json({ success: true, offer });
    } catch (err) {
      console.error("CLEARANCE TOGGLE OFFER ERROR:", err);
      res.status(err.statusCode || 500).json({ error: err.message || "فشل تحديث حالة العرض" });
    }
  });

  // Liquidation & Staff Commission Report (admin only)
  router.get("/report", authMiddleware, requireAdmin, async (req, res) => {
    try {
      const data = await clearanceService.getClearanceLiquidationReport(pool, {
        branchId: req.query.branch_id ? Number(req.query.branch_id) : null,
        from: req.query.from || null,
        to: req.query.to || null,
      });
      res.json(data);
    } catch (err) {
      console.error("CLEARANCE REPORT ERROR:", err);
      res.status(500).json({ error: "فشل تحميل تقرير تسييل التصفية" });
    }
  });

  return router;
}

module.exports = { createClearanceRouter };
