let schemaInitialized = false;
let schemaInitPromise = null;

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function isAdminUser(user) {
  return Boolean(
    user && (user.role === "admin" || user.is_admin === true || Number(user.id) === 7),
  );
}

function canApplyAdjustments(user) {
  return isAdminUser(user) || Boolean(user?.permissions?.stock_adjustment);
}

function getUserDisplayName(user) {
  return String(
    user?.full_name || user?.name || user?.username || (user?.id ? `مستخدم #${user.id}` : "مستخدم"),
  ).slice(0, 120);
}

function parseWarehouseId(val) {
  const n = Number(val);
  if (n === 1 || n === 2) return n;
  return null;
}

function assertWarehouseAccess(user, warehouseId, { requireAdjustPermission = false } = {}) {
  const whId = parseWarehouseId(warehouseId);
  if (!whId) {
    throw makeHttpError(400, "يجب تحديد المخزن بشكل صحيح (1 للمعرض أو 2 للمخزن الرئيسي)");
  }
  const admin = isAdminUser(user);
  const userBranchId = Number(user?.branch_id || 0);
  if (!admin && userBranchId !== whId) {
    throw makeHttpError(403, "غير مصرح لك بالوصول لجرد مخزون فرع آخر");
  }
  if (requireAdjustPermission && !canApplyAdjustments(user)) {
    throw makeHttpError(403, "اعتماد ومطابقة الفروقات يتطلب صلاحية تسوية جرد المخزون (أو حساب الإدارة)");
  }
  return whId;
}

function roundQty(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function parseNonNegativeQty(val) {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > 1000000) return null;
  return roundQty(n);
}

/**
 * Extracts raw barcode / product id if the user scanned a showroom shelf label
 * like "A-01-1-6223005279958" or "A-01-1-6223005279958 (دهبي)".
 */
function extractBarcodeCandidates(rawInput) {
  const raw = String(rawInput || "").trim();
  if (!raw) return [];
  const noParens = raw.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const candidates = new Set([raw, noParens]);
  const slotMatch = noParens.match(/^[A-Za-z0-9]+-\d{1,2}-\d+-(.+)$/);
  if (slotMatch && slotMatch[1]) {
    candidates.add(slotMatch[1].trim());
  }
  return Array.from(candidates).filter(Boolean);
}

async function ensureStockAuditSchema(pool) {
  if (schemaInitialized) return;
  if (schemaInitPromise) return schemaInitPromise;

  schemaInitPromise = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS stock_audit_sessions (
        id SERIAL PRIMARY KEY,
        branch_id INTEGER NOT NULL,
        warehouse_id INTEGER NOT NULL CHECK (warehouse_id IN (1, 2)),
        title VARCHAR(160) NOT NULL,
        scope VARCHAR(32) NOT NULL DEFAULT 'in_stock' CHECK (scope IN ('in_stock', 'all', 'manufacturer')),
        manufacturer VARCHAR(120),
        status VARCHAR(24) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
        notes TEXT,
        created_by INTEGER,
        created_by_name VARCHAR(120),
        closed_by INTEGER,
        closed_by_name VARCHAR(120),
        closed_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS stock_audit_items (
        id SERIAL PRIMARY KEY,
        session_id INTEGER NOT NULL REFERENCES stock_audit_sessions(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        system_qty_at_count NUMERIC(12,2) NOT NULL DEFAULT 0,
        counted_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
        diff NUMERIC(12,2) NOT NULL DEFAULT 0,
        status VARCHAR(24) NOT NULL DEFAULT 'pending' CHECK (status IN ('matched', 'pending', 'applied', 'skipped')),
        note TEXT,
        counted_by INTEGER,
        counted_by_name VARCHAR(120),
        counted_at TIMESTAMP DEFAULT NOW(),
        applied_by INTEGER,
        applied_by_name VARCHAR(120),
        applied_at TIMESTAMP,
        applied_movement_id INTEGER,
        applied_old_qty NUMERIC(12,2),
        applied_new_qty NUMERIC(12,2),
        UNIQUE (session_id, product_id)
      );

      CREATE INDEX IF NOT EXISTS idx_stock_audit_sessions_wh_status
        ON stock_audit_sessions (warehouse_id, status, id DESC);

      CREATE INDEX IF NOT EXISTS idx_stock_audit_items_session_status
        ON stock_audit_items (session_id, status);

      CREATE INDEX IF NOT EXISTS idx_stock_audit_items_session_product
        ON stock_audit_items (session_id, product_id);
    `);

    schemaInitialized = true;
    console.log("✅ stock_audit tables ready");
  })();

  try {
    await schemaInitPromise;
  } catch (err) {
    schemaInitPromise = null;
    throw err;
  }
}

function buildScopeWhereClause(session, startIdx = 2) {
  const clauses = ["p.is_active = true"];
  const params = [];
  let idx = startIdx;

  if (session.scope === "manufacturer" && session.manufacturer) {
    clauses.push(`LOWER(TRIM(COALESCE(p.manufacturer, ''))) = LOWER(TRIM($${idx++}))`);
    params.push(session.manufacturer);
  } else if (session.scope === "in_stock") {
    // Include items currently in stock OR already counted in this session so they don't vanish mid-audit
    clauses.push(`(COALESCE(s.quantity, 0) <> 0 OR sai.id IS NOT NULL)`);
  }

  return { sql: clauses.join(" AND "), params, nextIdx: idx };
}

function getWarehouseLabel(warehouseId) {
  return Number(warehouseId) === 1 ? "مخزن المعرض (قطاعي)" : "المخزن الرئيسي (جملة)";
}

async function listManufacturersForWarehouse(pool, { warehouseId, user }) {
  await ensureStockAuditSchema(pool);
  const whId = assertWarehouseAccess(user, warehouseId);
  const res = await pool.query(
    `
    SELECT DISTINCT TRIM(p.manufacturer) AS manufacturer,
           COUNT(*) FILTER (WHERE COALESCE(s.quantity, 0) > 0)::int AS in_stock_count,
           COUNT(*)::int AS total_count
    FROM products p
    LEFT JOIN stock s ON s.product_id = p.id AND s.warehouse_id = $1 AND COALESCE(s.variant_id, 0) = 0
    WHERE p.is_active = true AND p.manufacturer IS NOT NULL AND TRIM(p.manufacturer) <> ''
    GROUP BY TRIM(p.manufacturer)
    ORDER BY TRIM(p.manufacturer) ASC
    `,
    [whId],
  );
  return res.rows;
}

async function getSessionSummary(pool, session) {
  const scopeWhere = buildScopeWhereClause(session, 3);
  const params = [session.warehouse_id, session.id, ...scopeWhere.params];
  const res = await pool.query(
    `
    SELECT
      COUNT(*)::int AS total_scope_items,
      COUNT(sai.id)::int AS counted_count,
      COUNT(*) FILTER (WHERE sai.status = 'matched')::int AS matched_count,
      COUNT(*) FILTER (WHERE sai.status = 'pending')::int AS pending_diff_count,
      COUNT(*) FILTER (WHERE sai.status = 'applied')::int AS applied_count,
      COUNT(*) FILTER (WHERE sai.status = 'pending' AND sai.diff < 0)::int AS pending_shortage_count,
      COUNT(*) FILTER (WHERE sai.status = 'pending' AND sai.diff > 0)::int AS pending_surplus_count,
      COALESCE(SUM(CASE WHEN sai.status = 'pending' AND sai.diff < 0 THEN ABS(sai.diff) ELSE 0 END), 0)::float AS pending_shortage_qty,
      COALESCE(SUM(CASE WHEN sai.status = 'pending' AND sai.diff > 0 THEN sai.diff ELSE 0 END), 0)::float AS pending_surplus_qty,
      COUNT(*) FILTER (WHERE sai.id IS NOT NULL AND sai.status = 'pending' AND COALESCE(s.quantity, 0) <> sai.system_qty_at_count)::int AS moved_since_count
    FROM products p
    LEFT JOIN stock s ON s.product_id = p.id AND s.warehouse_id = $1 AND COALESCE(s.variant_id, 0) = 0
    LEFT JOIN stock_audit_items sai ON sai.product_id = p.id AND sai.session_id = $2
    WHERE ${scopeWhere.sql}
    `,
    params,
  );
  const row = res.rows[0] || {};
  return {
    ...session,
    warehouse_name: getWarehouseLabel(session.warehouse_id),
    total_scope_items: Number(row.total_scope_items || 0),
    counted_count: Number(row.counted_count || 0),
    uncounted_count: Math.max(0, Number(row.total_scope_items || 0) - Number(row.counted_count || 0)),
    matched_count: Number(row.matched_count || 0),
    pending_diff_count: Number(row.pending_diff_count || 0),
    applied_count: Number(row.applied_count || 0),
    pending_shortage_count: Number(row.pending_shortage_count || 0),
    pending_surplus_count: Number(row.pending_surplus_count || 0),
    pending_shortage_qty: roundQty(row.pending_shortage_qty || 0),
    pending_surplus_qty: roundQty(row.pending_surplus_qty || 0),
    moved_since_count: Number(row.moved_since_count || 0),
  };
}

async function listSessions(pool, { warehouseId, user }) {
  await ensureStockAuditSchema(pool);
  const admin = isAdminUser(user);
  const values = [];
  let where = "";

  if (warehouseId !== undefined && warehouseId !== null && warehouseId !== "") {
    const whId = assertWarehouseAccess(user, warehouseId);
    where = "WHERE warehouse_id = $1";
    values.push(whId);
  } else if (!admin) {
    const whId = assertWarehouseAccess(user, user?.branch_id || 1);
    where = "WHERE warehouse_id = $1";
    values.push(whId);
  }

  const res = await pool.query(
    `SELECT * FROM stock_audit_sessions ${where} ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, id DESC LIMIT 30`,
    values,
  );
  const sessions = await Promise.all(res.rows.map((s) => getSessionSummary(pool, s)));
  return sessions;
}

async function createSession(pool, { warehouse_id, title, scope = "in_stock", manufacturer = null, notes = null, user }) {
  await ensureStockAuditSchema(pool);
  const whId = assertWarehouseAccess(user, warehouse_id);

  const safeScope = ["in_stock", "all", "manufacturer"].includes(scope) ? scope : "in_stock";
  const cleanMfg = safeScope === "manufacturer" ? String(manufacturer || "").trim().slice(0, 120) : null;
  if (safeScope === "manufacturer" && !cleanMfg) {
    throw makeHttpError(400, "يرجى اختيار المصنع عند إنشاء جرد لمصنع محدد");
  }

  const todayCairo = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  const defaultTitle =
    safeScope === "manufacturer"
      ? `جرد ${cleanMfg} - ${getWarehouseLabel(whId)} (${todayCairo})`
      : `جرد ${getWarehouseLabel(whId)} (${todayCairo})`;
  const cleanTitle = String(title || "").trim().slice(0, 160) || defaultTitle;
  const cleanNotes = notes ? String(notes).trim().slice(0, 500) : null;

  const res = await pool.query(
    `
    INSERT INTO stock_audit_sessions
      (branch_id, warehouse_id, title, scope, manufacturer, status, notes, created_by, created_by_name)
    VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $8)
    RETURNING *
    `,
    [whId, whId, cleanTitle, safeScope, cleanMfg, cleanNotes, user?.id || null, getUserDisplayName(user)],
  );

  return getSessionSummary(pool, res.rows[0]);
}

async function getSessionByIdOrThrow(client, sessionId, user, { requireAdjustPermission = false, forUpdate = false } = {}) {
  const sid = Number(sessionId);
  if (!Number.isInteger(sid) || sid <= 0) {
    throw makeHttpError(400, "معرّف جلسة الجرد غير صالح");
  }
  const lockSql = forUpdate ? "FOR UPDATE" : "";
  const res = await client.query(`SELECT * FROM stock_audit_sessions WHERE id = $1 ${lockSql}`, [sid]);
  if (res.rows.length === 0) {
    throw makeHttpError(404, "جلسة الجرد غير موجودة");
  }
  const session = res.rows[0];
  assertWarehouseAccess(user, session.warehouse_id, { requireAdjustPermission });
  return session;
}

async function getSessionItems(
  pool,
  { sessionId, status = "all", q = "", manufacturer = "", limit = 120, offset = 0, user },
) {
  await ensureStockAuditSchema(pool);
  const session = await getSessionByIdOrThrow(pool, sessionId, user);
  const whId = Number(session.warehouse_id);

  const scopeWhere = buildScopeWhereClause(session, 3);
  const params = [whId, session.id, ...scopeWhere.params];
  let idx = scopeWhere.nextIdx;
  const extraClauses = [];

  if (manufacturer && String(manufacturer).trim() && String(manufacturer) !== "all") {
    extraClauses.push(`LOWER(TRIM(COALESCE(p.manufacturer, ''))) = LOWER(TRIM($${idx++}))`);
    params.push(String(manufacturer).trim());
  }

  const cleanQ = String(q || "").trim();
  if (cleanQ) {
    const candidates = extractBarcodeCandidates(cleanQ);
    const words = cleanQ.split(/\s+/).filter(Boolean);
    const wordClauses = [];
    for (const w of words) {
      const pIdx = idx++;
      params.push(`%${w}%`);
      wordClauses.push(`(
        p.name ILIKE $${pIdx}
        OR COALESCE(p.barcode, '') ILIKE $${pIdx}
        OR COALESCE(p.manufacturer, '') ILIKE $${pIdx}
        OR COALESCE(p.description, '') ILIKE $${pIdx}
        OR CAST(p.id AS TEXT) = $${idx++}
      )`);
      params.push(w);
    }
    const candIdx = idx++;
    params.push(candidates);
    extraClauses.push(`(TRIM(COALESCE(p.barcode, '')) = ANY($${candIdx}::text[]) OR (${wordClauses.join(" AND ")}))`);
  }

  const safeStatus = String(status || "all").toLowerCase();
  if (safeStatus === "uncounted") extraClauses.push(`sai.id IS NULL`);
  else if (safeStatus === "matched") extraClauses.push(`sai.status = 'matched'`);
  else if (safeStatus === "diff") extraClauses.push(`sai.status = 'pending'`);
  else if (safeStatus === "shortage") extraClauses.push(`sai.status = 'pending' AND sai.diff < 0`);
  else if (safeStatus === "surplus") extraClauses.push(`sai.status = 'pending' AND sai.diff > 0`);
  else if (safeStatus === "applied") extraClauses.push(`sai.status = 'applied'`);
  else if (safeStatus === "counted") extraClauses.push(`sai.id IS NOT NULL`);

  const fullWhere = [scopeWhere.sql, ...extraClauses].join(" AND ");
  const safeLimit = Math.min(300, Math.max(1, Number(limit) || 120));
  const safeOffset = Math.max(0, Number(offset) || 0);

  const countParams = [...params];
  const limitIdx = idx++;
  const offsetIdx = idx++;
  params.push(safeLimit, safeOffset);

  const showroomLocSelect =
    whId === 1
      ? `(SELECT string_agg(spl.zone_code || '-' || LPAD(spl.column_number::text, 2, '0') || '-' || spl.slot_number::text, '، ' ORDER BY spl.zone_code, spl.column_number, spl.slot_number)
          FROM showroom_product_locations spl
          WHERE spl.branch_id = 1 AND spl.product_id = p.id) AS showroom_slots,`
      : `NULL::text AS showroom_slots,`;

  const [itemsRes, totalRes, mfgRes, summary] = await Promise.all([
    pool.query(
      `
      SELECT
        p.id AS product_id,
        p.name AS product_name,
        p.barcode,
        p.manufacturer,
        p.retail_package,
        p.wholesale_package,
        p.retail_price,
        p.wholesale_price,
        COALESCE(s.quantity, 0)::float AS current_system_qty,
        ${showroomLocSelect}
        sai.id AS audit_item_id,
        sai.system_qty_at_count::float AS system_qty_at_count,
        sai.counted_qty::float AS counted_qty,
        sai.diff::float AS diff,
        sai.status AS audit_status,
        sai.note,
        sai.counted_by_name,
        sai.counted_at,
        sai.applied_by_name,
        sai.applied_at,
        sai.applied_movement_id,
        sai.applied_old_qty::float AS applied_old_qty,
        sai.applied_new_qty::float AS applied_new_qty
      FROM products p
      LEFT JOIN stock s ON s.product_id = p.id AND s.warehouse_id = $1 AND COALESCE(s.variant_id, 0) = 0
      LEFT JOIN stock_audit_items sai ON sai.product_id = p.id AND sai.session_id = $2
      WHERE ${fullWhere}
      ORDER BY
        CASE
          WHEN sai.status = 'pending' THEN 0
          WHEN sai.id IS NULL THEN 1
          WHEN sai.status = 'matched' THEN 2
          ELSE 3
        END ASC,
        COALESCE(p.manufacturer, '') ASC,
        p.name ASC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
      `,
      params,
    ),
    pool.query(
      `
      SELECT COUNT(*)::int AS total
      FROM products p
      LEFT JOIN stock s ON s.product_id = p.id AND s.warehouse_id = $1 AND COALESCE(s.variant_id, 0) = 0
      LEFT JOIN stock_audit_items sai ON sai.product_id = p.id AND sai.session_id = $2
      WHERE ${fullWhere}
      `,
      countParams,
    ),
    pool.query(
      `
      SELECT DISTINCT TRIM(p.manufacturer) AS manufacturer
      FROM products p
      LEFT JOIN stock s ON s.product_id = p.id AND s.warehouse_id = $1 AND COALESCE(s.variant_id, 0) = 0
      LEFT JOIN stock_audit_items sai ON sai.product_id = p.id AND sai.session_id = $2
      WHERE ${scopeWhere.sql} AND p.manufacturer IS NOT NULL AND TRIM(p.manufacturer) <> ''
      ORDER BY TRIM(p.manufacturer) ASC
      `,
      [whId, session.id, ...scopeWhere.params],
    ),
    getSessionSummary(pool, session),
  ]);

  const items = itemsRes.rows.map((r) => {
    const unit = whId === 1 ? (r.retail_package || "قطعة") : (r.wholesale_package || "كرتونة");
    const currentSys = roundQty(r.current_system_qty || 0);
    const hasCount = r.audit_item_id != null;
    const sysAtCount = hasCount ? roundQty(r.system_qty_at_count) : currentSys;
    return {
      product_id: Number(r.product_id),
      product_name: r.product_name,
      barcode: r.barcode || "",
      manufacturer: r.manufacturer || "",
      unit,
      price: Number(whId === 1 ? r.retail_price : r.wholesale_price) || 0,
      showroom_slots: r.showroom_slots || null,
      current_system_qty: currentSys,
      audit_item_id: hasCount ? Number(r.audit_item_id) : null,
      system_qty_at_count: hasCount ? sysAtCount : null,
      counted_qty: hasCount ? roundQty(r.counted_qty) : null,
      diff: hasCount ? roundQty(r.diff) : null,
      audit_status: hasCount ? r.audit_status : "uncounted",
      stock_moved_since_count: hasCount && r.audit_status === "pending" && currentSys !== sysAtCount,
      note: r.note || "",
      counted_by_name: r.counted_by_name || null,
      counted_at: r.counted_at || null,
      applied_by_name: r.applied_by_name || null,
      applied_at: r.applied_at || null,
      applied_movement_id: r.applied_movement_id || null,
      applied_old_qty: r.applied_old_qty != null ? roundQty(r.applied_old_qty) : null,
      applied_new_qty: r.applied_new_qty != null ? roundQty(r.applied_new_qty) : null,
    };
  });

  return {
    session: summary,
    items,
    total: Number(totalRes.rows[0]?.total || 0),
    manufacturers: mfgRes.rows.map((m) => m.manufacturer),
  };
}

async function lookupByBarcode(pool, { sessionId, code, user }) {
  await ensureStockAuditSchema(pool);
  const session = await getSessionByIdOrThrow(pool, sessionId, user);
  const whId = Number(session.warehouse_id);
  const candidates = extractBarcodeCandidates(code);
  if (candidates.length === 0) {
    throw makeHttpError(400, "الباركود فارغ");
  }

  const numericIds = candidates
    .map((c) => (/^\d+$/.test(c) && c.length <= 7 ? Number(c) : null))
    .filter((n) => Number.isInteger(n) && n > 0);

  const showroomLocSelect =
    whId === 1
      ? `(SELECT string_agg(spl.zone_code || '-' || LPAD(spl.column_number::text, 2, '0') || '-' || spl.slot_number::text, '، ' ORDER BY spl.zone_code, spl.column_number, spl.slot_number)
          FROM showroom_product_locations spl
          WHERE spl.branch_id = 1 AND spl.product_id = p.id) AS showroom_slots,`
      : `NULL::text AS showroom_slots,`;

  const res = await pool.query(
    `
    SELECT
      p.id AS product_id,
      p.name AS product_name,
      p.barcode,
      p.manufacturer,
      p.retail_package,
      p.wholesale_package,
      p.retail_price,
      p.wholesale_price,
      COALESCE(s.quantity, 0)::float AS current_system_qty,
      ${showroomLocSelect}
      sai.id AS audit_item_id,
      sai.system_qty_at_count::float AS system_qty_at_count,
      sai.counted_qty::float AS counted_qty,
      sai.diff::float AS diff,
      sai.status AS audit_status,
      sai.note,
      sai.counted_by_name,
      sai.counted_at
    FROM products p
    LEFT JOIN stock s ON s.product_id = p.id AND s.warehouse_id = $1 AND COALESCE(s.variant_id, 0) = 0
    LEFT JOIN stock_audit_items sai ON sai.product_id = p.id AND sai.session_id = $2
    WHERE p.is_active = true
      AND (
        TRIM(COALESCE(p.barcode, '')) = ANY($3::text[])
        OR ($4::int[] IS NOT NULL AND cardinality($4::int[]) > 0 AND p.id = ANY($4::int[]))
      )
    ORDER BY
      CASE WHEN TRIM(COALESCE(p.barcode, '')) = ANY($3::text[]) THEN 0 ELSE 1 END ASC,
      COALESCE(s.quantity, 0) DESC
    LIMIT 1
    `,
    [whId, session.id, candidates, numericIds],
  );

  if (res.rows.length === 0) {
    return { found: false, item: null, candidates };
  }

  const r = res.rows[0];
  const hasCount = r.audit_item_id != null;
  const currentSys = roundQty(r.current_system_qty || 0);
  const sysAtCount = hasCount ? roundQty(r.system_qty_at_count) : currentSys;
  return {
    found: true,
    item: {
      product_id: Number(r.product_id),
      product_name: r.product_name,
      barcode: r.barcode || "",
      manufacturer: r.manufacturer || "",
      unit: whId === 1 ? (r.retail_package || "قطعة") : (r.wholesale_package || "كرتونة"),
      price: Number(whId === 1 ? r.retail_price : r.wholesale_price) || 0,
      showroom_slots: r.showroom_slots || null,
      current_system_qty: currentSys,
      audit_item_id: hasCount ? Number(r.audit_item_id) : null,
      system_qty_at_count: hasCount ? sysAtCount : null,
      counted_qty: hasCount ? roundQty(r.counted_qty) : null,
      diff: hasCount ? roundQty(r.diff) : null,
      audit_status: hasCount ? r.audit_status : "uncounted",
      stock_moved_since_count: hasCount && r.audit_status === "pending" && currentSys !== sysAtCount,
      note: r.note || "",
      counted_by_name: r.counted_by_name || null,
      counted_at: r.counted_at || null,
    },
  };
}

/**
 * Shared transactional helper to apply a single audit item's counted_qty to live stock
 * and append an immutable audit movement using unsigned positive quantity (matching ERP convention).
 */
async function applySingleItemTx(client, { session, productId, user, reason }) {
  const whId = Number(session.warehouse_id);
  const userName = getUserDisplayName(user);
  const prodRes = await client.query(
    `
    SELECT p.id, p.name, p.retail_package, p.wholesale_package,
           COALESCE(s.quantity, 0) AS current_qty
    FROM products p
    LEFT JOIN stock s ON s.product_id = p.id AND s.warehouse_id = $1 AND COALESCE(s.variant_id, 0) = 0
    WHERE p.id = $2
    FOR UPDATE OF p
    `,
    [whId, productId],
  );
  if (prodRes.rows.length === 0) {
    throw makeHttpError(404, "الصنف غير موجود");
  }
  const prod = prodRes.rows[0];
  const oldQty = roundQty(prod.current_qty || 0);
  const unitName = whId === 1 ? (prod.retail_package || "قطعة") : (prod.wholesale_package || "كرتونة");

  const aiRes = await client.query(
    `SELECT * FROM stock_audit_items WHERE session_id = $1 AND product_id = $2 FOR UPDATE`,
    [session.id, productId],
  );
  if (aiRes.rows.length === 0) {
    throw makeHttpError(404, "لم يتم تسجيل عدّ لهذا الصنف في الجلسة بعد");
  }
  const ai = aiRes.rows[0];
  const targetQty = roundQty(ai.counted_qty);
  const liveDiff = roundQty(targetQty - oldQty);

  if (liveDiff === 0) {
    await client.query(
      `
      UPDATE stock_audit_items
      SET status = 'matched',
          system_qty_at_count = $1,
          diff = 0,
          applied_by = $2,
          applied_by_name = $3,
          applied_at = NOW(),
          applied_old_qty = $1,
          applied_new_qty = $1
      WHERE id = $4
      `,
      [oldQty, user?.id || null, userName, ai.id],
    );
    return { applied: false, matched: true, product_id: productId, product_name: prod.name, old_qty: oldQty, new_qty: targetQty, diff: 0, movement_id: null };
  }

  await client.query(
    `
    INSERT INTO stock (warehouse_id, product_id, variant_id, quantity, updated_at)
    VALUES ($1, $2, 0, $3, NOW())
    ON CONFLICT (warehouse_id, product_id, variant_id)
    DO UPDATE SET quantity = $3, updated_at = NOW()
    `,
    [whId, productId, targetQty],
  );

  const movementType = liveDiff > 0 ? "adjustment_in" : "adjustment_out";
  const diffLabel = liveDiff > 0 ? "زيادة جردية" : "عجز جردي";
  const cleanReason = String(reason || `مطابقة جرد: ${session.title}`).trim().slice(0, 240);
  const noteContent = `مطابقة جرد #${session.id} [${diffLabel}: ${liveDiff > 0 ? "+" : ""}${liveDiff} ${unitName}] - الرصيد السابق: ${oldQty} -> الفعلي: ${targetQty} | العدّ: ${ai.counted_by_name || userName} | الاعتماد: ${userName} | السبب: ${cleanReason}${ai.note ? " (" + ai.note + ")" : ""}`;

  const mvRes = await client.query(
    `
    INSERT INTO stock_movements
      (warehouse_id, product_id, variant_id, quantity, movement_type, reference_type, reference_id, note, created_at, updated_at)
    VALUES ($1, $2, 0, $3, $4, 'stock_audit_session', $5, $6, NOW(), NOW())
    RETURNING id
    `,
    [whId, productId, Math.abs(liveDiff), movementType, session.id, noteContent],
  );
  const movementId = mvRes.rows[0]?.id || null;

  await client.query(
    `
    UPDATE stock_audit_items
    SET status = 'applied',
        diff = $1,
        applied_by = $2,
        applied_by_name = $3,
        applied_at = NOW(),
        applied_movement_id = $4,
        applied_old_qty = $5,
        applied_new_qty = $6
    WHERE id = $7
    `,
    [liveDiff, user?.id || null, userName, movementId, oldQty, targetQty, ai.id],
  );

  return {
    applied: true,
    matched: false,
    product_id: productId,
    product_name: prod.name,
    old_qty: oldQty,
    new_qty: targetQty,
    diff: liveDiff,
    unit: unitName,
    movement_id: movementId,
  };
}

async function saveItemCount(pool, { sessionId, product_id, counted_qty, note = null, instant_apply = false, reason = null, user }) {
  await ensureStockAuditSchema(pool);
  const pid = Number(product_id);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw makeHttpError(400, "معرّف الصنف غير صالح");
  }
  const qty = parseNonNegativeQty(counted_qty);
  if (qty === null) {
    throw makeHttpError(400, "العدد الفعلي يجب أن يكون رقماً غير سالب");
  }
  const wantsInstantApply = Boolean(instant_apply);
  if (wantsInstantApply && !canApplyAdjustments(user)) {
    throw makeHttpError(403, "المطابقة الفورية على الرصيد الحي تتطلب صلاحية تسوية جرد المخزون");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const session = await getSessionByIdOrThrow(client, sessionId, user, { forUpdate: false });
    if (session.status !== "open") {
      throw makeHttpError(400, "جلسة الجرد مغلقة — افتحها أولاً لتعديل الأعداد");
    }
    const whId = Number(session.warehouse_id);

    const prodRes = await client.query(
      `
      SELECT p.id, p.name, p.retail_package, p.wholesale_package,
             COALESCE(s.quantity, 0) AS current_qty
      FROM products p
      LEFT JOIN stock s ON s.product_id = p.id AND s.warehouse_id = $1 AND COALESCE(s.variant_id, 0) = 0
      WHERE p.id = $2 AND p.is_active = true
      FOR UPDATE OF p
      `,
      [whId, pid],
    );
    if (prodRes.rows.length === 0) {
      throw makeHttpError(404, "الصنف غير موجود أو غير نشط");
    }
    const sysQty = roundQty(prodRes.rows[0].current_qty || 0);
    const diff = roundQty(qty - sysQty);
    const status = diff === 0 ? "matched" : "pending";
    const cleanNote = note ? String(note).trim().slice(0, 300) : null;
    const userName = getUserDisplayName(user);

    await client.query(
      `
      INSERT INTO stock_audit_items
        (session_id, product_id, system_qty_at_count, counted_qty, diff, status, note, counted_by, counted_by_name, counted_at, applied_by, applied_by_name, applied_at, applied_movement_id, applied_old_qty, applied_new_qty)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NULL, NULL, NULL, NULL, NULL, NULL)
      ON CONFLICT (session_id, product_id) DO UPDATE
        SET system_qty_at_count = $3,
            counted_qty = $4,
            diff = $5,
            status = $6,
            note = COALESCE($7, stock_audit_items.note),
            counted_by = $8,
            counted_by_name = $9,
            counted_at = NOW(),
            applied_by = NULL,
            applied_by_name = NULL,
            applied_at = NULL,
            applied_movement_id = NULL,
            applied_old_qty = NULL,
            applied_new_qty = NULL
      `,
      [session.id, pid, sysQty, qty, diff, status, cleanNote, user?.id || null, userName],
    );

    let appliedResult = null;
    if (wantsInstantApply && diff !== 0) {
      appliedResult = await applySingleItemTx(client, { session, productId: pid, user, reason });
    }

    await client.query(`UPDATE stock_audit_sessions SET updated_at = NOW() WHERE id = $1`, [session.id]);
    await client.query("COMMIT");

    const summary = await getSessionSummary(pool, session);
    return {
      session: summary,
      item: {
        product_id: pid,
        product_name: prodRes.rows[0].name,
        system_qty_at_count: sysQty,
        counted_qty: qty,
        diff: appliedResult ? appliedResult.diff : diff,
        audit_status: appliedResult?.applied ? "applied" : status,
        counted_by_name: userName,
        applied: Boolean(appliedResult?.applied),
        movement_id: appliedResult?.movement_id || null,
      },
      warehouse_id: whId,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function clearItemCount(pool, { sessionId, productId, user }) {
  await ensureStockAuditSchema(pool);
  const pid = Number(productId);
  const session = await getSessionByIdOrThrow(pool, sessionId, user);
  if (session.status !== "open") {
    throw makeHttpError(400, "جلسة الجرد مغلقة");
  }
  const res = await pool.query(
    `DELETE FROM stock_audit_items WHERE session_id = $1 AND product_id = $2 AND status <> 'applied' RETURNING id`,
    [session.id, pid],
  );
  if (res.rowCount === 0) {
    throw makeHttpError(400, "لا يمكن مسح صنف غير مسجّل أو تم اعتماده بالفعل");
  }
  return { deleted: true, session: await getSessionSummary(pool, session) };
}

async function applySingleItem(pool, { sessionId, productId, reason = null, user }) {
  await ensureStockAuditSchema(pool);
  const pid = Number(productId);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw makeHttpError(400, "معرّف الصنف غير صالح");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const session = await getSessionByIdOrThrow(client, sessionId, user, {
      requireAdjustPermission: true,
      forUpdate: true,
    });
    if (session.status !== "open") {
      throw makeHttpError(400, "جلسة الجرد مغلقة — افتحها أولاً لتطبيق الفروقات");
    }
    const result = await applySingleItemTx(client, { session, productId: pid, user, reason });
    await client.query(`UPDATE stock_audit_sessions SET updated_at = NOW() WHERE id = $1`, [session.id]);
    await client.query("COMMIT");
    return {
      result,
      warehouse_id: Number(session.warehouse_id),
      session: await getSessionSummary(pool, session),
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function applyAllPending(pool, { sessionId, reason = null, skipMoved = true, user }) {
  await ensureStockAuditSchema(pool);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const session = await getSessionByIdOrThrow(client, sessionId, user, {
      requireAdjustPermission: true,
      forUpdate: true,
    });
    if (session.status !== "open") {
      throw makeHttpError(400, "جلسة الجرد مغلقة — افتحها أولاً لتطبيق الفروقات");
    }
    const whId = Number(session.warehouse_id);
    const pendingRes = await client.query(
      `
      SELECT sai.product_id, sai.system_qty_at_count, COALESCE(s.quantity, 0) AS current_qty
      FROM stock_audit_items sai
      LEFT JOIN stock s ON s.product_id = sai.product_id AND s.warehouse_id = $2 AND COALESCE(s.variant_id, 0) = 0
      WHERE sai.session_id = $1 AND sai.status = 'pending'
      ORDER BY sai.product_id ASC
      `,
      [session.id, whId],
    );

    const applied = [];
    const matched = [];
    const skippedMoved = [];

    for (const row of pendingRes.rows) {
      const moved = roundQty(row.current_qty) !== roundQty(row.system_qty_at_count);
      if (skipMoved && moved) {
        skippedMoved.push(Number(row.product_id));
        continue;
      }
      const r = await applySingleItemTx(client, {
        session,
        productId: Number(row.product_id),
        user,
        reason,
      });
      if (r.applied) applied.push(r);
      else if (r.matched) matched.push(r);
    }

    await client.query(`UPDATE stock_audit_sessions SET updated_at = NOW() WHERE id = $1`, [session.id]);
    await client.query("COMMIT");

    return {
      applied_count: applied.length,
      matched_count: matched.length,
      skipped_moved_count: skippedMoved.length,
      skipped_moved_product_ids: skippedMoved,
      warehouse_id: whId,
      session: await getSessionSummary(pool, session),
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function setSessionStatus(pool, { sessionId, status, user }) {
  await ensureStockAuditSchema(pool);
  const nextStatus = status === "closed" ? "closed" : "open";
  const session = await getSessionByIdOrThrow(pool, sessionId, user, {
    requireAdjustPermission: true,
  });
  const userName = getUserDisplayName(user);
  const res = await pool.query(
    nextStatus === "closed"
      ? `UPDATE stock_audit_sessions SET status = 'closed', closed_by = $1, closed_by_name = $2, closed_at = NOW(), updated_at = NOW() WHERE id = $3 RETURNING *`
      : `UPDATE stock_audit_sessions SET status = 'open', closed_by = NULL, closed_by_name = NULL, closed_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`,
    nextStatus === "closed" ? [user?.id || null, userName, session.id] : [session.id],
  );
  return getSessionSummary(pool, res.rows[0]);
}

module.exports = {
  ensureStockAuditSchema,
  listManufacturersForWarehouse,
  listSessions,
  createSession,
  getSessionItems,
  lookupByBarcode,
  saveItemCount,
  clearItemCount,
  applySingleItem,
  applyAllPending,
  setSessionStatus,
  _internal: {
    extractBarcodeCandidates,
    roundQty,
    parseNonNegativeQty,
    assertWarehouseAccess,
  },
};
