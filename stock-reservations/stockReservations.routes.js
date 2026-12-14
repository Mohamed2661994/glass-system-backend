const express = require("express");
const pool = require("../db");
const stockReservationsService = require("./stockReservations.service");

function emitReservationsUpdated(req, extra = {}) {
  try {
    const payload = { ...extra, ts: Date.now() };
    const broadcast = req.app?.get("broadcastRealtime");
    if (typeof broadcast === "function") {
      broadcast("data:stock-reservations", payload);
    }
    const io = req.app?.get("io");
    if (io) {
      io.emit("stock_reservations_updated", payload);
    }
  } catch {}
}

function createStockReservationsRouter({ authMiddleware }) {
  const router = express.Router();

  // Active reservations summary grouped by product_id (fast lookup for POS & /products)
  router.get("/active-map", authMiddleware, async (req, res) => {
    try {
      const warehouseId = req.query.warehouse_id || "all";
      const result = await stockReservationsService.getActiveReservationsMap(pool, warehouseId);
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error("STOCK RESERVATIONS ACTIVE-MAP ERROR:", err);
      res.status(500).json({ error: "فشل تحميل خريطة حجوزات الستوك" });
    }
  });

  // Per-product availability across branches (actual stock, reserved, free stock)
  router.get("/product/:productId/availability", authMiddleware, async (req, res) => {
    try {
      const productId = Number(req.params.productId);
      if (!Number.isInteger(productId) || productId <= 0) {
        return res.status(400).json({ error: "رقم الصنف غير صحيح" });
      }
      const [showroom, warehouse, mapRes] = await Promise.all([
        stockReservationsService.getProductStockAndReserved(pool, productId, 1),
        stockReservationsService.getProductStockAndReserved(pool, productId, 2),
        stockReservationsService.getActiveReservationsMap(pool, "all"),
      ]);
      res.json({
        ok: true,
        product_id: productId,
        byWarehouse: { 1: showroom, 2: warehouse },
        reservations: mapRes.byProduct[productId]?.reservations || [],
      });
    } catch (err) {
      console.error("STOCK RESERVATION AVAILABILITY ERROR:", err);
      res.status(500).json({ error: "فشل تحميل تفاصيل الرصيد المحجوز" });
    }
  });

  // Full list + summary for /stock-reservations page
  router.get("/", authMiddleware, async (req, res) => {
    try {
      const result = await stockReservationsService.listReservations(pool, {
        status: req.query.status || "active",
        warehouse_id: req.query.warehouse_id || "all",
        product_id: req.query.product_id || null,
        search: req.query.search || "",
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error("LIST STOCK RESERVATIONS ERROR:", err);
      res.status(500).json({ error: "فشل تحميل قائمة الحجوزات" });
    }
  });

  // Create new stock reservation (open to authenticated branch users)
  router.post("/", authMiddleware, async (req, res) => {
    try {
      const result = await stockReservationsService.createReservation(pool, req.body, req.user);
      emitReservationsUpdated(req, { action: "created", product_id: result.reservation?.product_id });
      res.status(201).json({
        ok: true,
        message: "تم تسجيل حجز الستوك بنجاح",
        ...result,
      });
    } catch (err) {
      console.error("CREATE STOCK RESERVATION ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل إنشاء الحجز" });
    }
  });

  // Edit active reservation
  router.put("/:id", authMiddleware, async (req, res) => {
    try {
      const result = await stockReservationsService.updateReservation(
        pool,
        req.params.id,
        req.body,
        req.user,
      );
      emitReservationsUpdated(req, { action: "updated", id: Number(req.params.id) });
      res.json({
        ok: true,
        message: "تم تحديث بيانات الحجز بنجاح",
        ...result,
      });
    } catch (err) {
      console.error("UPDATE STOCK RESERVATION ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تحديث الحجز" });
    }
  });

  // Release (partial / cancel / fulfill)
  router.post("/:id/release", authMiddleware, async (req, res) => {
    try {
      const result = await stockReservationsService.releaseReservation(
        pool,
        req.params.id,
        req.body || {},
        req.user,
      );
      emitReservationsUpdated(req, { action: "released", id: Number(req.params.id) });
      res.json({
        ok: true,
        message:
          req.body?.mode === "fulfill"
            ? "تم تأكيد تسليم الحجز بنجاح"
            : "تم فك / تحديث الحجز بنجاح",
        ...result,
      });
    } catch (err) {
      console.error("RELEASE STOCK RESERVATION ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل فك الحجز" });
    }
  });

  return router;
}

module.exports = { createStockReservationsRouter };
