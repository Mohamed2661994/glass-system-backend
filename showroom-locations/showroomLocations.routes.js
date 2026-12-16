const express = require("express");
const pool = require("../db");
const showroomLocationsService = require("./showroomLocations.service");

function emitLocationsUpdated(req, extra = {}) {
  try {
    const payload = { ...extra, ts: Date.now() };
    const broadcast = req.app?.get("broadcastRealtime");
    if (typeof broadcast === "function") {
      broadcast("data:showroom-locations", payload);
    }
    const io = req.app?.get("io");
    if (io) {
      io.emit("showroom_locations_updated", payload);
    }
  } catch {}
}

function createShowroomLocationsRouter({ authMiddleware }) {
  const router = express.Router();
  router.use(authMiddleware);

  router.get("/zones", async (_req, res) => {
    try {
      const data = await showroomLocationsService.getZonesWithStats(pool);
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS ZONES ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تحميل مناطق المعرض" });
    }
  });

  router.put("/zones/:zoneCode", async (req, res) => {
    try {
      const zone = await showroomLocationsService.upsertZone(pool, {
        zone_code: req.params.zoneCode,
        label: req.body?.label,
        columns_count: req.body?.columns_count,
      });
      emitLocationsUpdated(req, { action: "zone_updated", zone_code: zone.zone_code });
      res.json({ ok: true, zone });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS UPSERT ZONE ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تحديث إعدادات المنطقة" });
    }
  });

  router.get("/column", async (req, res) => {
    try {
      const data = await showroomLocationsService.getColumnItems(pool, {
        zone_code: req.query.zone,
        column_number: req.query.column,
      });
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS COLUMN ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تحميل أصناف العمود" });
    }
  });

  router.get("/active-map", async (_req, res) => {
    try {
      const data = await showroomLocationsService.getActiveLocationsMap(pool);
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS ACTIVE-MAP ERROR:", err);
      res.status(500).json({ error: "فشل تحميل خريطة أماكن المعرض" });
    }
  });

  router.get("/search", async (req, res) => {
    try {
      const items = await showroomLocationsService.searchLocations(pool, {
        q: req.query.q || "",
      });
      res.json({ ok: true, items });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS SEARCH ERROR:", err);
      res.status(500).json({ error: "فشل البحث في أماكن المعرض" });
    }
  });

  router.get("/audit", async (_req, res) => {
    try {
      const data = await showroomLocationsService.getInventoryAuditComparison(pool);
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS AUDIT ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تحميل مقارنة الجرد" });
    }
  });

  router.post("/mark-printed", async (req, res) => {
    try {
      const data = await showroomLocationsService.markSlotsPrinted(pool, {
        ids: req.body?.ids,
      });
      emitLocationsUpdated(req, { action: "printed", ids: req.body?.ids });
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS MARK-PRINTED ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تسجيل طباعة الاستيكرات" });
    }
  });

  router.post("/assign", async (req, res) => {
    try {
      const result = await showroomLocationsService.assignProductToColumn(pool, {
        zone_code: req.body?.zone_code,
        column_number: req.body?.column_number,
        product_id: req.body?.product_id,
        slot_number: req.body?.slot_number || null,
        pattern_label: req.body?.pattern_label || null,
        counted_qty: req.body?.counted_qty,
        notes: req.body?.notes || null,
        user: req.user || null,
      });
      if (!result.already_in_column) {
        emitLocationsUpdated(req, {
          action: "assigned",
          product_id: req.body?.product_id,
          zone_code: result.item?.zone_code,
          column_number: result.item?.column_number,
        });
      }
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS ASSIGN ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تسكين الصنف" });
    }
  });

  router.put("/column/reorder", async (req, res) => {
    try {
      const data = await showroomLocationsService.reorderColumnItems(pool, {
        zone_code: req.body?.zone_code,
        column_number: req.body?.column_number,
        ordered_ids: req.body?.ordered_ids,
      });
      emitLocationsUpdated(req, {
        action: "reordered",
        zone_code: req.body?.zone_code,
        column_number: req.body?.column_number,
      });
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS REORDER ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل إعادة ترتيب العمود" });
    }
  });

  router.put("/:id/move", async (req, res) => {
    try {
      const item = await showroomLocationsService.moveLocationItem(pool, {
        id: req.params.id,
        target_zone_code: req.body?.target_zone_code,
        target_column_number: req.body?.target_column_number,
      });
      emitLocationsUpdated(req, { action: "moved", id: Number(req.params.id) });
      res.json({ ok: true, item });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS MOVE ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل نقل الصنف" });
    }
  });

  router.put("/:id", async (req, res) => {
    try {
      const item = await showroomLocationsService.updateLocationItem(pool, {
        id: req.params.id,
        pattern_label: req.body?.pattern_label,
        counted_qty: req.body?.counted_qty,
        notes: req.body?.notes,
      });
      emitLocationsUpdated(req, { action: "updated", id: Number(req.params.id) });
      res.json({ ok: true, item });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS UPDATE ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل تحديث تمييز الصنف" });
    }
  });

  router.delete("/:id", async (req, res) => {
    try {
      const deleted = await showroomLocationsService.deleteLocationItem(pool, {
        id: req.params.id,
      });
      emitLocationsUpdated(req, { action: "deleted", id: Number(req.params.id) });
      res.json({ ok: true, deleted });
    } catch (err) {
      console.error("SHOWROOM LOCATIONS DELETE ERROR:", err);
      res.status(err.status || 500).json({ error: err.message || "فشل إزالة الصنف من المكان" });
    }
  });

  return router;
}

module.exports = {
  createShowroomLocationsRouter,
};
