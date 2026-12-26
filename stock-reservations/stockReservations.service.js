const pool = require("../db");

let schemaReadyPromise = null;

function round2(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function normalizeName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function getTodayDateString() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

async function ensureStockReservationsSchema(db = pool) {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS stock_reservations (
          id SERIAL PRIMARY KEY,
          product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
          variant_id INTEGER NOT NULL DEFAULT 0,
          warehouse_id INTEGER NOT NULL,
          branch_id INTEGER NOT NULL,
          customer_id INTEGER,
          customer_name VARCHAR(255) NOT NULL,
          customer_phone VARCHAR(60),
          reserved_qty NUMERIC(12, 2) NOT NULL,
          remaining_qty NUMERIC(12, 2) NOT NULL,
          unit_label VARCHAR(100),
          status VARCHAR(24) NOT NULL DEFAULT 'active',
          expires_at DATE,
          notes TEXT,
          created_by INTEGER,
          created_by_name VARCHAR(120),
          fulfilled_invoice_id INTEGER,
          released_by INTEGER,
          released_by_name VARCHAR(120),
          released_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_stock_res_active_wh_prod
          ON stock_reservations (warehouse_id, product_id, status)
          WHERE status = 'active';
      `);
      await db.query(`
        CREATE INDEX IF NOT EXISTS idx_stock_res_status_created
          ON stock_reservations (status, created_at DESC);
      `);
      console.log("✅ stock_reservations table ready");
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

async function getProductStockAndReserved(db, productId, warehouseId, { forUpdate = false } = {}) {
  await ensureStockReservationsSchema(db);
  const pid = Number(productId);
  const wid = Number(warehouseId);
  const lockSql = forUpdate ? " FOR UPDATE" : "";

  const [stockRes, resvRes] = await Promise.all([
    db.query(
      `SELECT COALESCE(SUM(quantity), 0)::numeric AS actual_stock
       FROM stock
       WHERE product_id = $1 AND warehouse_id = $2`,
      [pid, wid],
    ),
    forUpdate
      ? db.query(
          `SELECT remaining_qty
           FROM stock_reservations
           WHERE product_id = $1 AND warehouse_id = $2 AND status = 'active' AND remaining_qty > 0${lockSql}`,
          [pid, wid],
        )
      : db.query(
          `SELECT COALESCE(SUM(remaining_qty), 0)::numeric AS reserved_qty
           FROM stock_reservations
           WHERE product_id = $1 AND warehouse_id = $2 AND status = 'active' AND remaining_qty > 0`,
          [pid, wid],
        ),
  ]);

  const actual_stock = round2(stockRes.rows[0]?.actual_stock || 0);
  const reserved_qty = forUpdate
    ? round2(resvRes.rows.reduce((s, r) => s + Number(r.remaining_qty || 0), 0))
    : round2(resvRes.rows[0]?.reserved_qty || 0);
  const free_stock = Math.max(0, round2(actual_stock - reserved_qty));

  return { actual_stock, reserved_qty, free_stock };
}

async function getActiveReservationsMap(db, warehouseId = "all") {
  await ensureStockReservationsSchema(db);
  const wid = Number(warehouseId);
  const hasWhFilter = wid === 1 || wid === 2;
  const today = getTodayDateString();

  const res = await db.query(
    `
    SELECT
      id,
      product_id,
      variant_id,
      warehouse_id,
      branch_id,
      customer_id,
      customer_name,
      customer_phone,
      reserved_qty::numeric AS reserved_qty,
      remaining_qty::numeric AS remaining_qty,
      unit_label,
      status,
      TO_CHAR(expires_at, 'YYYY-MM-DD') AS expires_at,
      notes,
      created_by,
      created_by_name,
      created_at
    FROM stock_reservations
    WHERE status = 'active'
      AND remaining_qty > 0
      ${hasWhFilter ? "AND warehouse_id = $1" : ""}
    ORDER BY expires_at ASC NULLS LAST, created_at ASC, id ASC
    `,
    hasWhFilter ? [wid] : [],
  );

  const byProduct = {};
  for (const r of res.rows) {
    const pid = Number(r.product_id);
    const rWid = Number(r.warehouse_id);
    const rem = round2(r.remaining_qty);
    const isExpired = Boolean(r.expires_at && r.expires_at < today);

    if (!byProduct[pid]) {
      byProduct[pid] = {
        total_reserved: 0,
        byWarehouse: { 1: 0, 2: 0 },
        has_expired: false,
        reservations: [],
      };
    }

    byProduct[pid].total_reserved = round2(byProduct[pid].total_reserved + rem);
    if (rWid === 1 || rWid === 2) {
      byProduct[pid].byWarehouse[rWid] = round2(byProduct[pid].byWarehouse[rWid] + rem);
    }
    if (isExpired) {
      byProduct[pid].has_expired = true;
    }

    byProduct[pid].reservations.push({
      id: r.id,
      product_id: pid,
      variant_id: Number(r.variant_id || 0),
      warehouse_id: rWid,
      branch_id: Number(r.branch_id),
      customer_id: r.customer_id ? Number(r.customer_id) : null,
      customer_name: r.customer_name,
      customer_phone: r.customer_phone || null,
      reserved_qty: round2(r.reserved_qty),
      remaining_qty: rem,
      unit_label: r.unit_label || null,
      expires_at: r.expires_at || null,
      is_expired: isExpired,
      notes: r.notes || null,
      created_by_name: r.created_by_name || null,
      created_at: r.created_at,
    });
  }

  return { byProduct };
}

async function listReservations(db, { status = "active", warehouse_id = "all", product_id = null, search = "" } = {}) {
  await ensureStockReservationsSchema(db);
  const params = [];
  const where = [];
  const wid = Number(warehouse_id);

  if (wid === 1 || wid === 2) {
    params.push(wid);
    where.push(`sr.warehouse_id = $${params.length}`);
  }

  if (product_id && Number(product_id) > 0) {
    params.push(Number(product_id));
    where.push(`sr.product_id = $${params.length}`);
  }

  const normalizedStatus = String(status || "active").toLowerCase();
  if (normalizedStatus === "active") {
    where.push(`sr.status = 'active' AND sr.remaining_qty > 0`);
  } else if (normalizedStatus === "expired") {
    where.push(`sr.status = 'active' AND sr.remaining_qty > 0 AND sr.expires_at IS NOT NULL AND sr.expires_at < CURRENT_DATE`);
  } else if (normalizedStatus === "fulfilled" || normalizedStatus === "cancelled") {
    params.push(normalizedStatus);
    where.push(`sr.status = $${params.length}`);
  }

  const cleanSearch = String(search || "").trim();
  if (cleanSearch) {
    params.push(`%${cleanSearch}%`);
    const pIdx = params.length;
    where.push(`(
      p.name ILIKE $${pIdx}
      OR COALESCE(p.manufacturer, '') ILIKE $${pIdx}
      OR sr.customer_name ILIKE $${pIdx}
      OR COALESCE(sr.customer_phone, '') ILIKE $${pIdx}
      OR COALESCE(sr.notes, '') ILIKE $${pIdx}
    )`);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const [rowsRes, summaryRes] = await Promise.all([
    db.query(
      `
      WITH stock_agg AS (
        SELECT warehouse_id, product_id, COALESCE(SUM(quantity), 0)::numeric AS actual_stock
        FROM stock
        GROUP BY warehouse_id, product_id
      ),
      active_res_agg AS (
        SELECT warehouse_id, product_id, COALESCE(SUM(remaining_qty), 0)::numeric AS total_reserved
        FROM stock_reservations
        WHERE status = 'active' AND remaining_qty > 0
        GROUP BY warehouse_id, product_id
      )
      SELECT
        sr.id,
        sr.product_id,
        sr.variant_id,
        sr.warehouse_id,
        sr.branch_id,
        sr.customer_id,
        sr.customer_name,
        sr.customer_phone,
        sr.reserved_qty::numeric AS reserved_qty,
        sr.remaining_qty::numeric AS remaining_qty,
        sr.unit_label,
        sr.status,
        TO_CHAR(sr.expires_at, 'YYYY-MM-DD') AS expires_at,
        (sr.status = 'active' AND sr.remaining_qty > 0 AND sr.expires_at IS NOT NULL AND sr.expires_at < CURRENT_DATE) AS is_expired,
        sr.notes,
        sr.created_by,
        sr.created_by_name,
        sr.fulfilled_invoice_id,
        sr.released_by_name,
        sr.released_at,
        sr.created_at,
        sr.updated_at,
        p.name AS product_name,
        p.manufacturer AS manufacturer,
        p.retail_package,
        p.wholesale_package,
        COALESCE(sa.actual_stock, 0)::numeric AS actual_stock,
        COALESCE(ara.total_reserved, 0)::numeric AS product_total_reserved
      FROM stock_reservations sr
      JOIN products p ON p.id = sr.product_id
      LEFT JOIN stock_agg sa ON sa.warehouse_id = sr.warehouse_id AND sa.product_id = sr.product_id
      LEFT JOIN active_res_agg ara ON ara.warehouse_id = sr.warehouse_id AND ara.product_id = sr.product_id
      ${whereSql}
      ORDER BY
        CASE WHEN sr.status = 'active' THEN 0 ELSE 1 END ASC,
        sr.expires_at ASC NULLS LAST,
        sr.created_at DESC,
        sr.id DESC
      LIMIT 300
      `,
      params,
    ),
    db.query(
      `
      SELECT
        COUNT(*) FILTER (WHERE status = 'active' AND remaining_qty > 0)::int AS active_count,
        COALESCE(SUM(remaining_qty) FILTER (WHERE status = 'active' AND remaining_qty > 0), 0)::numeric AS active_total_qty,
        COUNT(*) FILTER (WHERE status = 'active' AND remaining_qty > 0 AND expires_at IS NOT NULL AND expires_at < CURRENT_DATE)::int AS expired_count,
        COUNT(DISTINCT product_id) FILTER (WHERE status = 'active' AND remaining_qty > 0)::int AS products_count
      FROM stock_reservations
      ${wid === 1 || wid === 2 ? "WHERE warehouse_id = $1" : ""}
      `,
      wid === 1 || wid === 2 ? [wid] : [],
    ),
  ]);

  const reservations = rowsRes.rows.map((r) => {
    const actualStock = round2(r.actual_stock);
    const totalReserved = round2(r.product_total_reserved);
    return {
      ...r,
      reserved_qty: round2(r.reserved_qty),
      remaining_qty: round2(r.remaining_qty),
      actual_stock: actualStock,
      product_total_reserved: totalReserved,
      free_stock: Math.max(0, round2(actualStock - totalReserved)),
    };
  });

  const s = summaryRes.rows[0] || {};
  return {
    reservations,
    summary: {
      active_count: Number(s.active_count || 0),
      active_total_qty: round2(s.active_total_qty || 0),
      expired_count: Number(s.expired_count || 0),
      products_count: Number(s.products_count || 0),
    },
  };
}

async function createReservation(db = pool, payload = {}, user = null) {
  await ensureStockReservationsSchema(db);
  const productId = Number(payload.product_id);
  const warehouseId = Number(payload.warehouse_id || user?.branch_id || 2);
  const branchId = Number(payload.branch_id || warehouseId);
  const qty = round2(payload.reserved_qty ?? payload.quantity);
  const customerName = String(payload.customer_name || "").trim();
  const customerPhone = String(payload.customer_phone || "").trim() || null;
  const customerId = payload.customer_id ? Number(payload.customer_id) : null;
  const expiresAt = String(payload.expires_at || "").trim() || null;
  const notes = String(payload.notes || "").trim() || null;
  const variantId = Number(payload.variant_id || 0);

  if (!Number.isInteger(productId) || productId <= 0) {
    const err = new Error("يرجى اختيار صنف صحيح");
    err.status = 400;
    throw err;
  }
  if (warehouseId !== 1 && warehouseId !== 2) {
    const err = new Error("الفرع / المخزن غير صحيح (المعرض أو المخزن الرئيسي فقط)");
    err.status = 400;
    throw err;
  }
  if (!customerName) {
    const err = new Error("يرجى إدخال اسم العميل أو الشخص صاحب الحجز");
    err.status = 400;
    throw err;
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    const err = new Error("الكمية المحجوزة يجب أن تكون أكبر من صفر");
    err.status = 400;
    throw err;
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const prodRes = await client.query(
      `SELECT id, name, retail_package, wholesale_package FROM products WHERE id = $1`,
      [productId],
    );
    if (prodRes.rows.length === 0) {
      const err = new Error("الصنف غير موجود");
      err.status = 404;
      throw err;
    }
    const product = prodRes.rows[0];
    const unitLabel =
      String(payload.unit_label || "").trim() ||
      (warehouseId === 1 ? product.retail_package : product.wholesale_package) ||
      null;

    const availability = await getProductStockAndReserved(client, productId, warehouseId, {
      forUpdate: true,
    });
    if (qty > availability.free_stock) {
      const branchLabel = warehouseId === 1 ? "المعرض (القطاعي)" : "المخزن (الجملة)";
      const err = new Error(
        `الرصيد الحر المتاح للحجز في ${branchLabel} هو ${availability.free_stock} فقط (الرصيد الفعلي: ${availability.actual_stock}، المحجوز مسبقاً: ${availability.reserved_qty})`,
      );
      err.status = 400;
      throw err;
    }

    const insertRes = await client.query(
      `
      INSERT INTO stock_reservations (
        product_id, variant_id, warehouse_id, branch_id,
        customer_id, customer_name, customer_phone,
        reserved_qty, remaining_qty, unit_label,
        status, expires_at, notes, created_by, created_by_name
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,'active',$10,$11,$12,$13)
      RETURNING *
      `,
      [
        productId,
        variantId,
        warehouseId,
        branchId,
        customerId,
        customerName,
        customerPhone,
        qty,
        unitLabel,
        expiresAt,
        notes,
        user?.id || null,
        user?.username || user?.name || null,
      ],
    );

    const updatedAvail = await getProductStockAndReserved(client, productId, warehouseId);
    await client.query("COMMIT");
    return {
      reservation: insertRes.rows[0],
      availability: updatedAvail,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function updateReservation(db = pool, id, payload = {}, user = null) {
  await ensureStockReservationsSchema(db);
  const resvId = Number(id);
  if (!Number.isInteger(resvId) || resvId <= 0) {
    const err = new Error("رقم الحجز غير صحيح");
    err.status = 400;
    throw err;
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const curRes = await client.query(
      `SELECT * FROM stock_reservations WHERE id = $1 FOR UPDATE`,
      [resvId],
    );
    if (curRes.rows.length === 0) {
      const err = new Error("الحجز غير موجود");
      err.status = 404;
      throw err;
    }
    const cur = curRes.rows[0];
    if (cur.status !== "active") {
      const err = new Error("لا يمكن تعديل حجز منتهي أو ملغى");
      err.status = 400;
      throw err;
    }

    const nextCustomerName =
      payload.customer_name !== undefined
        ? String(payload.customer_name || "").trim()
        : cur.customer_name;
    if (!nextCustomerName) {
      const err = new Error("يرجى إدخال اسم صاحب الحجز");
      err.status = 400;
      throw err;
    }
    const nextCustomerPhone =
      payload.customer_phone !== undefined
        ? String(payload.customer_phone || "").trim() || null
        : cur.customer_phone;
    const nextExpiresAt =
      payload.expires_at !== undefined
        ? String(payload.expires_at || "").trim() || null
        : cur.expires_at;
    const nextNotes =
      payload.notes !== undefined
        ? String(payload.notes || "").trim() || null
        : cur.notes;

    const oldRemaining = round2(cur.remaining_qty);
    const nextRemaining =
      payload.remaining_qty !== undefined || payload.reserved_qty !== undefined
        ? round2(payload.remaining_qty ?? payload.reserved_qty)
        : oldRemaining;

    if (!Number.isFinite(nextRemaining) || nextRemaining <= 0) {
      const err = new Error("الكمية المحجوزة المتبقية يجب أن تكون أكبر من صفر");
      err.status = 400;
      throw err;
    }

    const avail = await getProductStockAndReserved(client, cur.product_id, cur.warehouse_id);
    const maxAllowedForRow = round2(avail.free_stock + oldRemaining);
    if (nextRemaining > maxAllowedForRow) {
      const err = new Error(
        `الحد الأقصى المتاح لهذا الحجز هو ${maxAllowedForRow} (المتاح الحر + المحجوز الحالي)`,
      );
      err.status = 400;
      throw err;
    }

    const nextReservedTotal = Math.max(round2(cur.reserved_qty), nextRemaining);
    const updRes = await client.query(
      `
      UPDATE stock_reservations
      SET customer_name = $1,
          customer_phone = $2,
          reserved_qty = $3,
          remaining_qty = $4,
          expires_at = $5,
          notes = $6,
          updated_at = NOW()
      WHERE id = $7
      RETURNING *
      `,
      [
        nextCustomerName,
        nextCustomerPhone,
        nextReservedTotal,
        nextRemaining,
        nextExpiresAt,
        nextNotes,
        resvId,
      ],
    );

    await client.query("COMMIT");
    return {
      reservation: updRes.rows[0],
      updated_by: user?.username || null,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function releaseReservation(db = pool, id, { release_qty, mode = "cancel", reason = "" } = {}, user = null) {
  await ensureStockReservationsSchema(db);
  const resvId = Number(id);
  if (!Number.isInteger(resvId) || resvId <= 0) {
    const err = new Error("رقم الحجز غير صحيح");
    err.status = 400;
    throw err;
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const curRes = await client.query(
      `SELECT * FROM stock_reservations WHERE id = $1 FOR UPDATE`,
      [resvId],
    );
    if (curRes.rows.length === 0) {
      const err = new Error("الحجز غير موجود");
      err.status = 404;
      throw err;
    }
    const cur = curRes.rows[0];
    if (cur.status !== "active") {
      await client.query("COMMIT");
      return { reservation: cur, alreadyClosed: true };
    }

    const oldRem = round2(cur.remaining_qty);
    const relNum = release_qty !== undefined && release_qty !== null ? round2(release_qty) : null;
    const isPartial = relNum !== null && Number.isFinite(relNum) && relNum > 0 && relNum < oldRem;

    const cleanReason = String(reason || "").trim();
    const noteAppend = cleanReason ? `${cur.notes ? cur.notes + " | " : ""}${cleanReason}` : cur.notes;

    let updRes;
    if (isPartial) {
      const nextRem = round2(oldRem - relNum);
      updRes = await client.query(
        `
        UPDATE stock_reservations
        SET remaining_qty = $1,
            notes = $2,
            updated_at = NOW()
        WHERE id = $3
        RETURNING *
        `,
        [nextRem, noteAppend, resvId],
      );
    } else {
      const finalStatus = mode === "fulfill" ? "fulfilled" : "cancelled";
      updRes = await client.query(
        `
        UPDATE stock_reservations
        SET remaining_qty = 0,
            status = $1,
            notes = $2,
            released_by = $3,
            released_by_name = $4,
            released_at = NOW(),
            updated_at = NOW()
        WHERE id = $5
        RETURNING *
        `,
        [
          finalStatus,
          noteAppend,
          user?.id || null,
          user?.username || user?.name || null,
          resvId,
        ],
      );
    }

    await client.query("COMMIT");
    return { reservation: updRes.rows[0] };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Consumes active reservations atomically inside an invoice transaction AFTER stock deduction.
 * Ensures invariant: total active remaining_qty on (product_id, warehouse_id) <= post-sale physical stock.
 */
async function applyInvoiceReservationConsumption(
  client,
  { warehouseId, invoiceId, customerId, customerName, items, reservationActions, user = null },
) {
  await ensureStockReservationsSchema(client);
  const wid = Number(warehouseId);
  if (!Array.isArray(items) || items.length === 0 || (wid !== 1 && wid !== 2)) {
    return { consumedCount: 0, consumedQty: 0 };
  }

  // Aggregate sold non-return quantity per product_id
  const soldByProduct = new Map();
  for (const it of items) {
    const isReturn = Boolean(it?.itemIsReturn ?? it?.is_return);
    if (isReturn) continue;
    const pid = Number(it?.product_id || 0);
    const qty = round2(it?.quantity || 0);
    if (pid > 0 && qty > 0) {
      soldByProduct.set(pid, round2((soldByProduct.get(pid) || 0) + qty));
    }
  }
  if (soldByProduct.size === 0) {
    return { consumedCount: 0, consumedQty: 0 };
  }

  const actionsByPid = new Map();
  if (Array.isArray(reservationActions)) {
    for (const act of reservationActions) {
      const pid = Number(act?.product_id || 0);
      if (pid > 0) actionsByPid.set(pid, act);
    }
  }

  const normCust = normalizeName(customerName);
  let consumedCount = 0;
  let consumedQty = 0;

  for (const [pid, soldQty] of soldByProduct.entries()) {
    const action = actionsByPid.get(pid);
    if (!action) continue;

    const activeRes = await client.query(
      `
      SELECT *
      FROM stock_reservations
      WHERE product_id = $1
        AND warehouse_id = $2
        AND status = 'active'
        AND remaining_qty > 0
      ORDER BY expires_at ASC NULLS LAST, created_at ASC, id ASC
      FOR UPDATE
      `,
      [pid, wid],
    );
    if (activeRes.rows.length === 0) continue;

    const rows = activeRes.rows;
    const requestedIds = new Set(
      Array.isArray(action.reservation_ids)
        ? action.reservation_ids.map((n) => Number(n)).filter((n) => n > 0)
        : [],
    );

    const deductRow = async (row, takeQty, auditSuffix) => {
      const rem = round2(row.remaining_qty);
      const cut = Math.min(rem, round2(takeQty));
      if (cut <= 0) return 0;

      const nextRem = round2(rem - cut);
      const isDone = nextRem <= 0.001;
      const nextNote = auditSuffix
        ? `${row.notes ? row.notes + " | " : ""}${auditSuffix}`
        : row.notes;

      await client.query(
        `
        UPDATE stock_reservations
        SET remaining_qty = $1::numeric,
            status = $2::varchar(24),
            notes = $3::text,
            fulfilled_invoice_id = CASE WHEN $2::varchar(24) = 'fulfilled' THEN $4::int ELSE fulfilled_invoice_id END,
            released_by = CASE WHEN $2::varchar(24) = 'fulfilled' THEN COALESCE(released_by, $5::int) ELSE released_by END,
            released_by_name = CASE WHEN $2::varchar(24) = 'fulfilled' THEN COALESCE(released_by_name, $6::varchar(120)) ELSE released_by_name END,
            released_at = CASE WHEN $2::varchar(24) = 'fulfilled' THEN NOW() ELSE released_at END,
            updated_at = NOW()
        WHERE id = $7::int
        `,
        [
          isDone ? 0 : nextRem,
          isDone ? "fulfilled" : "active",
          nextNote,
          invoiceId,
          user?.id || null,
          user?.username || user?.name || null,
          row.id,
        ],
      );
      row.remaining_qty = isDone ? 0 : nextRem;
      consumedCount += 1;
      consumedQty = round2(consumedQty + cut);
      return cut;
    };

    if (action.mode === "fulfill_customer") {
      let toFulfill = soldQty;
      for (const row of rows) {
        if (toFulfill <= 0) break;
        const matchesId = requestedIds.size > 0 && requestedIds.has(Number(row.id));
        const matchesCustomerId =
          customerId && row.customer_id && Number(row.customer_id) === Number(customerId);
        const matchesCustomerName =
          normCust && normalizeName(row.customer_name) === normCust;
        if (matchesId || matchesCustomerId || matchesCustomerName) {
          const cut = await deductRow(row, toFulfill, `صرف جزئي/كلي لفاتورة #${invoiceId}`);
          toFulfill = round2(toFulfill - cut);
        }
      }
    }

    // Re-check post-sale physical stock invariant for BOTH modes (consume_override OR overflow after customer fulfill)
    const stockRes = await client.query(
      `SELECT COALESCE(SUM(quantity), 0)::numeric AS actual_stock
       FROM stock
       WHERE product_id = $1 AND warehouse_id = $2`,
      [pid, wid],
    );
    const postSaleActual = Math.max(0, round2(stockRes.rows[0]?.actual_stock || 0));
    const currentTotalReserved = round2(
      rows.reduce((s, r) => s + round2(r.remaining_qty), 0),
    );
    let overflowToTrim = round2(currentTotalReserved - postSaleActual);
    if (overflowToTrim > 0) {
      for (const row of rows) {
        if (overflowToTrim <= 0) break;
        if (round2(row.remaining_qty) <= 0) continue;
        const cut = await deductRow(row, overflowToTrim, `تم السحب من الحجز لفاتورة #${invoiceId}`);
        overflowToTrim = round2(overflowToTrim - cut);
      }
    }
  }

  return { consumedCount, consumedQty };
}

module.exports = {
  ensureStockReservationsSchema,
  getProductStockAndReserved,
  getActiveReservationsMap,
  listReservations,
  createReservation,
  updateReservation,
  releaseReservation,
  applyInvoiceReservationConsumption,
};
