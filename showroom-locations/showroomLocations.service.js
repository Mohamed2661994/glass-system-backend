const DEFAULT_ZONES = ["A", "B", "C", "D", "E", "F", "G", "H"];

let schemaInitialized = false;
let schemaInitPromise = null;

function normalizeZoneCode(zone) {
  return String(zone || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
}

function parsePositiveInt(val) {
  const n = Number(val);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function formatColumnCode(zoneCode, columnNumber) {
  const z = normalizeZoneCode(zoneCode);
  const col = String(Number(columnNumber)).padStart(2, "0");
  return `${z}-${col}`;
}

function formatSlotCode(zoneCode, columnNumber, slotNumber) {
  return `${formatColumnCode(zoneCode, columnNumber)}-${Number(slotNumber)}`;
}

function formatFullCode(zoneCode, columnNumber, slotNumber, barcode, productId, patternLabel) {
  const codeSuffix = String(barcode || "").trim() || String(productId);
  const base = `${formatSlotCode(zoneCode, columnNumber, slotNumber)}-${codeSuffix}`;
  const cleanPattern = String(patternLabel || "").trim();
  return cleanPattern ? `${base} (${cleanPattern})` : base;
}

function formatLocationRow(row, otherLocations = []) {
  const zoneCode = normalizeZoneCode(row.zone_code);
  const columnNumber = Number(row.column_number);
  const slotNumber = Number(row.slot_number);
  const productId = Number(row.product_id);
  const barcode = row.barcode ? String(row.barcode).trim() : null;
  const patternLabel = row.pattern_label ? String(row.pattern_label).trim() : null;

  return {
    id: Number(row.id),
    branch_id: Number(row.branch_id || 1),
    zone_code: zoneCode,
    zone_label: row.zone_label || null,
    column_number: columnNumber,
    slot_number: slotNumber,
    column_code: formatColumnCode(zoneCode, columnNumber),
    slot_code: formatSlotCode(zoneCode, columnNumber, slotNumber),
    full_code: formatFullCode(zoneCode, columnNumber, slotNumber, barcode, productId, patternLabel),
    pattern_label: patternLabel,
    product_id: productId,
    product_name: row.product_name || "",
    manufacturer: row.manufacturer || null,
    barcode,
    retail_package: row.retail_package || null,
    retail_price: row.retail_price != null ? Number(row.retail_price) : null,
    showroom_stock: row.showroom_stock != null ? Number(row.showroom_stock) : 0,
    counted_qty: row.counted_qty != null ? Number(row.counted_qty) : 1,
    printed_count: row.printed_count != null ? Number(row.printed_count) : 0,
    last_printed_at: row.last_printed_at || null,
    notes: row.notes || null,
    created_by: row.created_by != null ? Number(row.created_by) : null,
    created_by_name: row.created_by_name || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    other_locations: otherLocations,
  };
}

async function ensureShowroomLocationsSchema(pool) {
  if (schemaInitialized) return;
  if (schemaInitPromise) return schemaInitPromise;

  schemaInitPromise = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS showroom_location_zones (
        zone_code VARCHAR(8) PRIMARY KEY,
        label VARCHAR(120),
        columns_count INTEGER NOT NULL DEFAULT 10 CHECK (columns_count >= 1 AND columns_count <= 99),
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS showroom_product_locations (
        id SERIAL PRIMARY KEY,
        branch_id INTEGER NOT NULL DEFAULT 1,
        zone_code VARCHAR(8) NOT NULL,
        column_number INTEGER NOT NULL CHECK (column_number >= 1 AND column_number <= 99),
        slot_number INTEGER NOT NULL CHECK (slot_number >= 1),
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        pattern_label VARCHAR(80),
        notes TEXT,
        created_by INTEGER,
        created_by_name VARCHAR(120),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      ALTER TABLE showroom_product_locations
        ADD COLUMN IF NOT EXISTS pattern_label VARCHAR(80);

      ALTER TABLE showroom_product_locations
        ADD COLUMN IF NOT EXISTS counted_qty INTEGER NOT NULL DEFAULT 1;

      ALTER TABLE showroom_product_locations
        ADD COLUMN IF NOT EXISTS printed_count INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE showroom_product_locations
        ADD COLUMN IF NOT EXISTS last_printed_at TIMESTAMP;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_showroom_loc_unique_slot
        ON showroom_product_locations (branch_id, zone_code, column_number, slot_number);

      DROP INDEX IF EXISTS idx_showroom_loc_unique_col_prod;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_showroom_loc_unique_col_prod_pattern
        ON showroom_product_locations (
          branch_id,
          zone_code,
          column_number,
          product_id,
          COALESCE(LOWER(TRIM(pattern_label)), '')
        );

      CREATE INDEX IF NOT EXISTS idx_showroom_loc_product
        ON showroom_product_locations (product_id);

      CREATE INDEX IF NOT EXISTS idx_showroom_loc_zone_col
        ON showroom_product_locations (zone_code, column_number);

      ALTER TABLE invoice_items
        ADD COLUMN IF NOT EXISTS showroom_location_id INTEGER;

      ALTER TABLE invoice_items
        ADD COLUMN IF NOT EXISTS showroom_slot_code VARCHAR(32);

      ALTER TABLE invoice_items
        ADD COLUMN IF NOT EXISTS showroom_pattern_label VARCHAR(80);

      ALTER TABLE invoice_items
        ADD COLUMN IF NOT EXISTS showroom_deducted_qty INTEGER NOT NULL DEFAULT 0;
    `);

    for (let i = 0; i < DEFAULT_ZONES.length; i++) {
      await pool.query(
        `
        INSERT INTO showroom_location_zones (zone_code, columns_count, sort_order)
        VALUES ($1, 10, $2)
        ON CONFLICT (zone_code) DO NOTHING
        `,
        [DEFAULT_ZONES[i], i + 1],
      );
    }

    schemaInitialized = true;
    console.log("✅ showroom_locations tables ready");
  })();

  try {
    await schemaInitPromise;
  } catch (err) {
    schemaInitPromise = null;
    throw err;
  }
}

async function fetchOtherLocationsByProduct(client, productIds, excludeZone, excludeCol) {
  if (!Array.isArray(productIds) || productIds.length === 0) return new Map();

  const res = await client.query(
    `
    SELECT spl.id, spl.product_id, spl.zone_code, spl.column_number, spl.slot_number, spl.pattern_label,
           z.label AS zone_label, p.barcode
    FROM showroom_product_locations spl
    LEFT JOIN showroom_location_zones z ON z.zone_code = spl.zone_code
    JOIN products p ON p.id = spl.product_id
    WHERE spl.branch_id = 1
      AND spl.product_id = ANY($1::int[])
      AND NOT (spl.zone_code = $2 AND spl.column_number = $3)
    ORDER BY spl.zone_code ASC, spl.column_number ASC, spl.slot_number ASC
    `,
    [productIds, excludeZone, excludeCol],
  );

  const map = new Map();
  for (const r of res.rows) {
    const pid = Number(r.product_id);
    if (!map.has(pid)) map.set(pid, []);
    const patternLabel = r.pattern_label ? String(r.pattern_label).trim() : null;
    map.get(pid).push({
      id: Number(r.id),
      zone_code: normalizeZoneCode(r.zone_code),
      zone_label: r.zone_label || null,
      column_number: Number(r.column_number),
      slot_number: Number(r.slot_number),
      column_code: formatColumnCode(r.zone_code, r.column_number),
      slot_code: formatSlotCode(r.zone_code, r.column_number, r.slot_number),
      full_code: formatFullCode(r.zone_code, r.column_number, r.slot_number, r.barcode, pid, patternLabel),
      pattern_label: patternLabel,
    });
  }
  return map;
}

async function fetchEnrichedItemById(client, id) {
  const res = await client.query(
    `
    SELECT spl.*, z.label AS zone_label,
           p.name AS product_name, p.manufacturer, p.barcode, p.retail_package, p.retail_price,
           COALESCE((
             SELECT SUM(s.quantity)
             FROM stock s
             WHERE s.product_id = spl.product_id AND s.warehouse_id = 1
           ), 0) AS showroom_stock
    FROM showroom_product_locations spl
    LEFT JOIN showroom_location_zones z ON z.zone_code = spl.zone_code
    JOIN products p ON p.id = spl.product_id
    WHERE spl.id = $1
    LIMIT 1
    `,
    [id],
  );
  if (!res.rows.length) return null;
  const row = res.rows[0];
  const otherMap = await fetchOtherLocationsByProduct(
    client,
    [Number(row.product_id)],
    normalizeZoneCode(row.zone_code),
    Number(row.column_number),
  );
  return formatLocationRow(row, otherMap.get(Number(row.product_id)) || []);
}

async function getZonesWithStats(pool) {
  await ensureShowroomLocationsSchema(pool);

  const [zonesRes, colCountsRes, totalsRes] = await Promise.all([
    pool.query(
      `SELECT zone_code, label, columns_count, sort_order, updated_at
       FROM showroom_location_zones
       ORDER BY sort_order ASC, zone_code ASC`,
    ),
    pool.query(
      `SELECT zone_code, column_number,
              COUNT(*)::int AS cnt,
              COALESCE(SUM(COALESCE(counted_qty, 1)), 0)::int AS qty_sum
       FROM showroom_product_locations
       WHERE branch_id = 1
       GROUP BY zone_code, column_number`,
    ),
    pool.query(
      `SELECT COUNT(*)::int AS total_assignments,
              COUNT(DISTINCT product_id)::int AS total_products,
              COALESCE(SUM(COALESCE(counted_qty, 1)), 0)::int AS total_counted_qty,
              COUNT(*) FILTER (WHERE COALESCE(printed_count, 0) > 0)::int AS printed_slots,
              COALESCE(SUM(COALESCE(printed_count, 0)), 0)::int AS total_prints
       FROM showroom_product_locations
       WHERE branch_id = 1`,
    ),
  ]);

  const byZone = new Map();
  for (const row of colCountsRes.rows) {
    const z = normalizeZoneCode(row.zone_code);
    if (!byZone.has(z)) byZone.set(z, { total: 0, totalQty: 0, cols: {}, colQtys: {} });
    const entry = byZone.get(z);
    const cnt = Number(row.cnt || 0);
    const qtySum = Number(row.qty_sum || 0);
    const colNum = Number(row.column_number);
    entry.cols[colNum] = cnt;
    entry.colQtys[colNum] = qtySum;
    entry.total += cnt;
    entry.totalQty += qtySum;
  }

  const zones = zonesRes.rows.map((zRow) => {
    const zCode = normalizeZoneCode(zRow.zone_code);
    const stats = byZone.get(zCode) || { total: 0, totalQty: 0, cols: {}, colQtys: {} };
    return {
      zone_code: zCode,
      label: zRow.label || null,
      columns_count: Number(zRow.columns_count || 10),
      sort_order: Number(zRow.sort_order || 0),
      total_items: stats.total,
      total_qty: stats.totalQty,
      occupied_columns: stats.cols,
      column_quantities: stats.colQtys,
      updated_at: zRow.updated_at,
    };
  });

  return {
    zones,
    total_assignments: Number(totalsRes.rows[0]?.total_assignments || 0),
    total_products: Number(totalsRes.rows[0]?.total_products || 0),
    total_counted_qty: Number(totalsRes.rows[0]?.total_counted_qty || 0),
    printed_slots: Number(totalsRes.rows[0]?.printed_slots || 0),
    total_prints: Number(totalsRes.rows[0]?.total_prints || 0),
  };
}

async function upsertZone(pool, { zone_code, label, columns_count }) {
  await ensureShowroomLocationsSchema(pool);
  const z = normalizeZoneCode(zone_code);
  if (!z) {
    const err = new Error("رمز المنطقة غير صالح");
    err.status = 400;
    throw err;
  }
  const cols = parsePositiveInt(columns_count);
  if (!cols || cols > 99) {
    const err = new Error("عدد الأعمدة لازم يكون بين 1 و 99");
    err.status = 400;
    throw err;
  }

  const maxColRes = await pool.query(
    `SELECT COALESCE(MAX(column_number), 0)::int AS max_col
     FROM showroom_product_locations
     WHERE branch_id = 1 AND zone_code = $1`,
    [z],
  );
  const maxOccupied = Number(maxColRes.rows[0]?.max_col || 0);
  if (cols < maxOccupied) {
    const err = new Error(
      `لا يمكن تقليل أعمدة المنطقة ${z} إلى ${cols} لأن العمود ${formatColumnCode(z, maxOccupied)} يحتوي على أصناف مسكنة`,
    );
    err.status = 400;
    throw err;
  }

  const cleanLabel = typeof label === "string" ? label.trim().slice(0, 120) || null : null;
  const sortOrderRes = await pool.query(
    `SELECT COALESCE(MAX(sort_order), 0)::int + 1 AS next_order FROM showroom_location_zones`,
  );
  const defaultOrder = DEFAULT_ZONES.indexOf(z) >= 0 ? DEFAULT_ZONES.indexOf(z) + 1 : Number(sortOrderRes.rows[0]?.next_order || 99);

  const upsertRes = await pool.query(
    `
    INSERT INTO showroom_location_zones (zone_code, label, columns_count, sort_order, updated_at)
    VALUES ($1, $2, $3, $4, NOW())
    ON CONFLICT (zone_code) DO UPDATE
      SET label = CASE WHEN $2::text IS NOT NULL THEN $2 ELSE showroom_location_zones.label END,
          columns_count = $3,
          updated_at = NOW()
    RETURNING zone_code, label, columns_count, sort_order, updated_at
    `,
    [z, label === undefined ? null : cleanLabel || "", cols, defaultOrder],
  );

  const row = upsertRes.rows[0];
  if (row && row.label === "") {
    await pool.query(`UPDATE showroom_location_zones SET label = NULL WHERE zone_code = $1`, [z]);
    row.label = null;
  }
  return row;
}

async function getColumnItems(pool, { zone_code, column_number }) {
  await ensureShowroomLocationsSchema(pool);
  const z = normalizeZoneCode(zone_code);
  const col = parsePositiveInt(column_number);
  if (!z || !col || col > 99) {
    const err = new Error("رمز المنطقة أو رقم العمود غير صالح");
    err.status = 400;
    throw err;
  }

  const [zoneRes, itemsRes] = await Promise.all([
    pool.query(`SELECT zone_code, label, columns_count FROM showroom_location_zones WHERE zone_code = $1`, [z]),
    pool.query(
      `
      SELECT spl.*, z.label AS zone_label,
             p.name AS product_name, p.manufacturer, p.barcode, p.retail_package, p.retail_price,
             COALESCE((
               SELECT SUM(s.quantity)
               FROM stock s
               WHERE s.product_id = spl.product_id AND s.warehouse_id = 1
             ), 0) AS showroom_stock
      FROM showroom_product_locations spl
      LEFT JOIN showroom_location_zones z ON z.zone_code = spl.zone_code
      JOIN products p ON p.id = spl.product_id
      WHERE spl.branch_id = 1 AND spl.zone_code = $1 AND spl.column_number = $2
      ORDER BY spl.slot_number ASC, spl.id ASC
      `,
      [z, col],
    ),
  ]);

  const pids = itemsRes.rows.map((r) => Number(r.product_id));
  const otherMap = await fetchOtherLocationsByProduct(pool, pids, z, col);
  const items = itemsRes.rows.map((r) =>
    formatLocationRow(r, otherMap.get(Number(r.product_id)) || []),
  );
  const maxSlot = items.reduce((m, it) => Math.max(m, it.slot_number), 0);

  return {
    zone_code: z,
    zone_label: zoneRes.rows[0]?.label || null,
    columns_count: Number(zoneRes.rows[0]?.columns_count || 10),
    column_number: col,
    column_code: formatColumnCode(z, col),
    next_slot: maxSlot + 1,
    items,
  };
}

async function assignProductToColumn(
  pool,
  { zone_code, column_number, product_id, slot_number = null, pattern_label = null, counted_qty = 1, notes = null, user = null },
) {
  await ensureShowroomLocationsSchema(pool);
  const z = normalizeZoneCode(zone_code);
  const col = parsePositiveInt(column_number);
  const pid = parsePositiveInt(product_id);
  const cleanPattern = typeof pattern_label === "string" ? pattern_label.trim().slice(0, 80) || null : null;
  const parsedCounted = Number(counted_qty);
  const finalCountedQty = Number.isInteger(parsedCounted) && parsedCounted >= 0 && parsedCounted <= 100000 ? parsedCounted : 1;
  if (!z || !col || col > 99 || !pid) {
    const err = new Error("بيانات المنطقة والعمود والصنف مطلوبة");
    err.status = 400;
    throw err;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const prodCheck = await client.query(`SELECT id, name FROM products WHERE id = $1 LIMIT 1`, [pid]);
    if (!prodCheck.rows.length) {
      const err = new Error("الصنف غير موجود");
      err.status = 404;
      throw err;
    }

    await client.query(
      `
      INSERT INTO showroom_location_zones (zone_code, columns_count, sort_order)
      VALUES ($1, GREATEST(10, $2), 99)
      ON CONFLICT (zone_code) DO UPDATE
        SET columns_count = GREATEST(showroom_location_zones.columns_count, $2),
            updated_at = NOW()
      `,
      [z, col],
    );

    const existingInCol = await client.query(
      `
      SELECT id FROM showroom_product_locations
      WHERE branch_id = 1
        AND zone_code = $1
        AND column_number = $2
        AND product_id = $3
        AND COALESCE(LOWER(TRIM(pattern_label)), '') = COALESCE(LOWER(TRIM($4)), '')
      FOR UPDATE
      `,
      [z, col, pid, cleanPattern || ""],
    );

    if (existingInCol.rows.length > 0) {
      const existingItem = await fetchEnrichedItemById(client, existingInCol.rows[0].id);
      await client.query("COMMIT");
      return {
        already_in_column: true,
        item: existingItem,
        other_locations: existingItem?.other_locations || [],
      };
    }

    // Lock existing rows in this column before computing next slot
    const colSlots = await client.query(
      `
      SELECT id, slot_number
      FROM showroom_product_locations
      WHERE branch_id = 1 AND zone_code = $1 AND column_number = $2
      FOR UPDATE
      `,
      [z, col],
    );

    const requestedSlot = parsePositiveInt(slot_number);
    const maxSlot = colSlots.rows.reduce((m, r) => Math.max(m, Number(r.slot_number || 0)), 0);
    const assignedSlot = requestedSlot || maxSlot + 1;

    if (requestedSlot && colSlots.rows.some((r) => Number(r.slot_number) === requestedSlot)) {
      const err = new Error(`رقم المكان ${formatSlotCode(z, col, requestedSlot)} مستخدم بالفعل`);
      err.status = 409;
      throw err;
    }

    const cleanNotes = typeof notes === "string" ? notes.trim() || null : null;
    const ins = await client.query(
      `
      INSERT INTO showroom_product_locations
        (branch_id, zone_code, column_number, slot_number, product_id, pattern_label, counted_qty, notes, created_by, created_by_name)
      VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING id
      `,
      [z, col, assignedSlot, pid, cleanPattern, finalCountedQty, cleanNotes, user?.id || null, user?.username || null],
    );

    const item = await fetchEnrichedItemById(client, ins.rows[0].id);
    await client.query("COMMIT");

    return {
      already_in_column: false,
      item,
      other_locations: item?.other_locations || [],
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function updateLocationItem(pool, { id, pattern_label, notes, counted_qty }) {
  await ensureShowroomLocationsSchema(pool);
  const locId = parsePositiveInt(id);
  if (!locId) {
    const err = new Error("معرف السجل غير صالح");
    err.status = 400;
    throw err;
  }

  const sets = ["updated_at = NOW()"];
  const params = [locId];

  if (pattern_label !== undefined) {
    const cleanPattern =
      typeof pattern_label === "string"
        ? pattern_label.trim().slice(0, 80) || null
        : null;
    params.push(cleanPattern);
    sets.push(`pattern_label = $${params.length}`);
  }
  if (counted_qty !== undefined) {
    const q = Number(counted_qty);
    if (!Number.isInteger(q) || q < 0 || q > 100000) {
      const err = new Error("الكمية لازم تكون رقم صحيح غير سالب");
      err.status = 400;
      throw err;
    }
    params.push(q);
    sets.push(`counted_qty = $${params.length}`);
  }
  if (notes !== undefined) {
    const cleanNotes = typeof notes === "string" ? notes.trim() || null : null;
    params.push(cleanNotes);
    sets.push(`notes = $${params.length}`);
  }

  try {
    const upd = await pool.query(
      `UPDATE showroom_product_locations SET ${sets.join(", ")} WHERE id = $1 AND branch_id = 1 RETURNING id`,
      params,
    );
    if (!upd.rows.length) {
      const err = new Error("السجل غير موجود");
      err.status = 404;
      throw err;
    }
    return fetchEnrichedItemById(pool, locId);
  } catch (err) {
    if (err?.code === "23505") {
      const dupErr = new Error("هذا الصنف بنفس الرسمة/اللون مسكّن بالفعل في نفس العمود");
      dupErr.status = 409;
      throw dupErr;
    }
    throw err;
  }
}

async function moveLocationItem(pool, { id, target_zone_code, target_column_number }) {
  await ensureShowroomLocationsSchema(pool);
  const locId = parsePositiveInt(id);
  const tz = normalizeZoneCode(target_zone_code);
  const tCol = parsePositiveInt(target_column_number);
  if (!locId || !tz || !tCol || tCol > 99) {
    const err = new Error("بيانات النقل غير صالحة");
    err.status = 400;
    throw err;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const curRes = await client.query(
      `SELECT * FROM showroom_product_locations WHERE id = $1 AND branch_id = 1 FOR UPDATE`,
      [locId],
    );
    if (!curRes.rows.length) {
      const err = new Error("السجل غير موجود");
      err.status = 404;
      throw err;
    }
    const cur = curRes.rows[0];

    if (normalizeZoneCode(cur.zone_code) === tz && Number(cur.column_number) === tCol) {
      const sameItem = await fetchEnrichedItemById(client, locId);
      await client.query("COMMIT");
      return sameItem;
    }

    const dupCheck = await client.query(
      `SELECT id FROM showroom_product_locations
       WHERE branch_id = 1
         AND zone_code = $1
         AND column_number = $2
         AND product_id = $3
         AND COALESCE(LOWER(TRIM(pattern_label)), '') = COALESCE(LOWER(TRIM($4)), '')
       FOR UPDATE`,
      [tz, tCol, cur.product_id, cur.pattern_label || ""],
    );
    if (dupCheck.rows.length > 0) {
      const err = new Error(
        `هذا الصنف مسكّن بالفعل في ${formatColumnCode(tz, tCol)} بنفس التمييز`,
      );
      err.status = 409;
      throw err;
    }

    await client.query(
      `
      INSERT INTO showroom_location_zones (zone_code, columns_count, sort_order)
      VALUES ($1, GREATEST(10, $2), 99)
      ON CONFLICT (zone_code) DO UPDATE
        SET columns_count = GREATEST(showroom_location_zones.columns_count, $2),
            updated_at = NOW()
      `,
      [tz, tCol],
    );

    const targetRows = await client.query(
      `SELECT id, slot_number FROM showroom_product_locations
       WHERE branch_id = 1 AND zone_code = $1 AND column_number = $2
       FOR UPDATE`,
      [tz, tCol],
    );
    const nextSlot =
      targetRows.rows.reduce((m, r) => Math.max(m, Number(r.slot_number || 0)), 0) + 1;

    await client.query(
      `
      UPDATE showroom_product_locations
      SET zone_code = $1, column_number = $2, slot_number = $3, updated_at = NOW()
      WHERE id = $4
      `,
      [tz, tCol, nextSlot, locId],
    );

    const updated = await fetchEnrichedItemById(client, locId);
    await client.query("COMMIT");
    return updated;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function reorderColumnItems(pool, { zone_code, column_number, ordered_ids }) {
  await ensureShowroomLocationsSchema(pool);
  const z = normalizeZoneCode(zone_code);
  const col = parsePositiveInt(column_number);
  if (!z || !col || col > 99) {
    const err = new Error("بيانات العمود غير صالحة");
    err.status = 400;
    throw err;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const curRes = await client.query(
      `
      SELECT id FROM showroom_product_locations
      WHERE branch_id = 1 AND zone_code = $1 AND column_number = $2
      ORDER BY slot_number ASC, id ASC
      FOR UPDATE
      `,
      [z, col],
    );
    const curIds = curRes.rows.map((r) => Number(r.id));
    if (curIds.length === 0) {
      await client.query("COMMIT");
      return [];
    }

    let finalOrder = curIds;
    if (Array.isArray(ordered_ids) && ordered_ids.length > 0) {
      const requested = ordered_ids.map((x) => Number(x)).filter((x) => Number.isInteger(x));
      const curSet = new Set(curIds);
      const reqSet = new Set(requested);
      if (requested.length !== curIds.length || reqSet.size !== curSet.size || !requested.every((x) => curSet.has(x))) {
        const err = new Error("قائمة الترتيب لا تطابق أصناف العمود الحالي");
        err.status = 400;
        throw err;
      }
      finalOrder = requested;
    }

    // Shift to negative values first? CHECK constraint slot_number >= 1 prevents negative values!
    // Use high positive offset (100000 + index) then renumber cleanly 1..N inside transaction.
    for (let i = 0; i < finalOrder.length; i++) {
      await client.query(
        `UPDATE showroom_product_locations SET slot_number = $1 WHERE id = $2`,
        [100000 + i + 1, finalOrder[i]],
      );
    }
    for (let i = 0; i < finalOrder.length; i++) {
      await client.query(
        `UPDATE showroom_product_locations SET slot_number = $1, updated_at = NOW() WHERE id = $2`,
        [i + 1, finalOrder[i]],
      );
    }

    await client.query("COMMIT");
    return getColumnItems(pool, { zone_code: z, column_number: col });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function deleteLocationItem(pool, { id }) {
  await ensureShowroomLocationsSchema(pool);
  const locId = parsePositiveInt(id);
  if (!locId) {
    const err = new Error("معرف السجل غير صالح");
    err.status = 400;
    throw err;
  }

  const delRes = await pool.query(
    `DELETE FROM showroom_product_locations WHERE id = $1 AND branch_id = 1 RETURNING *`,
    [locId],
  );
  if (!delRes.rows.length) {
    const err = new Error("السجل غير موجود");
    err.status = 404;
    throw err;
  }
  return delRes.rows[0];
}

async function getActiveLocationsMap(pool) {
  await ensureShowroomLocationsSchema(pool);

  const res = await pool.query(`
    SELECT spl.id, spl.product_id, spl.zone_code, spl.column_number, spl.slot_number,
           spl.pattern_label, COALESCE(spl.counted_qty, 1)::int AS counted_qty, spl.notes,
           z.label AS zone_label, p.barcode
    FROM showroom_product_locations spl
    LEFT JOIN showroom_location_zones z ON z.zone_code = spl.zone_code
    JOIN products p ON p.id = spl.product_id
    WHERE spl.branch_id = 1
    ORDER BY spl.zone_code ASC, spl.column_number ASC, spl.slot_number ASC, spl.id ASC
  `);

  const byProduct = {};
  for (const r of res.rows) {
    const pid = Number(r.product_id);
    if (!byProduct[pid]) byProduct[pid] = [];
    const patternLabel = r.pattern_label ? String(r.pattern_label).trim() : null;
    byProduct[pid].push({
      id: Number(r.id),
      zone_code: normalizeZoneCode(r.zone_code),
      zone_label: r.zone_label || null,
      column_number: Number(r.column_number),
      slot_number: Number(r.slot_number),
      column_code: formatColumnCode(r.zone_code, r.column_number),
      slot_code: formatSlotCode(r.zone_code, r.column_number, r.slot_number),
      full_code: formatFullCode(r.zone_code, r.column_number, r.slot_number, r.barcode, pid, patternLabel),
      pattern_label: patternLabel,
      counted_qty: Number(r.counted_qty ?? 1),
      notes: r.notes || null,
    });
  }

  return {
    byProduct,
    totalProducts: Object.keys(byProduct).length,
    totalAssignments: res.rows.length,
  };
}

async function searchLocations(pool, { q }) {
  await ensureShowroomLocationsSchema(pool);
  const clean = String(q || "").trim().toLowerCase();

  const res = await pool.query(`
    SELECT spl.*, z.label AS zone_label,
           p.name AS product_name, p.manufacturer, p.barcode, p.retail_package, p.retail_price,
           COALESCE((
             SELECT SUM(s.quantity)
             FROM stock s
             WHERE s.product_id = spl.product_id AND s.warehouse_id = 1
           ), 0) AS showroom_stock
    FROM showroom_product_locations spl
    LEFT JOIN showroom_location_zones z ON z.zone_code = spl.zone_code
    JOIN products p ON p.id = spl.product_id
    WHERE spl.branch_id = 1
    ORDER BY spl.zone_code ASC, spl.column_number ASC, spl.slot_number ASC
  `);

  const allFormatted = res.rows.map((r) => formatLocationRow(r, []));
  if (!clean) return allFormatted.slice(0, 80);

  const tokens = clean.split(/\s+/).filter(Boolean);
  return allFormatted
    .filter((item) => {
      const hay = [
        item.zone_code,
        item.zone_label,
        item.column_code,
        item.slot_code,
        item.full_code,
        item.pattern_label,
        item.product_name,
        item.manufacturer,
        item.barcode,
        String(item.product_id),
        item.notes,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return tokens.every((t) => hay.includes(t));
    })
    .slice(0, 80);
}

async function markSlotsPrinted(pool, { ids }) {
  await ensureShowroomLocationsSchema(pool);
  const cleanIds = Array.isArray(ids)
    ? Array.from(new Set(ids.map((x) => parsePositiveInt(x)).filter(Boolean))).slice(0, 500)
    : [];
  if (cleanIds.length === 0) {
    const err = new Error("لا توجد أصناف محددة للطباعة");
    err.status = 400;
    throw err;
  }

  const upd = await pool.query(
    `
    UPDATE showroom_product_locations
    SET printed_count = COALESCE(printed_count, 0) + 1,
        last_printed_at = NOW()
    WHERE branch_id = 1 AND id = ANY($1::int[])
    RETURNING id, printed_count, last_printed_at
    `,
    [cleanIds],
  );

  const totRes = await pool.query(
    `
    SELECT COUNT(*)::int AS total_slots,
           COUNT(*) FILTER (WHERE COALESCE(printed_count, 0) > 0)::int AS printed_slots,
           COALESCE(SUM(COALESCE(printed_count, 0)), 0)::int AS total_prints
    FROM showroom_product_locations
    WHERE branch_id = 1
    `,
  );

  const t = totRes.rows[0] || {};
  return {
    updated: upd.rows.map((r) => ({
      id: Number(r.id),
      printed_count: Number(r.printed_count || 0),
      last_printed_at: r.last_printed_at,
    })),
    printed_slots: Number(t.printed_slots || 0),
    total_prints: Number(t.total_prints || 0),
    total_slots: Number(t.total_slots || 0),
  };
}

async function getInventoryAuditComparison(pool) {
  await ensureShowroomLocationsSchema(pool);

  const [slotsRes, unassignedRes] = await Promise.all([
    pool.query(`
      SELECT spl.id, spl.zone_code, spl.column_number, spl.slot_number,
             spl.product_id, spl.pattern_label, spl.notes,
             COALESCE(spl.counted_qty, 1)::int AS counted_qty,
             COALESCE(spl.printed_count, 0)::int AS printed_count,
             spl.last_printed_at,
             z.label AS zone_label,
             p.name AS product_name, p.manufacturer, p.barcode, p.retail_package, p.retail_price,
             COALESCE((
               SELECT SUM(s.quantity)
               FROM stock s
               WHERE s.product_id = spl.product_id AND s.warehouse_id = 1
             ), 0)::numeric AS showroom_stock
      FROM showroom_product_locations spl
      LEFT JOIN showroom_location_zones z ON z.zone_code = spl.zone_code
      JOIN products p ON p.id = spl.product_id
      WHERE spl.branch_id = 1
      ORDER BY spl.zone_code ASC, spl.column_number ASC, spl.slot_number ASC, spl.id ASC
    `),
    pool.query(`
      SELECT p.id AS product_id, p.name AS product_name, p.manufacturer,
             p.barcode, p.retail_package, p.retail_price,
             SUM(s.quantity)::numeric AS showroom_stock
      FROM stock s
      JOIN products p ON p.id = s.product_id
      WHERE s.warehouse_id = 1
        AND NOT EXISTS (
          SELECT 1 FROM showroom_product_locations spl
          WHERE spl.branch_id = 1 AND spl.product_id = p.id
        )
      GROUP BY p.id, p.name, p.manufacturer, p.barcode, p.retail_package, p.retail_price
      HAVING SUM(s.quantity) > 0
      ORDER BY SUM(s.quantity) DESC, p.name ASC
    `),
  ]);

  const byProductMap = new Map();
  let totalPrintsCount = 0;
  let printedSlotsCount = 0;

  for (const row of slotsRes.rows) {
    const pid = Number(row.product_id);
    const zCode = normalizeZoneCode(row.zone_code);
    const colNum = Number(row.column_number);
    const slotNum = Number(row.slot_number);
    const barcode = row.barcode ? String(row.barcode).trim() : null;
    const patternLabel = row.pattern_label ? String(row.pattern_label).trim() : null;
    const countedQty = Number(row.counted_qty ?? 1);
    const printedCount = Number(row.printed_count ?? 0);

    totalPrintsCount += printedCount;
    if (printedCount > 0) printedSlotsCount += 1;

    if (!byProductMap.has(pid)) {
      byProductMap.set(pid, {
        product_id: pid,
        product_name: row.product_name || "",
        manufacturer: row.manufacturer || null,
        barcode,
        retail_package: row.retail_package || null,
        retail_price: row.retail_price != null ? Number(row.retail_price) : null,
        system_stock: Number(row.showroom_stock || 0),
        putaway_slots_count: 0,
        putaway_qty: 0,
        diff: 0,
        status: "match",
        zonesSet: new Set(),
        printed_slots: 0,
        total_prints: 0,
        locations: [],
      });
    }

    const entry = byProductMap.get(pid);
    entry.putaway_slots_count += 1;
    entry.putaway_qty += countedQty;
    entry.zonesSet.add(zCode);
    if (printedCount > 0) entry.printed_slots += 1;
    entry.total_prints += printedCount;
    entry.locations.push({
      id: Number(row.id),
      zone_code: zCode,
      zone_label: row.zone_label || null,
      column_number: colNum,
      slot_number: slotNum,
      column_code: formatColumnCode(zCode, colNum),
      slot_code: formatSlotCode(zCode, colNum, slotNum),
      full_code: formatFullCode(zCode, colNum, slotNum, barcode, pid, patternLabel),
      pattern_label: patternLabel,
      counted_qty: countedQty,
      printed_count: printedCount,
      last_printed_at: row.last_printed_at || null,
      notes: row.notes || null,
    });
  }

  let matchedCount = 0;
  let shortageCount = 0;
  let shortageUnits = 0;
  let surplusCount = 0;
  let surplusUnits = 0;
  let totalPutawayQty = 0;
  let totalSystemStockAssigned = 0;

  const items = Array.from(byProductMap.values()).map((entry) => {
    const diff = Number((entry.putaway_qty - entry.system_stock).toFixed(2));
    const status = diff === 0 ? "match" : diff < 0 ? "shortage" : "surplus";
    totalPutawayQty += entry.putaway_qty;
    totalSystemStockAssigned += entry.system_stock;

    if (status === "match") matchedCount += 1;
    else if (status === "shortage") {
      shortageCount += 1;
      shortageUnits += Math.abs(diff);
    } else {
      surplusCount += 1;
      surplusUnits += diff;
    }

    const zones = Array.from(entry.zonesSet).sort();
    delete entry.zonesSet;
    return {
      ...entry,
      diff,
      status,
      zones,
    };
  });

  items.sort((a, b) => {
    const aHasDiff = a.status !== "match" ? 0 : 1;
    const bHasDiff = b.status !== "match" ? 0 : 1;
    if (aHasDiff !== bHasDiff) return aHasDiff - bHasDiff;
    const absDiffCmp = Math.abs(b.diff) - Math.abs(a.diff);
    if (absDiffCmp !== 0) return absDiffCmp;
    return String(a.product_name || "").localeCompare(String(b.product_name || ""), "ar");
  });

  let unassignedUnits = 0;
  const unassignedItems = unassignedRes.rows.map((r) => {
    const stock = Number(r.showroom_stock || 0);
    unassignedUnits += stock;
    return {
      product_id: Number(r.product_id),
      product_name: r.product_name || "",
      manufacturer: r.manufacturer || null,
      barcode: r.barcode ? String(r.barcode).trim() : null,
      retail_package: r.retail_package || null,
      retail_price: r.retail_price != null ? Number(r.retail_price) : null,
      system_stock: stock,
      putaway_slots_count: 0,
      putaway_qty: 0,
      diff: Number((-stock).toFixed(2)),
      status: "unassigned",
      zones: [],
      printed_slots: 0,
      total_prints: 0,
      locations: [],
    };
  });

  const totalSlots = slotsRes.rows.length;
  return {
    summary: {
      assigned_products_count: items.length,
      total_slots: totalSlots,
      total_putaway_qty: Number(totalPutawayQty.toFixed(2)),
      total_system_stock_assigned: Number(totalSystemStockAssigned.toFixed(2)),
      matched_count: matchedCount,
      shortage_count: shortageCount,
      shortage_units: Number(shortageUnits.toFixed(2)),
      surplus_count: surplusCount,
      surplus_units: Number(surplusUnits.toFixed(2)),
      unassigned_products_count: unassignedItems.length,
      unassigned_units: Number(unassignedUnits.toFixed(2)),
      printed_slots_count: printedSlotsCount,
      unprinted_slots_count: Math.max(0, totalSlots - printedSlotsCount),
      total_prints_count: totalPrintsCount,
    },
    items,
    unassigned_items: unassignedItems,
  };
}

async function applyInvoiceLocationDeductions(client, { items = [], movementType = "sale" }) {
  const result = {
    affectedCount: 0,
    deletedCount: 0,
    decrementedCount: 0,
    changes: [],
    snapshotsByLocationId: {},
  };
  if (movementType !== "sale" || !Array.isArray(items) || items.length === 0) {
    return result;
  }

  const byLocationId = new Map();
  for (const it of items) {
    if (!it || it.is_return || it.itemIsReturn) continue;
    const locId = parsePositiveInt(it.showroom_location_id);
    const qty = Math.max(0, Math.round(Number(it.quantity) || 0));
    if (!locId || qty <= 0) continue;
    byLocationId.set(locId, (byLocationId.get(locId) || 0) + qty);
  }

  if (byLocationId.size === 0) return result;

  const metaByLoc = new Map();

  for (const [locId, deductQty] of byLocationId.entries()) {
    const rowRes = await client.query(
      `SELECT id, zone_code, column_number, slot_number, product_id, pattern_label,
              COALESCE(counted_qty, 1)::int AS counted_qty
       FROM showroom_product_locations
       WHERE id = $1 AND branch_id = 1
       FOR UPDATE`,
      [locId],
    );
    if (!rowRes.rows.length) continue;

    const row = rowRes.rows[0];
    const currentQty = Math.max(0, Number(row.counted_qty ?? 1));
    const actualDeducted = Math.min(currentQty, deductQty);
    const remaining = currentQty - deductQty;
    const slotCode = formatSlotCode(row.zone_code, row.column_number, row.slot_number);
    const patternLabel = row.pattern_label ? String(row.pattern_label).trim() : null;

    metaByLoc.set(locId, {
      slot_code: slotCode,
      pattern_label: patternLabel,
      remaining_deducted: actualDeducted,
    });
    result.snapshotsByLocationId[locId] = {
      showroom_location_id: locId,
      showroom_slot_code: slotCode,
      showroom_pattern_label: patternLabel,
      showroom_deducted_qty: actualDeducted,
    };

    if (remaining <= 0) {
      await client.query(
        `DELETE FROM showroom_product_locations WHERE id = $1 AND branch_id = 1`,
        [locId],
      );
      result.affectedCount += 1;
      result.deletedCount += 1;
      result.changes.push({
        id: locId,
        slot_code: slotCode,
        pattern_label: patternLabel,
        action: "deleted",
        deducted: actualDeducted,
        remaining: 0,
      });
    } else {
      await client.query(
        `UPDATE showroom_product_locations
         SET counted_qty = $1, updated_at = NOW()
         WHERE id = $2 AND branch_id = 1`,
        [remaining, locId],
      );
      result.affectedCount += 1;
      result.decrementedCount += 1;
      result.changes.push({
        id: locId,
        slot_code: slotCode,
        pattern_label: patternLabel,
        action: "decremented",
        deducted: actualDeducted,
        remaining,
      });
    }
  }

  // Enrich items in-place so insertInvoiceItemsBatch saves permanent snapshot
  for (const it of items) {
    if (!it || it.is_return || it.itemIsReturn) {
      it.showroom_location_id = null;
      it.showroom_slot_code = null;
      it.showroom_pattern_label = null;
      it.showroom_deducted_qty = 0;
      continue;
    }
    const locId = parsePositiveInt(it.showroom_location_id);
    const meta = locId ? metaByLoc.get(locId) : null;
    if (!meta) {
      it.showroom_location_id = null;
      it.showroom_slot_code = null;
      it.showroom_pattern_label = null;
      it.showroom_deducted_qty = 0;
      continue;
    }
    const qty = Math.max(0, Math.round(Number(it.quantity) || 0));
    const take = Math.min(meta.remaining_deducted, qty);
    meta.remaining_deducted -= take;
    it.showroom_location_id = locId;
    it.showroom_slot_code = meta.slot_code;
    it.showroom_pattern_label = meta.pattern_label;
    it.showroom_deducted_qty = take;
  }

  return result;
}

/**
 * Reconciles showroom location deductions safely when editing a retail sale invoice.
 * - Compares old persisted showroom_deducted_qty per showroom_location_id against incoming desired qty.
 * - Unchanged slot + qty -> zero DB writes, snapshot preserved verbatim.
 * - Increased qty -> deducts only the positive delta from the slot (decrements or deletes if <= 0).
 * - Decreased qty / removed item / swapped slot -> restores qty back to slot if slot still exists;
 *   if slot was previously deleted (counted_qty hit 0), skips re-insert to avoid slot collisions
 *   and reports it cleanly in `unrestoredLocations`.
 * - Enriches `newItems` in-place so `insertInvoiceItemsBatch` persists accurate snapshots.
 */
async function reconcileInvoiceLocationAdjustments(
  client,
  { oldItems = [], newItems = [], movementType = "sale" },
) {
  const result = {
    affectedCount: 0,
    deletedCount: 0,
    decrementedCount: 0,
    restoredCount: 0,
    unrestoredLocations: [],
    changes: [],
  };

  if (movementType !== "sale") {
    for (const it of newItems) {
      it.showroom_location_id = null;
      it.showroom_slot_code = null;
      it.showroom_pattern_label = null;
      it.showroom_deducted_qty = 0;
    }
    return result;
  }

  const oldByLoc = new Map();
  for (const old of oldItems) {
    if (!old || old.is_return) continue;
    const locId = parsePositiveInt(old.showroom_location_id);
    if (!locId) continue;
    const prev = oldByLoc.get(locId) || {
      deductedQty: 0,
      slot_code: null,
      pattern_label: null,
    };
    prev.deductedQty += Math.max(0, Math.round(Number(old.showroom_deducted_qty) || 0));
    if (!prev.slot_code && old.showroom_slot_code) {
      prev.slot_code = String(old.showroom_slot_code).trim();
    }
    if (!prev.pattern_label && old.showroom_pattern_label) {
      prev.pattern_label = String(old.showroom_pattern_label).trim();
    }
    oldByLoc.set(locId, prev);
  }

  const newByLoc = new Map();
  for (const it of newItems) {
    if (!it || it.is_return || it.itemIsReturn) continue;
    const locId = parsePositiveInt(it.showroom_location_id);
    const qty = Math.max(0, Math.round(Number(it.quantity) || 0));
    if (!locId || qty <= 0) continue;
    const prev = newByLoc.get(locId) || {
      wantedQty: 0,
      slot_code: null,
      pattern_label: null,
    };
    prev.wantedQty += qty;
    if (!prev.slot_code && it.showroom_slot_code) {
      prev.slot_code = String(it.showroom_slot_code).trim();
    }
    if (!prev.pattern_label && it.showroom_pattern_label) {
      prev.pattern_label = String(it.showroom_pattern_label).trim();
    }
    newByLoc.set(locId, prev);
  }

  const allLocIds = new Set([...oldByLoc.keys(), ...newByLoc.keys()]);
  const finalMetaByLoc = new Map();

  for (const locId of allLocIds) {
    const oldInfo = oldByLoc.get(locId) || {
      deductedQty: 0,
      slot_code: null,
      pattern_label: null,
    };
    const newInfo = newByLoc.get(locId) || {
      wantedQty: 0,
      slot_code: null,
      pattern_label: null,
    };

    const prevDeducted = oldInfo.deductedQty;
    const wanted = newInfo.wantedQty;
    const delta = wanted - prevDeducted;

    // Preserve snapshot even if slot was deleted
    let slotCode = oldInfo.slot_code || newInfo.slot_code || null;
    let patternLabel = oldInfo.pattern_label || newInfo.pattern_label || null;
    let finalDeducted = prevDeducted;

    if (delta === 0) {
      // Unchanged: zero DB writes needed!
      if (wanted > 0 && !slotCode) {
        const lookupRes = await client.query(
          `SELECT zone_code, column_number, slot_number, pattern_label
           FROM showroom_product_locations
           WHERE id = $1 AND branch_id = 1`,
          [locId],
        );
        if (lookupRes.rows.length) {
          const r = lookupRes.rows[0];
          slotCode = formatSlotCode(r.zone_code, r.column_number, r.slot_number);
          patternLabel = r.pattern_label ? String(r.pattern_label).trim() : null;
        }
      }
      if (wanted > 0 && (slotCode || prevDeducted > 0)) {
        finalMetaByLoc.set(locId, {
          slot_code: slotCode,
          pattern_label: patternLabel,
          remaining_deducted: finalDeducted,
        });
      }
      continue;
    }

    const rowRes = await client.query(
      `SELECT id, zone_code, column_number, slot_number, product_id, pattern_label,
              COALESCE(counted_qty, 1)::int AS counted_qty
       FROM showroom_product_locations
       WHERE id = $1 AND branch_id = 1
       FOR UPDATE`,
      [locId],
    );

    if (delta > 0) {
      if (!rowRes.rows.length) {
        // Slot no longer exists (e.g., depleted previously)
        if (wanted > 0 && (oldInfo.slot_code || prevDeducted > 0)) {
          finalMetaByLoc.set(locId, {
            slot_code: slotCode,
            pattern_label: patternLabel,
            remaining_deducted: finalDeducted,
          });
        }
        continue;
      }

      const row = rowRes.rows[0];
      slotCode = formatSlotCode(row.zone_code, row.column_number, row.slot_number);
      patternLabel = row.pattern_label ? String(row.pattern_label).trim() : null;
      const currentQty = Math.max(0, Number(row.counted_qty ?? 1));
      const actualExtraDeducted = Math.min(currentQty, delta);
      const remaining = currentQty - delta;
      finalDeducted = prevDeducted + actualExtraDeducted;

      if (remaining <= 0) {
        await client.query(
          `DELETE FROM showroom_product_locations WHERE id = $1 AND branch_id = 1`,
          [locId],
        );
        result.affectedCount += 1;
        result.deletedCount += 1;
        result.changes.push({
          id: locId,
          slot_code: slotCode,
          pattern_label: patternLabel,
          action: "deleted",
          deducted: actualExtraDeducted,
          remaining: 0,
        });
      } else {
        await client.query(
          `UPDATE showroom_product_locations
           SET counted_qty = $1, updated_at = NOW()
           WHERE id = $2 AND branch_id = 1`,
          [remaining, locId],
        );
        result.affectedCount += 1;
        result.decrementedCount += 1;
        result.changes.push({
          id: locId,
          slot_code: slotCode,
          pattern_label: patternLabel,
          action: "decremented",
          deducted: actualExtraDeducted,
          remaining,
        });
      }

      finalMetaByLoc.set(locId, {
        slot_code: slotCode,
        pattern_label: patternLabel,
        remaining_deducted: finalDeducted,
      });
    } else {
      // delta < 0 -> restore Math.abs(delta) back to slot
      const restoreQty = Math.abs(delta);
      if (!rowRes.rows.length) {
        // Slot was deleted earlier; do not blindly re-insert (slot number may be reused)
        result.unrestoredLocations.push({
          id: locId,
          slot_code: slotCode,
          pattern_label: patternLabel,
          qty: restoreQty,
        });
        if (wanted > 0 && (slotCode || prevDeducted > 0)) {
          finalMetaByLoc.set(locId, {
            slot_code: slotCode,
            pattern_label: patternLabel,
            remaining_deducted: Math.min(prevDeducted, wanted),
          });
        }
        continue;
      }

      const row = rowRes.rows[0];
      slotCode = formatSlotCode(row.zone_code, row.column_number, row.slot_number);
      patternLabel = row.pattern_label ? String(row.pattern_label).trim() : null;
      const newCountedQty = Math.max(0, Number(row.counted_qty ?? 0)) + restoreQty;
      await client.query(
        `UPDATE showroom_product_locations
         SET counted_qty = $1, updated_at = NOW()
         WHERE id = $2 AND branch_id = 1`,
        [newCountedQty, locId],
      );
      result.affectedCount += 1;
      result.restoredCount += 1;
      result.changes.push({
        id: locId,
        slot_code: slotCode,
        pattern_label: patternLabel,
        action: "restored",
        restored: restoreQty,
        remaining: newCountedQty,
      });

      finalDeducted = Math.max(0, prevDeducted - restoreQty);
      if (wanted > 0) {
        finalMetaByLoc.set(locId, {
          slot_code: slotCode,
          pattern_label: patternLabel,
          remaining_deducted: finalDeducted,
        });
      }
    }
  }

  // Enrich newItems in-place for batch insert
  for (const it of newItems) {
    if (!it || it.is_return || it.itemIsReturn) {
      it.showroom_location_id = null;
      it.showroom_slot_code = null;
      it.showroom_pattern_label = null;
      it.showroom_deducted_qty = 0;
      continue;
    }
    const locId = parsePositiveInt(it.showroom_location_id);
    const meta = locId ? finalMetaByLoc.get(locId) : null;
    if (!meta) {
      it.showroom_location_id = null;
      it.showroom_slot_code = null;
      it.showroom_pattern_label = null;
      it.showroom_deducted_qty = 0;
      continue;
    }
    const qty = Math.max(0, Math.round(Number(it.quantity) || 0));
    const take = Math.min(meta.remaining_deducted, qty);
    meta.remaining_deducted -= take;
    it.showroom_location_id = locId;
    it.showroom_slot_code = meta.slot_code;
    it.showroom_pattern_label = meta.pattern_label;
    it.showroom_deducted_qty = take;
  }

  return result;
}

module.exports = {
  ensureShowroomLocationsSchema,
  getZonesWithStats,
  upsertZone,
  getColumnItems,
  assignProductToColumn,
  updateLocationItem,
  moveLocationItem,
  reorderColumnItems,
  deleteLocationItem,
  markSlotsPrinted,
  getInventoryAuditComparison,
  applyInvoiceLocationDeductions,
  reconcileInvoiceLocationAdjustments,
  getActiveLocationsMap,
  searchLocations,
};
