const pool = require("../db");

/**
 * 🛡️ Enterprise Surveillance & Audit Logging Service
 * ─────────────────────────────────────────────────────────────
 * Fully isolated, non-blocking sidecar telemetry architecture.
 * Guarantees ZERO latency overhead, ZERO database locks, and ZERO impact on core ERP flows.
 */

let ioInstance = null;

function setSocketIO(io) {
  ioInstance = io;
}

/**
 * Parse clean device info from User-Agent
 */
function parseDeviceInfo(userAgent = "") {
  if (!userAgent) return "جهاز غير معروف";
  
  let os = "نظام غير معروف";
  if (/windows/i.test(userAgent)) os = "كمبيوتر (Windows)";
  else if (/macintosh|mac os x/i.test(userAgent)) os = "كمبيوتر (Mac)";
  else if (/android/i.test(userAgent)) os = "هاتف (Android)";
  else if (/iphone|ipad|ipod/i.test(userAgent)) os = "هاتف (iOS/iPhone)";
  else if (/linux/i.test(userAgent)) os = "نظام (Linux)";

  let browser = "متصفح";
  if (/chrome|crios/i.test(userAgent) && !/edg/i.test(userAgent)) browser = "Chrome";
  else if (/edg/i.test(userAgent)) browser = "Edge";
  else if (/safari/i.test(userAgent) && !/chrome/i.test(userAgent)) browser = "Safari";
  else if (/firefox|fxios/i.test(userAgent)) browser = "Firefox";

  return `${os} • ${browser}`;
}

/**
 * Extract clean IP address
 */
function extractIpAddress(req) {
  if (!req) return null;
  const forwarded = req.headers && (req.headers["x-forwarded-for"] || req.headers["x-real-ip"]);
  if (forwarded) {
    return String(forwarded).split(",")[0].trim();
  }
  return req.ip || (req.socket && req.socket.remoteAddress) || null;
}

/**
 * 🚀 Non-Blocking Fire-and-Forget Activity Logger
 */
function logActivity({
  req = null,
  userId = null,
  username = null,
  userFullName = null,
  userRole = null,
  branchId = null,
  branchName = null,
  actionType = "ACTION",
  entityType = null,
  entityId = null,
  description = "",
  details = {},
  hasReplay = false,
  replayId = null,
} = {}) {
  // Asynchronously execute in next event loop tick so the HTTP request completes instantly
  setImmediate(async () => {
    try {
      // Auto-extract from req.user if provided
      let uId = userId;
      let uName = username;
      let uFullName = userFullName;
      let uRole = userRole;
      let bId = branchId;
      let bName = branchName;

      if (req && req.user) {
        if (!uId) uId = req.user.id;
        if (!uName) uName = req.user.username;
        if (!uFullName) uFullName = req.user.full_name || req.user.username;
        if (!uRole) uRole = req.user.role;
        if (!bId) bId = req.user.branch_id;
      }

      if (bId && !bName) {
        bName = Number(bId) === 1 ? "فرع المعرض (قطاعي)" : Number(bId) === 2 ? "المخزن الرئيسي (جملة)" : `فرع #${bId}`;
      }

      const ipAddress = extractIpAddress(req);
      const deviceInfo = parseDeviceInfo(req && req.headers ? req.headers["user-agent"] : "");

      const insertQuery = `
        INSERT INTO audit_logs (
          created_at,
          user_id,
          username,
          user_full_name,
          user_role,
          branch_id,
          branch_name,
          action_type,
          entity_type,
          entity_id,
          description,
          details,
          ip_address,
          device_info,
          has_replay,
          replay_id
        ) VALUES (
          NOW(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15
        ) RETURNING *;
      `;

      const values = [
        uId,
        uName,
        uFullName || uName || "غير محدد",
        uRole || "user",
        bId,
        bName,
        actionType,
        entityType,
        entityId ? String(entityId) : null,
        description,
        JSON.stringify(details || {}),
        ipAddress,
        deviceInfo,
        Boolean(hasReplay),
        replayId ? Number(replayId) : null,
      ];

      const res = await pool.query(insertQuery, values);
      const insertedLog = res.rows[0];

      // Broadcast live event via Socket.IO if connected
      if (ioInstance && insertedLog) {
        try {
          ioInstance.emit("surveillance:new_activity", insertedLog);
        } catch (sErr) {
          // ignore socket broadcast errors
        }
      }
    } catch (err) {
      console.error("⚠️ [Surveillance Logger Error - Non-Blocking]:", err.message);
    }
  });
}

/**
 * 💾 Ingest and Save Compressed Session Replay Chunk
 */
async function saveSessionReplay({
  sessionId,
  userId = null,
  username = null,
  branchId = null,
  pageUrl = "",
  windowWidth = 1920,
  windowHeight = 1080,
  startTime = null,
  endTime = null,
  durationMs = 0,
  eventsPayload = [],
} = {}) {
  try {
    const eventsArray = Array.isArray(eventsPayload) ? eventsPayload : [];
    const eventsCount = eventsArray.length;

    const query = `
      INSERT INTO audit_session_replays (
        session_id,
        user_id,
        username,
        branch_id,
        page_url,
        window_width,
        window_height,
        start_time,
        end_time,
        duration_ms,
        events_count,
        events_payload,
        created_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, 
        COALESCE($8, NOW()), 
        COALESCE($9, NOW()), 
        $10, $11, $12, NOW()
      ) RETURNING id, session_id, created_at;
    `;

    const values = [
      sessionId,
      userId,
      username,
      branchId,
      pageUrl,
      windowWidth || 1920,
      windowHeight || 1080,
      startTime ? new Date(startTime) : new Date(),
      endTime ? new Date(endTime) : new Date(),
      durationMs || 0,
      eventsCount,
      JSON.stringify(eventsArray),
    ];

    const res = await pool.query(query, values);
    return res.rows[0];
  } catch (err) {
    console.error("⚠️ [Surveillance Replay Save Error]:", err.message);
    throw err;
  }
}

/**
 * 🔍 Fetch Single Session Replay by ID
 */
async function getSessionReplay(replayId) {
  try {
    const res = await pool.query(
      `SELECT * FROM audit_session_replays WHERE id = $1`,
      [Number(replayId)]
    );
    return res.rows[0] || null;
  } catch (err) {
    console.error("⚠️ [Surveillance Fetch Replay Error]:", err.message);
    throw err;
  }
}

/**
 * 📊 Query Paginated Activity Feed with Multi-Dimensional Filters
 */
async function getActivityFeed({
  page = 1,
  limit = 50,
  userId = null,
  branchId = null,
  actionType = null,
  entityType = null,
  fromDate = null,
  toDate = null,
  search = null,
} = {}) {
  try {
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(200, Math.max(1, Number(limit) || 50));
    const offset = (pageNum - 1) * limitNum;

    const conditions = [];
    const values = [];
    let idx = 1;

    if (userId) {
      conditions.push(`user_id = $${idx++}`);
      values.push(Number(userId));
    }

    if (branchId) {
      conditions.push(`branch_id = $${idx++}`);
      values.push(Number(branchId));
    }

    if (actionType && actionType !== "all") {
      if (actionType === "SENSITIVE") {
        conditions.push(
          `(action_type ILIKE '%EDIT%' OR action_type ILIKE '%UPDATE%' OR action_type ILIKE '%DELETE%' OR action_type ILIKE '%VOID%')`,
        );
      } else if (actionType === "INVOICE_EDIT") {
        conditions.push(`(action_type IN ('INVOICE_EDIT', 'INVOICE_UPDATE'))`);
      } else if (actionType === "ACTION_DELETE") {
        conditions.push(`(action_type ILIKE '%DELETE%' OR action_type ILIKE '%VOID%')`);
      } else if (actionType === "CASH_ENTRY") {
        conditions.push(`(action_type ILIKE '%CASH%')`);
      } else if (actionType === "STOCK_RECONCILE") {
        conditions.push(`(action_type ILIKE '%STOCK%' OR action_type ILIKE '%RECONCILE%')`);
      } else {
        conditions.push(`action_type = $${idx++}`);
        values.push(actionType);
      }
    }

    if (entityType) {
      conditions.push(`entity_type = $${idx++}`);
      values.push(entityType);
    }

    if (fromDate) {
      conditions.push(`created_at >= $${idx++}`);
      values.push(new Date(fromDate));
    }

    if (toDate) {
      conditions.push(`created_at <= $${idx++}`);
      values.push(new Date(toDate));
    }

    if (search && String(search).trim()) {
      const s = `%${String(search).trim()}%`;
      conditions.push(`(
        user_full_name ILIKE $${idx} OR 
        username ILIKE $${idx} OR 
        description ILIKE $${idx} OR 
        entity_id ILIKE $${idx} OR 
        action_type ILIKE $${idx}
      )`);
      values.push(s);
      idx++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countQuery = `SELECT COUNT(*) FROM audit_logs ${whereClause}`;
    const totalCountRes = await pool.query(countQuery, values);
    const total = parseInt(totalCountRes.rows[0].count, 10);

    const dataQuery = `
      SELECT *
      FROM audit_logs
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT $${idx++} OFFSET $${idx++};
    `;
    const dataValues = [...values, limitNum, offset];
    const dataRes = await pool.query(dataQuery, dataValues);

    return {
      success: true,
      data: dataRes.rows,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        total_pages: Math.ceil(total / limitNum),
      },
    };
  } catch (err) {
    console.error("⚠️ [Surveillance Get Feed Error]:", err.message);
    throw err;
  }
}

/**
 * 📦 Query Product Stock Movements Timeline with Complete Granularity
 */
async function getProductStockTimeline({ productId, warehouseId = null, fromDate = null, toDate = null } = {}) {
  try {
    if (!productId) throw new Error("productId مطلوب");

    const conditions = ["sm.product_id = $1"];
    const values = [Number(productId)];
    let idx = 2;

    if (warehouseId) {
      conditions.push(`sm.warehouse_id = $${idx++}`);
      values.push(Number(warehouseId));
    }

    if (fromDate) {
      conditions.push(`sm.created_at >= $${idx++}`);
      values.push(new Date(fromDate));
    }

    if (toDate) {
      conditions.push(`sm.created_at <= $${idx++}`);
      values.push(new Date(toDate));
    }

    const query = `
      SELECT 
        sm.id,
        sm.created_at,
        sm.warehouse_id,
        w.name AS warehouse_name,
        sm.product_id,
        p.name AS product_name,
        sm.quantity,
        sm.movement_type,
        sm.reference_type,
        sm.reference_id,
        sm.invoice_id,
        sm.note,
        sm.created_by,
        COALESCE(sm.created_by_name, u.full_name, u.username, 'النظام') AS created_by_name,
        sm.balance_before,
        sm.balance_after,
        i.customer_name,
        i.invoice_type
      FROM stock_movements sm
      JOIN products p ON p.id = sm.product_id
      JOIN warehouses w ON w.id = sm.warehouse_id
      LEFT JOIN users u ON u.id = sm.created_by
      LEFT JOIN invoices i ON i.id = sm.invoice_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY sm.created_at DESC, sm.id DESC;
    `;

    const res = await pool.query(query, values);
    return res.rows;
  } catch (err) {
    console.error("⚠️ [Surveillance Stock Timeline Error]:", err.message);
    throw err;
  }
}

module.exports = {
  setSocketIO,
  logActivity,
  saveSessionReplay,
  getSessionReplay,
  getActivityFeed,
  getProductStockTimeline,
  parseDeviceInfo,
  extractIpAddress,
};
