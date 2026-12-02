const pool = require("../db");
const service = require("./offlineSync.service");

function handleErr(res, err, label) {
  console.error(`[OFFLINE-SYNC] ${label}:`, err);
  const status = err.statusCode || 500;
  return res.status(status).json({
    error: err.message || "خطأ في خدمة المزامنة المحلية",
    code: err.code || undefined,
    ...(err.details || {}),
  });
}

exports.getSettings = async (req, res) => {
  try {
    const settings = await service.getOfflineSyncSettings(pool);
    return res.json(settings);
  } catch (err) {
    return handleErr(res, err, "getSettings");
  }
};

exports.updateSettings = async (req, res) => {
  try {
    if (req.user?.role !== "admin") {
      return res.status(403).json({ error: "صلاحية المالك/الأدمن مطلوبة لتعديل إعدادات المزامنة" });
    }
    const updated = await service.updateOfflineSyncSettings(pool, req.body || {});
    return res.json({ ok: true, ...updated });
  } catch (err) {
    return handleErr(res, err, "updateSettings");
  }
};

exports.stageSession = async (req, res) => {
  try {
    const io = req.app.get("io");
    const result = await service.stageSession(pool, io, req.user, req.body);
    return res.status(201).json(result);
  } catch (err) {
    return handleErr(res, err, "stageSession");
  }
};

exports.verifySession = async (req, res) => {
  try {
    const sessionId = Number(req.params.sessionId || req.body?.session_id);
    if (!sessionId) return res.status(400).json({ error: "session_id مطلوب" });
    const result = await service.verifySession(pool, sessionId, { lockDisputedInvoices: true });
    return res.json(result);
  } catch (err) {
    return handleErr(res, err, "verifySession");
  }
};

exports.decideRequests = async (req, res) => {
  try {
    const io = req.app.get("io");
    const result = await service.decideRequests(pool, io, req.user, req.body);
    return res.json(result);
  } catch (err) {
    return handleErr(res, err, "decideRequests");
  }
};

exports.listSessions = async (req, res) => {
  try {
    const result = await service.listSessions(pool, req.user, req.query);
    return res.json(result);
  } catch (err) {
    return handleErr(res, err, "listSessions");
  }
};

exports.getSessionDetails = async (req, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!sessionId) return res.status(400).json({ error: "sessionId غير صالح" });
    const result = await service.getSessionDetails(pool, sessionId);
    if (req.user?.role !== "admin" && Number(result.session.branch_id) !== Number(req.user?.branch_id)) {
      return res.status(403).json({ error: "غير مصرح بعرض جلسة فرع آخر" });
    }
    return res.json(result);
  } catch (err) {
    return handleErr(res, err, "getSessionDetails");
  }
};

exports.getBranchPendingSummary = async (req, res) => {
  try {
    const isAdmin = req.user?.role === "admin";
    const branchId = isAdmin && req.query.branch_id ? Number(req.query.branch_id) : Number(req.user?.branch_id || 1);
    const result = await service.getBranchPendingSummary(pool, branchId);
    return res.json(result);
  } catch (err) {
    return handleErr(res, err, "getBranchPendingSummary");
  }
};

exports.getClientStatus = async (req, res) => {
  try {
    const result = await service.getClientSyncStatus(pool, req.user, req.query);
    return res.json(result);
  } catch (err) {
    return handleErr(res, err, "getClientStatus");
  }
};

exports.getDelta = async (req, res) => {
  try {
    const result = await service.getDeltaSync(pool, req.user, req.query);
    return res.json(result);
  } catch (err) {
    return handleErr(res, err, "getDelta");
  }
};

exports.listCashVarianceAlerts = async (req, res) => {
  try {
    const isAdmin = req.user?.role === "admin";
    const branchId = isAdmin && req.query.branch_id ? Number(req.query.branch_id) : isAdmin ? null : Number(req.user?.branch_id);
    const status = req.query.status || "OPEN";
    const params = [status];
    let branchSql = "";
    if (branchId) {
      params.push(branchId);
      branchSql = `AND branch_id = $2`;
    }
    const rows = (
      await pool.query(
        `SELECT * FROM offline_cash_variance_alerts WHERE status = $1 ${branchSql} ORDER BY created_at DESC LIMIT 100`,
        params,
      )
    ).rows;
    return res.json({ alerts: rows });
  } catch (err) {
    return handleErr(res, err, "listCashVarianceAlerts");
  }
};

exports.resolveCashVarianceAlert = async (req, res) => {
  try {
    if (req.user?.role !== "admin") {
      return res.status(403).json({ error: "صلاحية المالك/الأدمن مطلوبة لإغلاق تنبيه تسوية الخزنة" });
    }
    const alertId = Number(req.params.alertId);
    const note = req.body?.resolution_note || "تمت تسوية الدرج والمطابقة";
    const upd = await pool.query(
      `UPDATE offline_cash_variance_alerts
       SET status = 'RESOLVED', resolved_by = $1, resolved_by_name = $2, resolved_at = NOW(), resolution_note = $3, updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [req.user?.id || null, req.user?.full_name || req.user?.username || null, note, alertId],
    );
    if (!upd.rows.length) return res.status(404).json({ error: "التنبيه غير موجود" });
    return res.json({ ok: true, alert: upd.rows[0] });
  } catch (err) {
    return handleErr(res, err, "resolveCashVarianceAlert");
  }
};
