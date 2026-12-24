const express = require("express");
const pool = require("../db");
const stockAuditService = require("./stockAudit.service");

function emitAuditUpdated(req, payload = {}, { includeStock = false } = {}) {
  try {
    const data = { ...payload, ts: Date.now() };
    const broadcast = req.app?.get("broadcastRealtime");
    if (typeof broadcast === "function") {
      broadcast("data:stock-audit", data);
      if (includeStock) broadcast("data:stock", data);
    }
    const io = req.app?.get("io");
    if (io) {
      io.emit("stock_audit_updated", data);
      if (includeStock) {
        io.emit("data_changed", { type: "data:stock" });
      }
    }
  } catch {}
}

function createStockAuditRouter({ authMiddleware }) {
  const router = express.Router();
  router.use(authMiddleware);

  router.get("/manufacturers", async (req, res) => {
    try {
      const manufacturers = await stockAuditService.listManufacturersForWarehouse(pool, {
        warehouseId: req.query.warehouse_id || req.user?.branch_id || 1,
        user: req.user,
      });
      res.json({ ok: true, manufacturers });
    } catch (err) {
      console.error("STOCK AUDIT MANUFACTURERS ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تحميل قائمة المصانع" });
    }
  });

  router.get("/sessions", async (req, res) => {
    try {
      const sessions = await stockAuditService.listSessions(pool, {
        warehouseId: req.query.warehouse_id,
        user: req.user,
      });
      res.json({ ok: true, sessions });
    } catch (err) {
      console.error("STOCK AUDIT SESSIONS ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تحميل جلسات الجرد" });
    }
  });

  router.post("/sessions", async (req, res) => {
    try {
      const session = await stockAuditService.createSession(pool, {
        warehouse_id: req.body?.warehouse_id,
        title: req.body?.title,
        scope: req.body?.scope,
        manufacturer: req.body?.manufacturer,
        notes: req.body?.notes,
        user: req.user,
      });
      emitAuditUpdated(req, { action: "session_created", session_id: session.id, warehouse_id: session.warehouse_id });
      res.json({ ok: true, session });
    } catch (err) {
      console.error("STOCK AUDIT CREATE SESSION ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل إنشاء جلسة الجرد" });
    }
  });

  router.get("/sessions/:id/items", async (req, res) => {
    try {
      const data = await stockAuditService.getSessionItems(pool, {
        sessionId: req.params.id,
        status: req.query.status,
        q: req.query.q,
        manufacturer: req.query.manufacturer,
        limit: req.query.limit,
        offset: req.query.offset,
        user: req.user,
      });
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("STOCK AUDIT ITEMS ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تحميل أصناف الجرد" });
    }
  });

  router.post("/sessions/:id/lookup-barcode", async (req, res) => {
    try {
      const data = await stockAuditService.lookupByBarcode(pool, {
        sessionId: req.params.id,
        code: req.body?.code || req.query.code || "",
        user: req.user,
      });
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("STOCK AUDIT BARCODE LOOKUP ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل البحث بالباركود" });
    }
  });

  router.post("/sessions/:id/count", async (req, res) => {
    try {
      const data = await stockAuditService.saveItemCount(pool, {
        sessionId: req.params.id,
        product_id: req.body?.product_id,
        counted_qty: req.body?.counted_qty,
        note: req.body?.note,
        instant_apply: req.body?.instant_apply,
        reason: req.body?.reason,
        user: req.user,
      });
      emitAuditUpdated(
        req,
        { action: "item_counted", session_id: Number(req.params.id), product_id: Number(req.body?.product_id), warehouse_id: data.warehouse_id },
        { includeStock: Boolean(data.item?.applied) },
      );
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("STOCK AUDIT COUNT ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل حفظ عدد الجرد" });
    }
  });

  router.delete("/sessions/:id/items/:productId", async (req, res) => {
    try {
      const data = await stockAuditService.clearItemCount(pool, {
        sessionId: req.params.id,
        productId: req.params.productId,
        user: req.user,
      });
      emitAuditUpdated(req, { action: "item_cleared", session_id: Number(req.params.id), product_id: Number(req.params.productId) });
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("STOCK AUDIT CLEAR COUNT ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل مسح العدّ" });
    }
  });

  router.post("/sessions/:id/apply-item", async (req, res) => {
    try {
      const data = await stockAuditService.applySingleItem(pool, {
        sessionId: req.params.id,
        productId: req.body?.product_id,
        reason: req.body?.reason,
        user: req.user,
      });
      emitAuditUpdated(
        req,
        { action: "item_applied", session_id: Number(req.params.id), product_id: Number(req.body?.product_id), warehouse_id: data.warehouse_id },
        { includeStock: true },
      );
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("STOCK AUDIT APPLY ITEM ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل مطابقة الصنف على المخزون" });
    }
  });

  router.post("/sessions/:id/apply-all", async (req, res) => {
    try {
      const data = await stockAuditService.applyAllPending(pool, {
        sessionId: req.params.id,
        reason: req.body?.reason,
        skipMoved: req.body?.skip_moved !== false,
        user: req.user,
      });
      emitAuditUpdated(
        req,
        { action: "all_applied", session_id: Number(req.params.id), warehouse_id: data.warehouse_id },
        { includeStock: data.applied_count > 0 },
      );
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("STOCK AUDIT APPLY ALL ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل اعتماد فروقات الجرد" });
    }
  });

  router.post("/sessions/:id/close", async (req, res) => {
    try {
      const session = await stockAuditService.setSessionStatus(pool, {
        sessionId: req.params.id,
        status: "closed",
        user: req.user,
      });
      emitAuditUpdated(req, { action: "session_closed", session_id: session.id, warehouse_id: session.warehouse_id });
      res.json({ ok: true, session });
    } catch (err) {
      console.error("STOCK AUDIT CLOSE ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل إغلاق جلسة الجرد" });
    }
  });

  router.post("/sessions/:id/reopen", async (req, res) => {
    try {
      const session = await stockAuditService.setSessionStatus(pool, {
        sessionId: req.params.id,
        status: "open",
        user: req.user,
      });
      emitAuditUpdated(req, { action: "session_reopened", session_id: session.id, warehouse_id: session.warehouse_id });
      res.json({ ok: true, session });
    } catch (err) {
      console.error("STOCK AUDIT REOPEN ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل إعادة فتح جلسة الجرد" });
    }
  });

  return router;
}

module.exports = {
  createStockAuditRouter,
};
