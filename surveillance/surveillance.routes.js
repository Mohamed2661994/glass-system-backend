const express = require("express");
const router = express.Router();
const surveillanceService = require("../services/auditSurveillance.service");

/**
 * 🔒 RBAC Check helper for Admin / Owner
 */
function requireAdminOrOwner(req, res, next) {
  const role = req.user && req.user.role ? String(req.user.role).toLowerCase() : "";
  if (role === "admin" || role === "super_admin" || role === "owner" || role === "manager") {
    return next();
  }
  return res.status(403).json({ error: "غير مصرح - خاص بالإدارة والمالك فقط" });
}

/**
 * 1️⃣ GET /api/surveillance/feed
 * Paginated activity feed with multi-criteria filtering
 */
router.get("/feed", requireAdminOrOwner, async (req, res) => {
  try {
    const {
      page = 1,
      limit = 50,
      user_id,
      branch_id,
      action_type,
      entity_type,
      from_date,
      to_date,
      search,
    } = req.query;

    const feed = await surveillanceService.getActivityFeed({
      page,
      limit,
      userId: user_id,
      branchId: branch_id,
      actionType: action_type,
      entityType: entity_type,
      fromDate: from_date,
      toDate: to_date,
      search,
    });

    res.json(feed);
  } catch (err) {
    console.error("Error in /feed:", err.message);
    res.status(500).json({ error: "فشل تحميل سجل الرقابة والأحداث" });
  }
});

/**
 * 2️⃣ GET /api/surveillance/replay/:id
 * Fetch recorded mouse and DOM session replay events
 */
router.get("/replay/:id", requireAdminOrOwner, async (req, res) => {
  try {
    const replay = await surveillanceService.getSessionReplay(req.params.id);
    if (!replay) {
      return res.status(404).json({ error: "تسجيل الجلسة غير موجود" });
    }
    res.json({ success: true, data: replay });
  } catch (err) {
    console.error("Error in /replay/:id:", err.message);
    res.status(500).json({ error: "فشل تحميل تسجيل الجلسة" });
  }
});

/**
 * 3️⃣ GET /api/surveillance/stock-timeline/:productId
 * Fetch granular chronological stock movement timeline
 */
router.get("/stock-timeline/:productId", async (req, res) => {
  try {
    const { warehouse_id, from_date, to_date } = req.query;
    const timeline = await surveillanceService.getProductStockTimeline({
      productId: req.params.productId,
      warehouseId: warehouse_id,
      fromDate: from_date,
      toDate: to_date,
    });

    res.json({ success: true, data: timeline });
  } catch (err) {
    console.error("Error in /stock-timeline:", err.message);
    res.status(500).json({ error: "فشل تحميل تايم لاين حركة الصنف" });
  }
});

/**
 * 4️⃣ POST /api/surveillance/client-event
 * Client UI interaction logger (button clicks, form submits, modal opens)
 */
router.post("/client-event", async (req, res) => {
  try {
    const {
      action_type,
      entity_type,
      entity_id,
      description,
      details,
      has_replay,
      replay_id,
    } = req.body;

    if (!description) {
      return res.status(400).json({ error: "description مطلوب" });
    }

    surveillanceService.logActivity({
      req,
      actionType: action_type || "BUTTON_CLICK",
      entityType: entity_type || "UI",
      entityId: entity_id || null,
      description,
      details: details || {},
      hasReplay: Boolean(has_replay),
      replayId: replay_id || null,
    });

    res.json({ success: true, message: "تم توثيق الحدث بنجاح" });
  } catch (err) {
    // Non-blocking response
    res.json({ success: false, error: err.message });
  }
});

/**
 * 5️⃣ POST /api/surveillance/session-chunk
 * Ingest recorded mouse movement and DOM replay chunk
 */
router.post("/session-chunk", async (req, res) => {
  try {
    const {
      session_id,
      page_url,
      window_width,
      window_height,
      start_time,
      end_time,
      duration_ms,
      events,
    } = req.body;

    if (!session_id || !Array.isArray(events)) {
      return res.status(400).json({ error: "بيانات التسجيل غير مكتملة" });
    }

    const saved = await surveillanceService.saveSessionReplay({
      sessionId: session_id,
      userId: req.user ? req.user.id : null,
      username: req.user ? req.user.username : "guest",
      branchId: req.user ? req.user.branch_id : null,
      pageUrl: page_url,
      windowWidth: window_width,
      windowHeight: window_height,
      startTime: start_time,
      endTime: end_time,
      durationMs: duration_ms,
      eventsPayload: events,
    });

    res.json({ success: true, replay_id: saved.id });
  } catch (err) {
    console.error("Error in /session-chunk:", err.message);
    res.status(500).json({ error: "فشل حفظ تسجيل الجلسة" });
  }
});

/**
 * 6️⃣ GET /api/surveillance/summary
 * Live statistics for Surveillance Dashboard header
 */
router.get("/summary", requireAdminOrOwner, async (req, res) => {
  try {
    const pool = require("../db");
    
    // Today's total actions
    const todayRes = await pool.query(`
      SELECT 
        COUNT(*) as total_today,
        COUNT(DISTINCT user_id) as active_users_today,
        COUNT(CASE WHEN action_type LIKE '%EDIT%' OR action_type LIKE '%DELETE%' OR action_type LIKE '%VOID%' THEN 1 END) as sensitive_actions_today,
        COUNT(CASE WHEN has_replay = TRUE THEN 1 END) as sessions_recorded_today
      FROM audit_logs
      WHERE created_at >= CURRENT_DATE;
    `);

    // Top active users today
    const topUsers = await pool.query(`
      SELECT 
        user_full_name,
        username,
        user_role,
        branch_name,
        COUNT(*) as action_count
      FROM audit_logs
      WHERE created_at >= CURRENT_DATE
      GROUP BY user_full_name, username, user_role, branch_name
      ORDER BY action_count DESC
      LIMIT 5;
    `);

    res.json({
      success: true,
      stats: todayRes.rows[0],
      top_users: topUsers.rows,
    });
  } catch (err) {
    console.error("Error in /summary:", err.message);
    res.status(500).json({ error: "فشل تحميل إحصائيات الرقابة" });
  }
});

module.exports = router;
